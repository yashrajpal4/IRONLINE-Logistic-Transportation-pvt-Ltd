'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { getConfig } = require('../lib/env');
const { getDb, addNotification, logAudit } = require('../lib/db');
const { checkRateLimit } = require('../lib/ratelimit');
const {
  hashPassword, verifyPassword, signToken, buildAuthCookie,
  getAuthUser, requireAuth, requireRoles, hashOtp, verifyOtpHash
} = require('../lib/auth');
const {
  round2, calculateInvoiceTotals, nextInvoiceNumber,
  verifyWebhookSignature, createPaymentOrder, renderInvoiceHtml,
  renderLrHtml, renderLabelHtml, buildEwayBillJson,
  renderNoteHtml
} = require('../lib/billing');
const { HUB_COORDS, MODE_PARAMS, optimizeRoute } = require('../lib/routing');
const {
  sendJson, sendHtml, sendError, readJson, readRawBody,
  saveDataUrlUpload, toCsv, securityHeaders
} = require('../lib/http');

const STAFF_ROLES = ['admin', 'dispatcher', 'accountant'];
const OPS_ROLES = ['admin', 'dispatcher'];
const FINANCE_ROLES = ['admin', 'accountant'];

const MODE_SUFFIX = { ocean: 'SEA', rail: 'RL', air: 'AIR', road: 'RD' };
const STATUS_STEP = { booked: 0, picked_up: 1, in_transit: 2, customs: 3, delivered: 4, cancelled: 0 };

function genTrackingId(mode) {
  const code = Math.floor(1000 + Math.random() * 9000);
  return 'IL-' + code + '-' + (MODE_SUFFIX[mode] || 'RD');
}

function getShipmentWithDetails(db, shipmentRow) {
  if (!shipmentRow) return null;
  const events = db.prepare(
    'SELECT id, event_time, location, description, created_at FROM shipment_events WHERE shipment_id = ? ORDER BY id DESC'
  ).all(shipmentRow.id);
  const pod = db.prepare(
    'SELECT id, otp_verified, recipient_name, note, photo_stored_name, photo_mime_type, verified_at FROM delivery_proofs WHERE shipment_id = ?'
  ).get(shipmentRow.id);
  return Object.assign({}, shipmentRow, {
    events,
    pod: pod ? {
      otp_verified: Boolean(pod.otp_verified),
      recipient_name: pod.recipient_name,
      note: pod.note,
      has_photo: Boolean(pod.photo_stored_name),
      verified_at: pod.verified_at
    } : null
  });
}

function refreshInvoiceTotals(db, invoiceId) {
  const inv = db.prepare('SELECT * FROM invoices WHERE id = ?').get(invoiceId);
  if (!inv) return null;
  const paidRow = db.prepare(
    "SELECT COALESCE(SUM(amount), 0) AS total FROM payments WHERE invoice_id = ? AND status = 'completed'"
  ).get(invoiceId);
  const noteAdj = db.prepare(
    "SELECT COALESCE(SUM(CASE WHEN note_type = 'debit' THEN grand_total ELSE -grand_total END), 0) AS adj FROM credit_debit_notes WHERE invoice_id = ?"
  ).get(invoiceId);
  const paid = round2(paidRow ? paidRow.total : 0);
  const netTotal = round2(Math.max(0, inv.grand_total + (noteAdj ? noteAdj.adj : 0)));
  const balance = round2(Math.max(0, netTotal - paid));
  let status = inv.status;
  if (balance <= 0.009 && inv.grand_total > 0) status = 'paid';
  else if (paid > 0) status = 'partial';
  db.prepare('UPDATE invoices SET amount_paid = ?, balance_due = ?, status = ? WHERE id = ?')
    .run(paid, balance, status, invoiceId);
  return db.prepare('SELECT * FROM invoices WHERE id = ?').get(invoiceId);
}

function canAccessShipment(user, shipment) {
  if (!user || !shipment) return false;
  if (STAFF_ROLES.includes(user.role)) return true;
  if (user.role === 'customer') return shipment.customer_id === user.customer_id;
  if (user.role === 'driver') {
    const db = getDb();
    const trip = db.prepare('SELECT id FROM trips WHERE shipment_id = ? AND driver_id = ? LIMIT 1').get(shipment.id, user.driver_id);
    return Boolean(trip);
  }
  return false;
}

function canAccessInvoice(user, inv) {
  if (!user || !inv) return false;
  if (STAFF_ROLES.includes(user.role)) return true;
  return user.role === 'customer' && inv.customer_id === user.customer_id;
}

async function handleApi(req, res, url) {
  const db = getDb();
  const cfg = getConfig();
  const p = url.pathname;
  const method = req.method.toUpperCase();

  try {
    // ------------------------------------------------------------------
    // HEALTH & PUBLIC ENDPOINTS
    // ------------------------------------------------------------------
    if (p === '/api/health' && method === 'GET') {
      return sendJson(res, 200, {
        ok: true,
        service: 'ironline-lms',
        env: cfg.nodeEnv,
        payment_provider: cfg.payments.provider,
        ai_engine: cfg.ai.geminiKey ? 'haversine-2opt+gemini' : 'haversine-2opt-local',
        time: new Date().toISOString()
      });
    }

    if (p === '/api/public/hubs' && method === 'GET') {
      return sendJson(res, 200, { hubs: HUB_COORDS, modes: MODE_PARAMS });
    }

    if (p === '/api/fx' && method === 'GET') {
      return sendJson(res, 200, { base: 'USD', rates: cfg.fx });
    }

    const pubTrack = /^\/api\/public\/track\/([^/]+)$/.exec(p);
    if (pubTrack && method === 'GET') {
      const code = decodeURIComponent(pubTrack[1]).trim().toUpperCase();
      const row = db.prepare('SELECT id, tracking_id, origin, destination, mode, cargo_type, weight_tonnes, container_ref, vessel_or_unit, seal_or_temp, customs_ref, status, current_step, eta_date, co2_kg, priority, created_at FROM shipments WHERE UPPER(tracking_id) = ?').get(code);
      if (!row) return sendError(res, 404, 'Tracking ID not found');
      return sendJson(res, 200, { shipment: getShipmentWithDetails(db, row) });
    }

    if (p === '/api/public/estimate' && method === 'POST') {
      const { data } = await readJson(req);
      const km = Math.max(10, Number(data.distance_km) || 1000);
      const tonnes = Math.max(0.5, Math.min(500, Number(data.weight_tonnes) || 12));
      const mode = MODE_PARAMS[data.mode] ? data.mode : 'rail';
      const multMap = { dry: 1.0, reefer: 1.35, dg: 1.45, priority: 1.6 };
      const mult = multMap[data.cargo_type] || 1.0;
      const mp = MODE_PARAMS[mode];
      const raw = (mp.baseFee + km * tonnes * mp.costPerTonneKm) * mult;
      const taxRate = cfg.company.gstRate;
      const tax = round2(raw * taxRate / 100);
      return sendJson(res, 200, {
        mode, distance_km: km, weight_tonnes: tonnes,
        estimate_low: Math.round(raw * 0.92),
        estimate_high: Math.round(raw * 1.08),
        estimated_tax_gst: tax,
        tax_rate: taxRate,
        co2_kg: Math.round(km * tonnes * mp.co2KgPerTonneKm)
      });
    }

    if (p === '/api/public/quotes' && method === 'POST') {
      const rl = checkRateLimit(req, 'public_quote', 20, 15 * 60 * 1000);
      if (!rl.allowed) return sendJson(res, 429, { error: 'Too many quote requests. Retry shortly.' }, { 'Retry-After': String(rl.retryAfterSec) });
      const { data } = await readJson(req);
      const name = String(data.name || '').trim();
      const email = String(data.email || '').trim();
      const mode = String(data.mode || 'rail').trim();
      const lane = String(data.lane || '').trim();
      if (!name || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || !lane) {
        return sendError(res, 400, 'Enter name, valid work email, and lane');
      }
      const ref = 'IL-' + Math.floor(1000 + Math.random() * 9000);
      db.prepare(`
        INSERT INTO quote_requests (ref_code, name, email, mode, lane, notes, urgent)
        VALUES (?, ?, ?, ?, ?, ?, ?)
      `).run(ref, name, email, mode, lane, String(data.notes || '').slice(0, 1000), data.urgent ? 1 : 0);
      addNotification(db, 'New Quote Request ' + ref, name + ' requested ' + mode.toUpperCase() + ' lane: ' + lane, data.urgent ? 'warning' : 'info', 'admin');
      return sendJson(res, 201, { ref_code: ref, status: 'received' });
    }

    // ------------------------------------------------------------------
    // PAYMENT WEBHOOK (HMAC-SHA256 signature verified)
    // ------------------------------------------------------------------
    if (p === '/api/payments/webhook' && method === 'POST') {
      const rawBuf = await readRawBody(req, 1024 * 1024);
      const raw = rawBuf.toString('utf8');
      const sig = req.headers['x-ironline-signature'] || req.headers['x-razorpay-signature'] || '';
      if (!verifyWebhookSignature(raw, sig)) {
        return sendError(res, 401, 'Invalid webhook signature');
      }
      const event = JSON.parse(raw || '{}');
      const invNumber = event.invoice_number;
      const amount = round2(event.amount);
      if (invNumber && amount > 0) {
        const inv = db.prepare('SELECT * FROM invoices WHERE invoice_number = ?').get(invNumber);
        if (inv) {
          db.prepare(`
            INSERT INTO payments (invoice_id, amount, currency, method, provider, gateway_order_id, reference, status)
            VALUES (?, ?, ?, ?, ?, ?, ?, 'completed')
          `).run(inv.id, amount, inv.currency, event.method || 'gateway', event.provider || cfg.payments.provider, event.order_id || '', event.reference || 'WH-' + Date.now());
          refreshInvoiceTotals(db, inv.id);
          logAudit(db, null, req, 'WEBHOOK_PAYMENT', 'invoice', inv.invoice_number, amount.toFixed(2) + ' via ' + (event.provider || cfg.payments.provider));
          addNotification(db, 'Webhook Payment Confirmed', inv.invoice_number + ' credited ' + amount.toFixed(2), 'success', 'accountant');
        }
      }
      return sendJson(res, 200, { received: true });
    }

    // ------------------------------------------------------------------
    // AUTHENTICATION
    // ------------------------------------------------------------------
    if (p === '/api/auth/login' && method === 'POST') {
      const rl = checkRateLimit(req, 'login', 15, 15 * 60 * 1000);
      if (!rl.allowed) return sendJson(res, 429, { error: 'Too many login attempts. Retry shortly.' }, { 'Retry-After': String(rl.retryAfterSec) });
      const { data } = await readJson(req);
      const email = String(data.email || '').trim().toLowerCase();
      const password = String(data.password || '');
      const user = db.prepare('SELECT * FROM users WHERE LOWER(email) = ?').get(email);
      if (!user || !user.active || !verifyPassword(password, user.password_hash)) {
        return sendError(res, 401, 'Invalid email or password');
      }
      const token = signToken({ sub: user.id, role: user.role });
      const safeUser = {
        id: user.id, name: user.name, email: user.email, role: user.role,
        phone: user.phone, customer_id: user.customer_id, driver_id: user.driver_id
      };
      logAudit(db, safeUser, req, 'LOGIN', 'user', user.id, user.email);
      return sendJson(res, 200, { token, user: safeUser, devMode: cfg.nodeEnv !== 'production' }, {
        'Set-Cookie': buildAuthCookie(token, cfg.tokenTtlHours * 3600)
      });
    }

    if (p === '/api/auth/register' && method === 'POST') {
      const rl = checkRateLimit(req, 'register', 10, 15 * 60 * 1000);
      if (!rl.allowed) return sendJson(res, 429, { error: 'Too many registrations. Retry shortly.' }, { 'Retry-After': String(rl.retryAfterSec) });
      const { data } = await readJson(req);
      const name = String(data.name || '').trim();
      const company = String(data.company || name).trim();
      const email = String(data.email || '').trim().toLowerCase();
      const password = String(data.password || '');
      if (!name || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || password.length < 8) {
        return sendError(res, 400, 'Name, valid email, and password (8+ chars) are required');
      }
      const exists = db.prepare('SELECT id FROM users WHERE LOWER(email) = ?').get(email);
      if (exists) return sendError(res, 409, 'Email is already registered');

      const cRes = db.prepare('INSERT INTO customers (company, contact_name, email, phone, tax_id, state) VALUES (?, ?, ?, ?, ?, ?)')
        .run(company, name, email, String(data.phone || ''), String(data.tax_id || ''), String(data.state || 'Maharashtra'));
      const pwHash = hashPassword(password);
      const uRes = db.prepare('INSERT INTO users (name, email, password_hash, role, phone, customer_id) VALUES (?, ?, ?, ?, ?, ?)')
        .run(name, email, pwHash, 'customer', String(data.phone || ''), cRes.lastInsertRowid);
      const token = signToken({ sub: Number(uRes.lastInsertRowid), role: 'customer' });
      addNotification(db, 'New Customer Registered', company + ' (' + email + ') joined.', 'info', 'admin');
      return sendJson(res, 201, {
        token,
        user: { id: Number(uRes.lastInsertRowid), name, email, role: 'customer', customer_id: Number(cRes.lastInsertRowid), driver_id: null }
      }, { 'Set-Cookie': buildAuthCookie(token, cfg.tokenTtlHours * 3600) });
    }

    if (p === '/api/auth/logout' && method === 'POST') {
      return sendJson(res, 200, { ok: true }, { 'Set-Cookie': buildAuthCookie('', 0) });
    }

    if (p === '/api/auth/me' && method === 'GET') {
      const user = getAuthUser(req, db);
      return sendJson(res, 200, {
        user: user || null,
        config: {
          companyName: cfg.company.name,
          currency: cfg.company.currency,
          taxRegime: cfg.company.taxRegime,
          gstRate: cfg.company.gstRate,
          fx: cfg.fx,
          paymentProvider: cfg.payments.provider,
          devMode: cfg.nodeEnv !== 'production',
          demoHint: cfg.nodeEnv !== 'production' ? {
            password: cfg.demoPassword,
            accounts: [
              'admin@ironline.local',
              'dispatch@ironline.local',
              'accounts@ironline.local',
              'customer@harbourfit.local',
              'driver@ironline.local'
            ]
          } : null
        }
      });
    }

    // Everything below requires authentication!
    const user = requireAuth(req, res, db);
    if (!user) return;

    // ------------------------------------------------------------------
    // 1. DASHBOARD SUMMARY
    // ------------------------------------------------------------------
    if (p === '/api/dashboard' && method === 'GET') {
      if (user.role === 'customer') {
        const myShips = db.prepare('SELECT COUNT(*) AS c FROM shipments WHERE customer_id = ?').get(user.customer_id).c;
        const activeShips = db.prepare("SELECT COUNT(*) AS c FROM shipments WHERE customer_id = ? AND status NOT IN ('delivered','cancelled')").get(user.customer_id).c;
        const due = db.prepare('SELECT COALESCE(SUM(balance_due),0) AS s FROM invoices WHERE customer_id = ?').get(user.customer_id).s;
        const openTickets = db.prepare("SELECT COUNT(*) AS c FROM tickets WHERE customer_id = ? AND status != 'closed'").get(user.customer_id).c;
        const recent = db.prepare('SELECT * FROM shipments WHERE customer_id = ? ORDER BY id DESC LIMIT 6').all(user.customer_id);
        return sendJson(res, 200, {
          role: 'customer',
          kpis: { total_shipments: myShips, active_shipments: activeShips, balance_due: round2(due), open_tickets: openTickets },
          recent_shipments: recent
        });
      }
      if (user.role === 'driver') {
        const trips = db.prepare(`
          SELECT t.*, s.tracking_id, s.origin, s.destination, s.status AS shipment_status, v.unit_code, v.plate_number
          FROM trips t
          LEFT JOIN shipments s ON s.id = t.shipment_id
          LEFT JOIN vehicles v ON v.id = t.vehicle_id
          WHERE t.driver_id = ?
          ORDER BY t.id DESC
        `).all(user.driver_id);
        const activeTrips = trips.filter((t) => t.status !== 'completed').length;
        return sendJson(res, 200, {
          role: 'driver',
          kpis: { assigned_trips: trips.length, active_trips: activeTrips },
          trips
        });
      }

      const revenue = db.prepare('SELECT COALESCE(SUM(grand_total),0) AS s FROM invoices').get().s;
      const collected = db.prepare("SELECT COALESCE(SUM(amount),0) AS s FROM payments WHERE status = 'completed'").get().s;
      const taxTotal = db.prepare('SELECT COALESCE(SUM(tax_total),0) AS s FROM invoices').get().s;
      const receivables = db.prepare('SELECT COALESCE(SUM(balance_due),0) AS s FROM invoices').get().s;
      const expenses = db.prepare('SELECT COALESCE(SUM(amount),0) AS s FROM expenses').get().s;
      const totalShip = db.prepare('SELECT COUNT(*) AS c FROM shipments').get().c;
      const activeShip = db.prepare("SELECT COUNT(*) AS c FROM shipments WHERE status NOT IN ('delivered','cancelled')").get().c;
      const deliveredShip = db.prepare("SELECT COUNT(*) AS c FROM shipments WHERE status = 'delivered'").get().c;
      const totalVeh = db.prepare('SELECT COUNT(*) AS c FROM vehicles').get().c;
      const busyVeh = db.prepare("SELECT COUNT(*) AS c FROM vehicles WHERE status = 'on_trip'").get().c;
      const lowStock = db.prepare('SELECT COUNT(*) AS c FROM inventory WHERE qty <= reorder_level').get().c;
      const openTickets = db.prepare("SELECT COUNT(*) AS c FROM tickets WHERE status IN ('open','in_progress')").get().c;
      const newQuotes = db.prepare("SELECT COUNT(*) AS c FROM quote_requests WHERE status = 'new'").get().c;
      const modeMix = db.prepare('SELECT mode, COUNT(*) AS count FROM shipments GROUP BY mode').all();
      const recentShipments = db.prepare(`
        SELECT s.*, c.company AS customer_name
        FROM shipments s LEFT JOIN customers c ON c.id = s.customer_id
        ORDER BY s.id DESC LIMIT 6
      `).all();
      return sendJson(res, 200, {
        role: user.role,
        kpis: {
          revenue: round2(revenue),
          collected: round2(collected),
          tax_liability: round2(taxTotal),
          receivables: round2(receivables),
          expenses: round2(expenses),
          net_margin: round2(collected - expenses),
          total_shipments: totalShip,
          active_shipments: activeShip,
          delivered_shipments: deliveredShip,
          fleet_utilization_pct: totalVeh ? Math.round((busyVeh / totalVeh) * 100) : 0,
          low_stock_alerts: lowStock,
          open_tickets: openTickets,
          new_quotes: newQuotes
        },
        mode_mix: modeMix,
        recent_shipments: recentShipments
      });
    }

    // ------------------------------------------------------------------
    // 2. USER & ROLE MANAGEMENT (Admin only)
    // ------------------------------------------------------------------
    if (p === '/api/users' && method === 'GET') {
      if (!requireRoles(req, res, db, ['admin'])) return;
      const rows = db.prepare('SELECT id, name, email, role, phone, customer_id, driver_id, active, created_at FROM users ORDER BY id DESC').all();
      return sendJson(res, 200, { users: rows });
    }
    if (p === '/api/users' && method === 'POST') {
      if (!requireRoles(req, res, db, ['admin'])) return;
      const { data } = await readJson(req);
      if (!data.name || !data.email || !data.password || !data.role) return sendError(res, 400, 'name, email, password, role required');
      const r = db.prepare('INSERT INTO users (name, email, password_hash, role, phone, customer_id, driver_id) VALUES (?, ?, ?, ?, ?, ?, ?)')
        .run(String(data.name).trim(), String(data.email).trim().toLowerCase(), hashPassword(data.password), data.role, String(data.phone || ''), data.customer_id || null, data.driver_id || null);
      return sendJson(res, 201, { id: Number(r.lastInsertRowid) });
    }
    const userMatch = /^\/api\/users\/(\d+)$/.exec(p);
    if (userMatch && method === 'PATCH') {
      if (!requireRoles(req, res, db, ['admin'])) return;
      const id = Number(userMatch[1]);
      const { data } = await readJson(req);
      const existing = db.prepare('SELECT * FROM users WHERE id = ?').get(id);
      if (!existing) return sendError(res, 404, 'User not found');
      const newHash = data.password ? hashPassword(data.password) : existing.password_hash;
      db.prepare('UPDATE users SET name=?, role=?, phone=?, active=?, password_hash=?, customer_id=?, driver_id=? WHERE id=?')
        .run(data.name ?? existing.name, data.role ?? existing.role, data.phone ?? existing.phone,
          data.active !== undefined ? (data.active ? 1 : 0) : existing.active, newHash,
          data.customer_id !== undefined ? (data.customer_id || null) : existing.customer_id,
          data.driver_id !== undefined ? (data.driver_id || null) : existing.driver_id, id);
      return sendJson(res, 200, { ok: true });
    }
    if (userMatch && method === 'DELETE') {
      if (!requireRoles(req, res, db, ['admin'])) return;
      const id = Number(userMatch[1]);
      if (id === user.id) return sendError(res, 400, 'Cannot delete your own active account');
      db.prepare('DELETE FROM users WHERE id = ?').run(id);
      return sendJson(res, 200, { ok: true });
    }

    // ------------------------------------------------------------------
    // 3. CUSTOMER MANAGEMENT
    // ------------------------------------------------------------------
    if (p === '/api/customers' && method === 'GET') {
      if (!requireRoles(req, res, db, STAFF_ROLES)) return;
      const rows = db.prepare(`
        SELECT c.*, (SELECT COUNT(*) FROM shipments s WHERE s.customer_id = c.id) AS shipment_count,
               (SELECT COALESCE(SUM(balance_due),0) FROM invoices i WHERE i.customer_id = c.id) AS balance_due
        FROM customers c ORDER BY c.id DESC
      `).all();
      return sendJson(res, 200, { customers: rows });
    }
    if (p === '/api/customers' && method === 'POST') {
      if (!requireRoles(req, res, db, STAFF_ROLES)) return;
      const { data } = await readJson(req);
      if (!data.company || !data.contact_name || !data.email) return sendError(res, 400, 'company, contact_name, email required');
      const r = db.prepare(`
        INSERT INTO customers (company, contact_name, email, phone, tax_id, state, billing_address, payment_terms_days, credit_limit)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(data.company, data.contact_name, data.email, data.phone || '', data.tax_id || '', data.state || 'Maharashtra', data.billing_address || '', Number(data.payment_terms_days) || 15, Number(data.credit_limit) || 50000);
      return sendJson(res, 201, { id: Number(r.lastInsertRowid) });
    }
    const custMatch = /^\/api\/customers\/(\d+)$/.exec(p);
    if (custMatch && method === 'PATCH') {
      if (!requireRoles(req, res, db, STAFF_ROLES)) return;
      const id = Number(custMatch[1]);
      const cur = db.prepare('SELECT * FROM customers WHERE id = ?').get(id);
      if (!cur) return sendError(res, 404, 'Customer not found');
      const { data } = await readJson(req);
      db.prepare('UPDATE customers SET company=?, contact_name=?, email=?, phone=?, tax_id=?, state=?, billing_address=?, payment_terms_days=?, credit_limit=?, status=? WHERE id=?')
        .run(data.company ?? cur.company, data.contact_name ?? cur.contact_name, data.email ?? cur.email, data.phone ?? cur.phone, data.tax_id ?? cur.tax_id, data.state ?? cur.state, data.billing_address ?? cur.billing_address, data.payment_terms_days ?? cur.payment_terms_days, data.credit_limit ?? cur.credit_limit, data.status ?? cur.status, id);
      return sendJson(res, 200, { ok: true });
    }
    if (custMatch && method === 'DELETE') {
      if (!requireRoles(req, res, db, ['admin'])) return;
      db.prepare('DELETE FROM customers WHERE id = ?').run(Number(custMatch[1]));
      return sendJson(res, 200, { ok: true });
    }

    // ------------------------------------------------------------------
    // 4 & 5. SHIPMENTS, BOOKING & TRACKING EVENTS
    // ------------------------------------------------------------------
    if (p === '/api/shipments' && method === 'GET') {
      let rows;
      if (user.role === 'customer') {
        rows = db.prepare('SELECT s.*, c.company AS customer_name FROM shipments s LEFT JOIN customers c ON c.id = s.customer_id WHERE s.customer_id = ? ORDER BY s.id DESC').all(user.customer_id);
      } else if (user.role === 'driver') {
        rows = db.prepare('SELECT DISTINCT s.*, c.company AS customer_name FROM shipments s JOIN trips t ON t.shipment_id = s.id LEFT JOIN customers c ON c.id = s.customer_id WHERE t.driver_id = ? ORDER BY s.id DESC').all(user.driver_id);
      } else {
        rows = db.prepare('SELECT s.*, c.company AS customer_name FROM shipments s LEFT JOIN customers c ON c.id = s.customer_id ORDER BY s.id DESC').all();
      }
      return sendJson(res, 200, { shipments: rows.map((r) => getShipmentWithDetails(db, r)) });
    }

    if (p === '/api/shipments' && method === 'POST') {
      if (!requireRoles(req, res, db, ['admin', 'dispatcher', 'customer'])) return;
      const { data } = await readJson(req);
      const origin = String(data.origin || '').trim();
      const destination = String(data.destination || '').trim();
      const mode = MODE_PARAMS[data.mode] ? data.mode : 'road';
      if (!origin || !destination) return sendError(res, 400, 'origin and destination required');
      const customerId = user.role === 'customer' ? user.customer_id : (Number(data.customer_id) || null);
      const weight = Math.max(0.1, Number(data.weight_tonnes) || 5);
      const trackingId = data.tracking_id ? String(data.tracking_id).trim().toUpperCase() : genTrackingId(mode);
      const quoted = Number(data.quoted_amount) || Math.round((MODE_PARAMS[mode].baseFee + 1200 * weight * MODE_PARAMS[mode].costPerTonneKm));
      const co2 = Math.round(1200 * weight * MODE_PARAMS[mode].co2KgPerTonneKm);

      const r = db.prepare(`
        INSERT INTO shipments (tracking_id, customer_id, origin, destination, mode, cargo_type, weight_tonnes, container_ref, vessel_or_unit, seal_or_temp, customs_ref, status, current_step, eta_date, quoted_amount, co2_kg, priority, notes)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'booked', 0, ?, ?, ?, ?, ?)
      `).run(trackingId, customerId, origin, destination, mode, data.cargo_type || 'dry', weight, data.container_ref || '', data.vessel_or_unit || '', data.seal_or_temp || '', data.customs_ref || '', data.eta_date || '', quoted, co2, data.priority ? 1 : 0, data.notes || '');

      const shipId = Number(r.lastInsertRowid);
      db.prepare('INSERT INTO shipment_events (shipment_id, event_time, location, description) VALUES (?, ?, ?, ?)')
        .run(shipId, new Date().toISOString().slice(0, 16).replace('T', ' '), origin, 'Shipment booked in IRONLINE dispatch.');

      let createdInvoiceId = null;
      if (data.auto_invoice && customerId) {
        const cust = db.prepare('SELECT * FROM customers WHERE id = ?').get(customerId);
        const regime = data.tax_regime || cfg.company.taxRegime;
        const calc = calculateInvoiceTotals([{ description: mode.toUpperCase() + ' Freight: ' + origin + ' → ' + destination, sac_code: cfg.company.sacCode, qty: 1, unit_price: quoted }], { taxRegime: regime });
        const invNo = nextInvoiceNumber(db);
        const ir = db.prepare(`
          INSERT INTO invoices (invoice_number, customer_id, shipment_id, currency, tax_regime, tax_rate, subtotal, discount, taxable_amount, cgst_amount, sgst_amount, igst_amount, vat_amount, tax_total, grand_total, amount_paid, balance_due, status, due_date, notes)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, 'issued', date('now','+15 day'), ?)
        `).run(invNo, customerId, shipId, cfg.company.currency, calc.tax_regime, calc.tax_rate, calc.subtotal, calc.discount, calc.taxable_amount, calc.cgst_amount, calc.sgst_amount, calc.igst_amount, calc.vat_amount, calc.tax_total, calc.grand_total, calc.balance_due, 'Auto-generated for ' + trackingId);
        createdInvoiceId = Number(ir.lastInsertRowid);
        for (const it of calc.items) {
          db.prepare('INSERT INTO invoice_items (invoice_id, description, sac_code, qty, unit_price, amount) VALUES (?, ?, ?, ?, ?, ?)').run(createdInvoiceId, it.description, it.sac_code, it.qty, it.unit_price, it.amount);
        }
        if (cust) addNotification(db, 'Invoice Issued ' + invNo, 'Auto-billed for ' + trackingId + ' (' + cust.company + ').', 'info', 'accountant');
      }

      addNotification(db, 'New Shipment Booked', trackingId + ': ' + origin + ' → ' + destination, 'success', 'dispatcher');
      logAudit(db, user, req, 'CREATE_SHIPMENT', 'shipment', trackingId, origin + ' → ' + destination + ' (' + mode + ', ' + weight + 't)');
      return sendJson(res, 201, { id: shipId, tracking_id: trackingId, invoice_id: createdInvoiceId });
    }

    const shipLrMatch = /^\/api\/shipments\/(\d+)\/lr$/.exec(p);
    if (shipLrMatch && method === 'GET') {
      const ship = db.prepare('SELECT * FROM shipments WHERE id = ?').get(Number(shipLrMatch[1]));
      if (!ship || !canAccessShipment(user, ship)) return sendError(res, ship ? 403 : 404, ship ? 'Forbidden' : 'Shipment not found');
      const cust = ship.customer_id ? db.prepare('SELECT * FROM customers WHERE id = ?').get(ship.customer_id) : null;
      const trip = db.prepare('SELECT t.*, d.name AS driver_name, v.unit_code, v.plate_number FROM trips t LEFT JOIN drivers d ON d.id = t.driver_id LEFT JOIN vehicles v ON v.id = t.vehicle_id WHERE t.shipment_id = ? ORDER BY t.id DESC LIMIT 1').get(ship.id);
      return sendHtml(res, 200, renderLrHtml(ship, cust, trip));
    }

    const shipLblMatch = /^\/api\/shipments\/(\d+)\/label$/.exec(p);
    if (shipLblMatch && method === 'GET') {
      const ship = db.prepare('SELECT * FROM shipments WHERE id = ?').get(Number(shipLblMatch[1]));
      if (!ship || !canAccessShipment(user, ship)) return sendError(res, ship ? 403 : 404, ship ? 'Forbidden' : 'Shipment not found');
      return sendHtml(res, 200, renderLabelHtml(ship));
    }

    const shipEwayMatch = /^\/api\/shipments\/(\d+)\/eway$/.exec(p);
    if (shipEwayMatch && method === 'GET') {
      if (!requireRoles(req, res, db, STAFF_ROLES)) return;
      const ship = db.prepare('SELECT * FROM shipments WHERE id = ?').get(Number(shipEwayMatch[1]));
      if (!ship) return sendError(res, 404, 'Shipment not found');
      const cust = ship.customer_id ? db.prepare('SELECT * FROM customers WHERE id = ?').get(ship.customer_id) : null;
      const trip = db.prepare('SELECT t.*, v.plate_number FROM trips t LEFT JOIN vehicles v ON v.id = t.vehicle_id WHERE t.shipment_id = ? ORDER BY t.id DESC LIMIT 1').get(ship.id);
      res.writeHead(200, securityHeaders({
        'Content-Type': 'application/json; charset=utf-8',
        'Content-Disposition': 'attachment; filename="eway-' + ship.tracking_id + '.json"'
      }));
      res.end(JSON.stringify(buildEwayBillJson(ship, cust, trip), null, 2));
      return;
    }

    const shipEventMatch = /^\/api\/shipments\/(\d+)\/events$/.exec(p);
    if (shipEventMatch && method === 'POST') {
      if (!requireRoles(req, res, db, OPS_ROLES)) return;
      const shipId = Number(shipEventMatch[1]);
      const ship = db.prepare('SELECT * FROM shipments WHERE id = ?').get(shipId);
      if (!ship) return sendError(res, 404, 'Shipment not found');
      const { data } = await readJson(req);
      if (!data.description) return sendError(res, 400, 'description required');
      const evTime = data.event_time || new Date().toISOString().slice(0, 16).replace('T', ' ');
      db.prepare('INSERT INTO shipment_events (shipment_id, event_time, location, description) VALUES (?, ?, ?, ?)')
        .run(shipId, evTime, data.location || '', String(data.description));
      if (data.status && STATUS_STEP[data.status] !== undefined) {
        db.prepare('UPDATE shipments SET status = ?, current_step = ? WHERE id = ?')
          .run(data.status, STATUS_STEP[data.status], shipId);
      }
      addNotification(db, 'Milestone: ' + ship.tracking_id, String(data.description), 'info', 'admin');
      return sendJson(res, 201, { ok: true });
    }

    const shipMatch = /^\/api\/shipments\/(\d+)$/.exec(p);
    if (shipMatch && method === 'PATCH') {
      if (!requireRoles(req, res, db, OPS_ROLES)) return;
      const id = Number(shipMatch[1]);
      const cur = db.prepare('SELECT * FROM shipments WHERE id = ?').get(id);
      if (!cur) return sendError(res, 404, 'Shipment not found');
      const { data } = await readJson(req);
      const status = data.status ?? cur.status;
      const step = data.current_step !== undefined ? Number(data.current_step) : (STATUS_STEP[status] ?? cur.current_step);
      db.prepare('UPDATE shipments SET status=?, current_step=?, eta_date=?, vessel_or_unit=?, container_ref=?, seal_or_temp=?, customs_ref=?, notes=? WHERE id=?')
        .run(status, step, data.eta_date ?? cur.eta_date, data.vessel_or_unit ?? cur.vessel_or_unit, data.container_ref ?? cur.container_ref, data.seal_or_temp ?? cur.seal_or_temp, data.customs_ref ?? cur.customs_ref, data.notes ?? cur.notes, id);
      return sendJson(res, 200, { ok: true });
    }

    // Quote requests management
    if (p === '/api/quotes' && method === 'GET') {
      if (!requireRoles(req, res, db, STAFF_ROLES)) return;
      return sendJson(res, 200, { quotes: db.prepare('SELECT * FROM quote_requests ORDER BY id DESC').all() });
    }
    const quoteConvert = /^\/api\/quotes\/(\d+)\/convert$/.exec(p);
    if (quoteConvert && method === 'POST') {
      if (!requireRoles(req, res, db, OPS_ROLES)) return;
      const q = db.prepare('SELECT * FROM quote_requests WHERE id = ?').get(Number(quoteConvert[1]));
      if (!q) return sendError(res, 404, 'Quote not found');
      const parts = q.lane.split(/→|->/).map((s) => s.trim());
      const origin = parts[0] || q.lane;
      const destination = parts[1] || 'Destination Hub';
      const trackingId = genTrackingId(q.mode);
      const cust = db.prepare('SELECT id FROM customers WHERE LOWER(email) = ?').get(q.email.toLowerCase());
      const sr = db.prepare('INSERT INTO shipments (tracking_id, customer_id, origin, destination, mode, status, current_step, priority, notes) VALUES (?, ?, ?, ?, ?, ?, 0, ?, ?)')
        .run(trackingId, cust ? cust.id : null, origin, destination, MODE_PARAMS[q.mode] ? q.mode : 'rail', 'booked', q.urgent ? 1 : 0, 'Converted from quote ' + q.ref_code + ': ' + q.notes);
      db.prepare('UPDATE quote_requests SET status = ?, converted_shipment_id = ? WHERE id = ?').run('converted', sr.lastInsertRowid, q.id);
      return sendJson(res, 201, { shipment_id: Number(sr.lastInsertRowid), tracking_id: trackingId });
    }

    // ------------------------------------------------------------------
    // 6. DRIVERS
    // ------------------------------------------------------------------
    if (p === '/api/drivers' && method === 'GET') {
      if (!requireRoles(req, res, db, STAFF_ROLES)) return;
      const rows = db.prepare('SELECT d.*, v.unit_code, v.plate_number FROM drivers d LEFT JOIN vehicles v ON v.id = d.vehicle_id ORDER BY d.id DESC').all();
      return sendJson(res, 200, { drivers: rows });
    }
    if (p === '/api/drivers' && method === 'POST') {
      if (!requireRoles(req, res, db, OPS_ROLES)) return;
      const { data } = await readJson(req);
      if (!data.name || !data.phone || !data.license_no) return sendError(res, 400, 'name, phone, license_no required');
      const r = db.prepare('INSERT INTO drivers (name, phone, email, license_no, license_expiry, vehicle_id, safety_score, status) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
        .run(data.name, data.phone, data.email || '', data.license_no, data.license_expiry || '', data.vehicle_id || null, Number(data.safety_score) || 95, data.status || 'available');
      return sendJson(res, 201, { id: Number(r.lastInsertRowid) });
    }
    const drvMatch = /^\/api\/drivers\/(\d+)$/.exec(p);
    if (drvMatch && method === 'PATCH') {
      if (!requireRoles(req, res, db, OPS_ROLES)) return;
      const id = Number(drvMatch[1]);
      const cur = db.prepare('SELECT * FROM drivers WHERE id = ?').get(id);
      if (!cur) return sendError(res, 404, 'Driver not found');
      const { data } = await readJson(req);
      db.prepare('UPDATE drivers SET name=?, phone=?, email=?, license_no=?, license_expiry=?, vehicle_id=?, safety_score=?, status=? WHERE id=?')
        .run(data.name ?? cur.name, data.phone ?? cur.phone, data.email ?? cur.email, data.license_no ?? cur.license_no, data.license_expiry ?? cur.license_expiry, data.vehicle_id !== undefined ? (data.vehicle_id || null) : cur.vehicle_id, data.safety_score ?? cur.safety_score, data.status ?? cur.status, id);
      return sendJson(res, 200, { ok: true });
    }
    if (drvMatch && method === 'DELETE') {
      if (!requireRoles(req, res, db, ['admin'])) return;
      db.prepare('DELETE FROM drivers WHERE id = ?').run(Number(drvMatch[1]));
      return sendJson(res, 200, { ok: true });
    }

    // ------------------------------------------------------------------
    // 7 & 8. VEHICLES & FLEET MAINTENANCE
    // ------------------------------------------------------------------
    if (p === '/api/vehicles' && method === 'GET') {
      if (!requireRoles(req, res, db, STAFF_ROLES)) return;
      return sendJson(res, 200, { vehicles: db.prepare('SELECT * FROM vehicles ORDER BY id DESC').all() });
    }
    if (p === '/api/vehicles' && method === 'POST') {
      if (!requireRoles(req, res, db, OPS_ROLES)) return;
      const { data } = await readJson(req);
      if (!data.unit_code || !data.plate_number || !data.vehicle_type) return sendError(res, 400, 'unit_code, plate_number, vehicle_type required');
      const r = db.prepare('INSERT INTO vehicles (unit_code, plate_number, vehicle_type, mode, capacity_tonnes, fuel_type, odometer_km, next_service_date, status) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)')
        .run(data.unit_code, data.plate_number, data.vehicle_type, data.mode || 'road', Number(data.capacity_tonnes) || 20, data.fuel_type || 'diesel', Number(data.odometer_km) || 0, data.next_service_date || '', data.status || 'available');
      return sendJson(res, 201, { id: Number(r.lastInsertRowid) });
    }
    const vehMatch = /^\/api\/vehicles\/(\d+)$/.exec(p);
    if (vehMatch && method === 'PATCH') {
      if (!requireRoles(req, res, db, OPS_ROLES)) return;
      const id = Number(vehMatch[1]);
      const cur = db.prepare('SELECT * FROM vehicles WHERE id = ?').get(id);
      if (!cur) return sendError(res, 404, 'Vehicle not found');
      const { data } = await readJson(req);
      db.prepare('UPDATE vehicles SET plate_number=?, vehicle_type=?, capacity_tonnes=?, odometer_km=?, next_service_date=?, status=? WHERE id=?')
        .run(data.plate_number ?? cur.plate_number, data.vehicle_type ?? cur.vehicle_type, data.capacity_tonnes ?? cur.capacity_tonnes, data.odometer_km ?? cur.odometer_km, data.next_service_date ?? cur.next_service_date, data.status ?? cur.status, id);
      return sendJson(res, 200, { ok: true });
    }
    if (vehMatch && method === 'DELETE') {
      if (!requireRoles(req, res, db, ['admin'])) return;
      db.prepare('DELETE FROM vehicles WHERE id = ?').run(Number(vehMatch[1]));
      return sendJson(res, 200, { ok: true });
    }

    if (p === '/api/fleet/maintenance' && method === 'GET') {
      if (!requireRoles(req, res, db, STAFF_ROLES)) return;
      const logs = db.prepare('SELECT m.*, v.unit_code, v.plate_number FROM maintenance_logs m JOIN vehicles v ON v.id = m.vehicle_id ORDER BY m.id DESC').all();
      return sendJson(res, 200, { logs });
    }
    if (p === '/api/fleet/maintenance' && method === 'POST') {
      if (!requireRoles(req, res, db, OPS_ROLES)) return;
      const { data } = await readJson(req);
      if (!data.vehicle_id || !data.service_type || !data.service_date) return sendError(res, 400, 'vehicle_id, service_type, service_date required');
      const cost = Math.max(0, Number(data.cost) || 0);
      const r = db.prepare('INSERT INTO maintenance_logs (vehicle_id, service_type, service_date, cost, vendor_name, status, notes) VALUES (?, ?, ?, ?, ?, ?, ?)')
        .run(Number(data.vehicle_id), data.service_type, data.service_date, cost, data.vendor_name || '', data.status || 'scheduled', data.notes || '');
      if (data.status === 'in_progress') {
        db.prepare("UPDATE vehicles SET status = 'maintenance' WHERE id = ?").run(Number(data.vehicle_id));
      }
      if (cost > 0 && data.record_expense) {
        db.prepare('INSERT INTO expenses (category, description, amount, vehicle_id, expense_date) VALUES (?, ?, ?, ?, ?)')
          .run('maintenance', data.service_type + ' (' + (data.vendor_name || 'Fleet Workshop') + ')', cost, Number(data.vehicle_id), data.service_date);
      }
      return sendJson(res, 201, { id: Number(r.lastInsertRowid) });
    }

    // ------------------------------------------------------------------
    // 9. TRIPS & DISPATCH
    // ------------------------------------------------------------------
    if (p === '/api/trips' && method === 'GET') {
      let sql = `
        SELECT t.*, s.tracking_id, s.origin, s.destination, s.mode, d.name AS driver_name,
               v.unit_code, v.plate_number, r.name AS route_name
        FROM trips t
        LEFT JOIN shipments s ON s.id = t.shipment_id
        LEFT JOIN drivers d ON d.id = t.driver_id
        LEFT JOIN vehicles v ON v.id = t.vehicle_id
        LEFT JOIN routes r ON r.id = t.route_id
      `;
      let rows;
      if (user.role === 'driver') rows = db.prepare(sql + ' WHERE t.driver_id = ? ORDER BY t.id DESC').all(user.driver_id);
      else if (STAFF_ROLES.includes(user.role)) rows = db.prepare(sql + ' ORDER BY t.id DESC').all();
      else return sendError(res, 403, 'Forbidden');
      return sendJson(res, 200, { trips: rows });
    }
    if (p === '/api/trips' && method === 'POST') {
      if (!requireRoles(req, res, db, OPS_ROLES)) return;
      const { data } = await readJson(req);
      const code = 'TRIP-' + new Date().getFullYear() + '-' + String(Math.floor(100 + Math.random() * 900));
      const r = db.prepare('INSERT INTO trips (trip_code, shipment_id, driver_id, vehicle_id, route_id, status, notes) VALUES (?, ?, ?, ?, ?, ?, ?)')
        .run(code, data.shipment_id || null, data.driver_id || null, data.vehicle_id || null, data.route_id || null, 'scheduled', data.notes || '');
      addNotification(db, 'Trip Scheduled ' + code, 'Assigned to driver #' + (data.driver_id || '-'), 'info', 'driver');
      return sendJson(res, 201, { id: Number(r.lastInsertRowid), trip_code: code });
    }
    const tripMatch = /^\/api\/trips\/(\d+)$/.exec(p);
    if (tripMatch && method === 'PATCH') {
      const id = Number(tripMatch[1]);
      const trip = db.prepare('SELECT * FROM trips WHERE id = ?').get(id);
      if (!trip) return sendError(res, 404, 'Trip not found');
      if (user.role === 'driver' && trip.driver_id !== user.driver_id) return sendError(res, 403, 'Not your assigned trip');
      if (!OPS_ROLES.includes(user.role) && user.role !== 'driver') return sendError(res, 403, 'Forbidden');
      const { data } = await readJson(req);
      const now = new Date().toISOString().slice(0, 16).replace('T', ' ');
      const status = data.status || trip.status;
      db.prepare('UPDATE trips SET status=?, dispatched_at=?, started_at=?, completed_at=?, notes=? WHERE id=?')
        .run(status, status === 'dispatched' ? now : trip.dispatched_at, status === 'in_transit' ? now : trip.started_at, status === 'completed' ? now : trip.completed_at, data.notes ?? trip.notes, id);
      if (status === 'in_transit') {
        if (trip.driver_id) db.prepare("UPDATE drivers SET status = 'on_trip' WHERE id = ?").run(trip.driver_id);
        if (trip.vehicle_id) db.prepare("UPDATE vehicles SET status = 'on_trip' WHERE id = ?").run(trip.vehicle_id);
        if (trip.shipment_id) db.prepare("UPDATE shipments SET status = 'in_transit', current_step = 2 WHERE id = ?").run(trip.shipment_id);
      } else if (status === 'completed') {
        if (trip.driver_id) db.prepare("UPDATE drivers SET status = 'available' WHERE id = ?").run(trip.driver_id);
        if (trip.vehicle_id) db.prepare("UPDATE vehicles SET status = 'available' WHERE id = ?").run(trip.vehicle_id);
      }
      return sendJson(res, 200, { ok: true, status });
    }

    // ------------------------------------------------------------------
    // 10. ROUTE MANAGEMENT
    // ------------------------------------------------------------------
    if (p === '/api/routes' && method === 'GET') {
      return sendJson(res, 200, { routes: db.prepare('SELECT * FROM routes ORDER BY id DESC').all() });
    }
    if (p === '/api/routes' && method === 'POST') {
      if (!requireRoles(req, res, db, OPS_ROLES)) return;
      const { data } = await readJson(req);
      if (!data.name || !data.origin || !data.destination) return sendError(res, 400, 'name, origin, destination required');
      const r = db.prepare(`
        INSERT INTO routes (name, origin, destination, origin_lat, origin_lon, dest_lat, dest_lon, mode, distance_km, est_hours, toll_estimate, rate_per_tonne_km)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(data.name, data.origin, data.destination, Number(data.origin_lat) || null, Number(data.origin_lon) || null, Number(data.dest_lat) || null, Number(data.dest_lon) || null, data.mode || 'road', Number(data.distance_km) || 0, Number(data.est_hours) || 0, Number(data.toll_estimate) || 0, Number(data.rate_per_tonne_km) || 0.05);
      return sendJson(res, 201, { id: Number(r.lastInsertRowid) });
    }
    const routeMatch = /^\/api\/routes\/(\d+)$/.exec(p);
    if (routeMatch && method === 'DELETE') {
      if (!requireRoles(req, res, db, OPS_ROLES)) return;
      db.prepare('DELETE FROM routes WHERE id = ?').run(Number(routeMatch[1]));
      return sendJson(res, 200, { ok: true });
    }

    // ------------------------------------------------------------------
    // 11. LIVE GPS TRACKING
    // ------------------------------------------------------------------
    if (p === '/api/gps/latest' && method === 'GET') {
      if (!requireRoles(req, res, db, ['admin', 'dispatcher', 'driver'])) return;
      const rows = db.prepare(`
        SELECT g.*, t.trip_code, t.status AS trip_status, s.tracking_id, d.name AS driver_name, v.unit_code
        FROM gps_pings g
        JOIN (SELECT trip_id, MAX(id) AS max_id FROM gps_pings GROUP BY trip_id) latest ON g.id = latest.max_id
        JOIN trips t ON t.id = g.trip_id
        LEFT JOIN shipments s ON s.id = t.shipment_id
        LEFT JOIN drivers d ON d.id = g.driver_id
        LEFT JOIN vehicles v ON v.id = g.vehicle_id
        ${user.role === 'driver' ? 'WHERE t.driver_id = ' + Number(user.driver_id || 0) : ''}
        ORDER BY g.id DESC
      `).all();
      return sendJson(res, 200, { positions: rows });
    }
    const gpsTripMatch = /^\/api\/gps\/(\d+)$/.exec(p);
    if (gpsTripMatch && method === 'GET') {
      const tripId = Number(gpsTripMatch[1]);
      const trip = db.prepare('SELECT * FROM trips WHERE id = ?').get(tripId);
      if (!trip) return sendError(res, 404, 'Trip not found');
      if (user.role === 'driver' && trip.driver_id !== user.driver_id) return sendError(res, 403, 'Forbidden');
      return sendJson(res, 200, { trail: db.prepare('SELECT * FROM gps_pings WHERE trip_id = ? ORDER BY id ASC').all(tripId) });
    }
    if (p === '/api/gps/ping' && method === 'POST') {
      if (!requireRoles(req, res, db, ['admin', 'dispatcher', 'driver'])) return;
      const { data } = await readJson(req);
      const trip = db.prepare('SELECT * FROM trips WHERE id = ?').get(Number(data.trip_id));
      if (!trip) return sendError(res, 404, 'Trip not found');
      if (user.role === 'driver' && trip.driver_id !== user.driver_id) return sendError(res, 403, 'Forbidden');
      const lat = Number(data.lat), lon = Number(data.lon);
      if (!Number.isFinite(lat) || !Number.isFinite(lon)) return sendError(res, 400, 'Valid lat and lon required');
      const r = db.prepare('INSERT INTO gps_pings (trip_id, vehicle_id, driver_id, lat, lon, speed_kmh, heading, note) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
        .run(trip.id, trip.vehicle_id, trip.driver_id, lat, lon, Number(data.speed_kmh) || 0, Number(data.heading) || 0, String(data.note || 'Telemetry ping'));
      return sendJson(res, 201, { id: Number(r.lastInsertRowid) });
    }

    // ------------------------------------------------------------------
    // 12 & 13. WAREHOUSES & INVENTORY
    // ------------------------------------------------------------------
    if (p === '/api/warehouses' && method === 'GET') {
      if (!requireRoles(req, res, db, STAFF_ROLES)) return;
      return sendJson(res, 200, { warehouses: db.prepare('SELECT * FROM warehouses ORDER BY id DESC').all() });
    }
    if (p === '/api/warehouses' && method === 'POST') {
      if (!requireRoles(req, res, db, OPS_ROLES)) return;
      const { data } = await readJson(req);
      if (!data.code || !data.name || !data.city) return sendError(res, 400, 'code, name, city required');
      const r = db.prepare('INSERT INTO warehouses (code, name, city, country, manager, capacity_pallets, used_pallets, temp_zones) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
        .run(data.code, data.name, data.city, data.country || '', data.manager || '', Number(data.capacity_pallets) || 1000, Number(data.used_pallets) || 0, data.temp_zones || 'Ambient');
      return sendJson(res, 201, { id: Number(r.lastInsertRowid) });
    }
    const whMatch = /^\/api\/warehouses\/(\d+)$/.exec(p);
    if (whMatch && method === 'DELETE') {
      if (!requireRoles(req, res, db, ['admin'])) return;
      db.prepare('DELETE FROM warehouses WHERE id = ?').run(Number(whMatch[1]));
      return sendJson(res, 200, { ok: true });
    }

    if (p === '/api/inventory' && method === 'GET') {
      if (!requireRoles(req, res, db, STAFF_ROLES)) return;
      const rows = db.prepare(`
        SELECT i.*, w.code AS warehouse_code, w.name AS warehouse_name, c.company AS customer_name
        FROM inventory i
        LEFT JOIN warehouses w ON w.id = i.warehouse_id
        LEFT JOIN customers c ON c.id = i.customer_id
        ORDER BY i.id DESC
      `).all();
      return sendJson(res, 200, { inventory: rows });
    }
    if (p === '/api/inventory' && method === 'POST') {
      if (!requireRoles(req, res, db, OPS_ROLES)) return;
      const { data } = await readJson(req);
      if (!data.sku || !data.item_name) return sendError(res, 400, 'sku and item_name required');
      const qty = Math.max(0, Number(data.qty) || 0);
      const reorder = Math.max(0, Number(data.reorder_level) || 25);
      const r = db.prepare('INSERT INTO inventory (sku, item_name, warehouse_id, customer_id, qty, reorder_level, unit_weight_kg, location_bin) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
        .run(data.sku, data.item_name, data.warehouse_id || null, data.customer_id || null, qty, reorder, Number(data.unit_weight_kg) || 10, data.location_bin || '');
      if (qty <= reorder) addNotification(db, 'Low Stock Alert', 'SKU ' + data.sku + ' added below reorder level (' + qty + ').', 'warning', 'dispatcher');
      return sendJson(res, 201, { id: Number(r.lastInsertRowid) });
    }
    const invItemMatch = /^\/api\/inventory\/(\d+)$/.exec(p);
    if (invItemMatch && method === 'PATCH') {
      if (!requireRoles(req, res, db, OPS_ROLES)) return;
      const id = Number(invItemMatch[1]);
      const cur = db.prepare('SELECT * FROM inventory WHERE id = ?').get(id);
      if (!cur) return sendError(res, 404, 'SKU not found');
      const { data } = await readJson(req);
      const newQty = data.delta !== undefined ? Math.max(0, cur.qty + Number(data.delta)) : (data.qty !== undefined ? Math.max(0, Number(data.qty)) : cur.qty);
      db.prepare("UPDATE inventory SET qty=?, reorder_level=?, location_bin=?, updated_at=datetime('now') WHERE id=?")
        .run(newQty, data.reorder_level ?? cur.reorder_level, data.location_bin ?? cur.location_bin, id);
      if (newQty <= cur.reorder_level) addNotification(db, 'Low Stock Alert', 'SKU ' + cur.sku + ' is at ' + newQty + ' units.', 'warning', 'dispatcher');
      return sendJson(res, 200, { ok: true, qty: newQty });
    }

    // ------------------------------------------------------------------
    // 14. BILLING & TAX INVOICES (GST CGST/SGST/IGST, VAT, Zero-Rated)
    // ------------------------------------------------------------------
    if (p === '/api/invoices' && method === 'GET') {
      let sql = `
        SELECT i.*, c.company AS customer_name, c.tax_id AS customer_tax_id, s.tracking_id
        FROM invoices i
        LEFT JOIN customers c ON c.id = i.customer_id
        LEFT JOIN shipments s ON s.id = i.shipment_id
      `;
      let rows;
      if (user.role === 'customer') rows = db.prepare(sql + ' WHERE i.customer_id = ? ORDER BY i.id DESC').all(user.customer_id);
      else if (STAFF_ROLES.includes(user.role)) rows = db.prepare(sql + ' ORDER BY i.id DESC').all();
      else return sendError(res, 403, 'Forbidden');
      return sendJson(res, 200, { invoices: rows });
    }
    if (p === '/api/invoices' && method === 'POST') {
      if (!requireRoles(req, res, db, FINANCE_ROLES)) return;
      const { data } = await readJson(req);
      if (!data.customer_id || !Array.isArray(data.items) || !data.items.length) {
        return sendError(res, 400, 'customer_id and at least one line item required');
      }
      const calc = calculateInvoiceTotals(data.items, {
        taxRegime: data.tax_regime || cfg.company.taxRegime,
        taxRate: data.tax_rate,
        discount: data.discount
      });
      const invNo = nextInvoiceNumber(db);
      const r = db.prepare(`
        INSERT INTO invoices (invoice_number, customer_id, shipment_id, currency, tax_regime, tax_rate, subtotal, discount, taxable_amount, cgst_amount, sgst_amount, igst_amount, vat_amount, tax_total, grand_total, amount_paid, balance_due, status, issued_at, due_date, notes)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, date('now'), ?, ?)
      `).run(invNo, Number(data.customer_id), data.shipment_id || null, data.currency || cfg.company.currency, calc.tax_regime, calc.tax_rate, calc.subtotal, calc.discount, calc.taxable_amount, calc.cgst_amount, calc.sgst_amount, calc.igst_amount, calc.vat_amount, calc.tax_total, calc.grand_total, calc.balance_due, data.status || 'issued', data.due_date || '', data.notes || '');
      const invId = Number(r.lastInsertRowid);
      const insItem = db.prepare('INSERT INTO invoice_items (invoice_id, description, sac_code, qty, unit_price, amount) VALUES (?, ?, ?, ?, ?, ?)');
      for (const it of calc.items) insItem.run(invId, it.description, it.sac_code, it.qty, it.unit_price, it.amount);
      addNotification(db, 'Tax Invoice Generated', invNo + ' (' + calc.tax_regime + ') total ' + calc.grand_total.toFixed(2), 'info', 'accountant');
      logAudit(db, user, req, 'CREATE_INVOICE', 'invoice', invNo, calc.tax_regime + ' total ' + calc.grand_total.toFixed(2));
      return sendJson(res, 201, { id: invId, invoice_number: invNo, totals: calc });
    }
    const invPrintMatch = /^\/api\/invoices\/(\d+)\/print$/.exec(p);
    if (invPrintMatch && method === 'GET') {
      const id = Number(invPrintMatch[1]);
      const inv = db.prepare('SELECT i.*, s.tracking_id FROM invoices i LEFT JOIN shipments s ON s.id = i.shipment_id WHERE i.id = ?').get(id);
      if (!inv || !canAccessInvoice(user, inv)) return sendError(res, inv ? 403 : 404, inv ? 'Forbidden' : 'Invoice not found');
      const items = db.prepare('SELECT * FROM invoice_items WHERE invoice_id = ?').all(id);
      const cust = db.prepare('SELECT * FROM customers WHERE id = ?').get(inv.customer_id);
      const payments = db.prepare('SELECT * FROM payments WHERE invoice_id = ? ORDER BY id DESC').all(id);
      return sendHtml(res, 200, renderInvoiceHtml(inv, items, cust, payments));
    }

    // ------------------------------------------------------------------
    // 15. PAYMENTS (Sandbox / Razorpay / Stripe / Manual Bank/UPI)
    // ------------------------------------------------------------------
    if (p === '/api/payments' && method === 'GET') {
      let sql = `
        SELECT p.*, i.invoice_number, c.company AS customer_name
        FROM payments p
        JOIN invoices i ON i.id = p.invoice_id
        LEFT JOIN customers c ON c.id = i.customer_id
      `;
      let rows;
      if (user.role === 'customer') rows = db.prepare(sql + ' WHERE i.customer_id = ? ORDER BY p.id DESC').all(user.customer_id);
      else if (STAFF_ROLES.includes(user.role)) rows = db.prepare(sql + ' ORDER BY p.id DESC').all();
      else return sendError(res, 403, 'Forbidden');
      return sendJson(res, 200, { payments: rows, provider: cfg.payments.provider });
    }

    if (p === '/api/payments/checkout' && method === 'POST') {
      const { data } = await readJson(req);
      const inv = db.prepare('SELECT * FROM invoices WHERE id = ?').get(Number(data.invoice_id));
      if (!inv || !canAccessInvoice(user, inv)) return sendError(res, inv ? 403 : 404, inv ? 'Forbidden' : 'Invoice not found');
      const amount = round2(data.amount !== undefined ? Number(data.amount) : inv.balance_due);
      if (amount <= 0 || amount > inv.balance_due + 0.01) return sendError(res, 400, 'Payment amount must be between 0.01 and balance due (' + inv.balance_due + ')');

      const order = await createPaymentOrder(inv, amount);
      if (order.provider === 'sandbox' && data.confirm_sandbox) {
        db.prepare(`
          INSERT INTO payments (invoice_id, amount, currency, method, provider, gateway_order_id, reference, status)
          VALUES (?, ?, ?, ?, 'sandbox', ?, ?, 'completed')
        `).run(inv.id, amount, inv.currency, data.method || 'card', order.gatewayOrderId, 'SBX-' + crypto.randomBytes(3).toString('hex').toUpperCase());
        const updated = refreshInvoiceTotals(db, inv.id);
        logAudit(db, user, req, 'PAYMENT_SANDBOX', 'invoice', inv.invoice_number, amount.toFixed(2));
        addNotification(db, 'Payment Received', inv.invoice_number + ' paid ' + amount.toFixed(2) + ' (sandbox)', 'success', 'accountant');
        return sendJson(res, 201, { order, invoice: updated, settled: true });
      }
      return sendJson(res, 200, { order, settled: false });
    }

    if (p === '/api/payments/record' && method === 'POST') {
      if (!requireRoles(req, res, db, FINANCE_ROLES)) return;
      const { data } = await readJson(req);
      const inv = db.prepare('SELECT * FROM invoices WHERE id = ?').get(Number(data.invoice_id));
      if (!inv) return sendError(res, 404, 'Invoice not found');
      const amount = round2(Number(data.amount));
      if (amount <= 0) return sendError(res, 400, 'Positive amount required');
      db.prepare(`
        INSERT INTO payments (invoice_id, amount, currency, method, provider, reference, status)
        VALUES (?, ?, ?, ?, 'manual', ?, 'completed')
      `).run(inv.id, amount, inv.currency, data.method || 'bank_transfer', String(data.reference || 'MANUAL-' + Date.now()));
      const updated = refreshInvoiceTotals(db, inv.id);
      logAudit(db, user, req, 'PAYMENT_MANUAL', 'invoice', inv.invoice_number, amount.toFixed(2) + ' via ' + (data.method || 'bank_transfer'));
      addNotification(db, 'Manual Payment Logged', inv.invoice_number + ' received ' + amount.toFixed(2), 'success', 'accountant');
      return sendJson(res, 201, { invoice: updated });
    }

    // ------------------------------------------------------------------
    // 16 & 17. EXPENSES & VENDORS
    // ------------------------------------------------------------------
    if (p === '/api/expenses' && method === 'GET') {
      if (!requireRoles(req, res, db, STAFF_ROLES)) return;
      const rows = db.prepare(`
        SELECT e.*, v.unit_code, vn.name AS vendor_name, t.trip_code
        FROM expenses e
        LEFT JOIN vehicles v ON v.id = e.vehicle_id
        LEFT JOIN vendors vn ON vn.id = e.vendor_id
        LEFT JOIN trips t ON t.id = e.trip_id
        ORDER BY e.id DESC
      `).all();
      return sendJson(res, 200, { expenses: rows });
    }
    if (p === '/api/expenses' && method === 'POST') {
      if (!requireRoles(req, res, db, FINANCE_ROLES.concat(['dispatcher']))) return;
      const { data } = await readJson(req);
      if (!data.category || !data.description || !Number(data.amount)) return sendError(res, 400, 'category, description, amount required');
      const r = db.prepare('INSERT INTO expenses (category, description, amount, trip_id, vehicle_id, vendor_id, expense_date, status) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
        .run(data.category, data.description, round2(data.amount), data.trip_id || null, data.vehicle_id || null, data.vendor_id || null, data.expense_date || new Date().toISOString().slice(0, 10), data.status || 'approved');
      return sendJson(res, 201, { id: Number(r.lastInsertRowid) });
    }
    const expMatch = /^\/api\/expenses\/(\d+)$/.exec(p);
    if (expMatch && method === 'DELETE') {
      if (!requireRoles(req, res, db, FINANCE_ROLES)) return;
      db.prepare('DELETE FROM expenses WHERE id = ?').run(Number(expMatch[1]));
      return sendJson(res, 200, { ok: true });
    }

    if (p === '/api/vendors' && method === 'GET') {
      if (!requireRoles(req, res, db, STAFF_ROLES)) return;
      return sendJson(res, 200, { vendors: db.prepare('SELECT * FROM vendors ORDER BY id DESC').all() });
    }
    if (p === '/api/vendors' && method === 'POST') {
      if (!requireRoles(req, res, db, STAFF_ROLES)) return;
      const { data } = await readJson(req);
      if (!data.name || !data.category) return sendError(res, 400, 'name and category required');
      const r = db.prepare('INSERT INTO vendors (name, category, contact_name, email, phone, tax_id, payment_terms_days, rating) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
        .run(data.name, data.category, data.contact_name || '', data.email || '', data.phone || '', data.tax_id || '', Number(data.payment_terms_days) || 30, Number(data.rating) || 4.5);
      return sendJson(res, 201, { id: Number(r.lastInsertRowid) });
    }
    const vndMatch = /^\/api\/vendors\/(\d+)$/.exec(p);
    if (vndMatch && method === 'DELETE') {
      if (!requireRoles(req, res, db, ['admin'])) return;
      db.prepare('DELETE FROM vendors WHERE id = ?').run(Number(vndMatch[1]));
      return sendJson(res, 200, { ok: true });
    }

    // ------------------------------------------------------------------
    // 18. NOTIFICATIONS
    // ------------------------------------------------------------------
    if (p === '/api/notifications' && method === 'GET') {
      const rows = db.prepare(`
        SELECT * FROM notifications
        WHERE user_id = ? OR role_target = ? OR (role_target = '' AND user_id IS NULL)
        ORDER BY id DESC LIMIT 40
      `).all(user.id, user.role);
      return sendJson(res, 200, { notifications: rows, unread: rows.filter((n) => !n.is_read).length });
    }
    if (p === '/api/notifications/read-all' && method === 'POST') {
      db.prepare('UPDATE notifications SET is_read = 1 WHERE user_id = ? OR role_target = ?').run(user.id, user.role);
      return sendJson(res, 200, { ok: true });
    }

    // ------------------------------------------------------------------
    // 19. REPORTS, ANALYTICS & CSV EXPORTS
    // ------------------------------------------------------------------
    if (p === '/api/reports/summary' && method === 'GET') {
      if (!requireRoles(req, res, db, STAFF_ROLES)) return;
      const byMode = db.prepare('SELECT mode, COUNT(*) AS shipments, COALESCE(SUM(quoted_amount),0) AS value, COALESCE(SUM(co2_kg),0) AS co2_kg FROM shipments GROUP BY mode').all();
      const byExpCat = db.prepare('SELECT category, COALESCE(SUM(amount),0) AS total FROM expenses GROUP BY category ORDER BY total DESC').all();
      const taxBreakdown = db.prepare('SELECT tax_regime, COUNT(*) AS invoices, COALESCE(SUM(taxable_amount),0) AS taxable, COALESCE(SUM(cgst_amount),0) AS cgst, COALESCE(SUM(sgst_amount),0) AS sgst, COALESCE(SUM(igst_amount),0) AS igst, COALESCE(SUM(vat_amount),0) AS vat, COALESCE(SUM(tax_total),0) AS total_tax FROM invoices GROUP BY tax_regime').all();
      const topCustomers = db.prepare('SELECT c.company, COUNT(s.id) AS shipments, COALESCE(SUM(i.grand_total),0) AS billed FROM customers c LEFT JOIN shipments s ON s.customer_id = c.id LEFT JOIN invoices i ON i.customer_id = c.id GROUP BY c.id ORDER BY billed DESC LIMIT 5').all();
      return sendJson(res, 200, { by_mode: byMode, expenses_by_category: byExpCat, tax_breakdown: taxBreakdown, top_customers: topCustomers });
    }

    const exportMatch = /^\/api\/reports\/export\/([a-z]+)$/.exec(p);
    if (exportMatch && method === 'GET') {
      if (!requireRoles(req, res, db, STAFF_ROLES)) return;
      const type = exportMatch[1];
      let csv = '';
      if (type === 'shipments') {
        csv = toCsv(db.prepare('SELECT tracking_id, origin, destination, mode, status, weight_tonnes, quoted_amount, co2_kg, eta_date, created_at FROM shipments ORDER BY id DESC').all(),
          ['tracking_id', 'origin', 'destination', 'mode', 'status', 'weight_tonnes', 'quoted_amount', 'co2_kg', 'eta_date', 'created_at'].map((k) => ({ key: k, label: k.toUpperCase() })));
      } else if (type === 'invoices') {
        csv = toCsv(db.prepare('SELECT invoice_number, tax_regime, tax_rate, subtotal, discount, taxable_amount, cgst_amount, sgst_amount, igst_amount, vat_amount, tax_total, grand_total, amount_paid, balance_due, status, issued_at FROM invoices ORDER BY id DESC').all(),
          ['invoice_number', 'tax_regime', 'tax_rate', 'subtotal', 'discount', 'taxable_amount', 'cgst_amount', 'sgst_amount', 'igst_amount', 'vat_amount', 'tax_total', 'grand_total', 'amount_paid', 'balance_due', 'status', 'issued_at'].map((k) => ({ key: k, label: k.toUpperCase() })));
      } else if (type === 'expenses') {
        csv = toCsv(db.prepare('SELECT category, description, amount, currency, expense_date, status FROM expenses ORDER BY id DESC').all(),
          ['category', 'description', 'amount', 'currency', 'expense_date', 'status'].map((k) => ({ key: k, label: k.toUpperCase() })));
      } else if (type === 'payments') {
        csv = toCsv(db.prepare('SELECT p.id, i.invoice_number, p.amount, p.currency, p.method, p.provider, p.reference, p.status, p.paid_at FROM payments p JOIN invoices i ON i.id = p.invoice_id ORDER BY p.id DESC').all(),
          ['id', 'invoice_number', 'amount', 'currency', 'method', 'provider', 'reference', 'status', 'paid_at'].map((k) => ({ key: k, label: k.toUpperCase() })));
      } else {
        return sendError(res, 400, 'Unknown export type');
      }
      res.writeHead(200, securityHeaders({
        'Content-Type': 'text/csv; charset=utf-8',
        'Content-Disposition': 'attachment; filename="ironline-' + type + '.csv"'
      }));
      res.end(csv);
      return;
    }

    // ------------------------------------------------------------------
    // 22. DOCUMENTS (Safe base64 upload/download)
    // ------------------------------------------------------------------
    if (p === '/api/documents' && method === 'GET') {
      let sql = 'SELECT d.*, s.tracking_id, c.company AS customer_name FROM documents d LEFT JOIN shipments s ON s.id = d.shipment_id LEFT JOIN customers c ON c.id = d.customer_id';
      const rows = user.role === 'customer'
        ? db.prepare(sql + ' WHERE d.customer_id = ? ORDER BY d.id DESC').all(user.customer_id)
        : db.prepare(sql + ' ORDER BY d.id DESC').all();
      return sendJson(res, 200, { documents: rows });
    }
    if (p === '/api/documents' && method === 'POST') {
      const { data } = await readJson(req, cfg.maxUploadBytes * 2);
      const saved = saveDataUrlUpload(data.data_url, data.file_name, cfg.uploadDir, cfg.maxUploadBytes);
      const shipId = Number(data.shipment_id) || null;
      let custId = user.role === 'customer' ? user.customer_id : (Number(data.customer_id) || null);
      if (shipId && !custId) {
        const s = db.prepare('SELECT customer_id FROM shipments WHERE id = ?').get(shipId);
        if (s) custId = s.customer_id;
      }
      const r = db.prepare('INSERT INTO documents (shipment_id, customer_id, doc_type, original_name, stored_name, mime_type, size_bytes, uploaded_by) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
        .run(shipId, custId, data.doc_type || 'BOL', saved.originalName, saved.storedName, saved.mimeType, saved.sizeBytes, user.id);
      return sendJson(res, 201, { id: Number(r.lastInsertRowid), original_name: saved.originalName, size_bytes: saved.sizeBytes });
    }
    const docDlMatch = /^\/api\/documents\/(\d+)\/download$/.exec(p);
    if (docDlMatch && method === 'GET') {
      const doc = db.prepare('SELECT * FROM documents WHERE id = ?').get(Number(docDlMatch[1]));
      if (!doc) return sendError(res, 404, 'Document not found');
      if (user.role === 'customer' && doc.customer_id !== user.customer_id) return sendError(res, 403, 'Forbidden');
      const fp = path.join(cfg.uploadDir, path.basename(doc.stored_name));
      if (!fs.existsSync(fp)) return sendError(res, 404, 'File missing on disk');
      res.writeHead(200, securityHeaders({
        'Content-Type': doc.mime_type,
        'Content-Disposition': 'attachment; filename="' + doc.original_name.replace(/"/g, '') + '"'
      }));
      fs.createReadStream(fp).pipe(res);
      return;
    }
    const docDelMatch = /^\/api\/documents\/(\d+)$/.exec(p);
    if (docDelMatch && method === 'DELETE') {
      if (!requireRoles(req, res, db, OPS_ROLES)) return;
      const doc = db.prepare('SELECT * FROM documents WHERE id = ?').get(Number(docDelMatch[1]));
      if (doc) {
        const fp = path.join(cfg.uploadDir, path.basename(doc.stored_name));
        if (fs.existsSync(fp)) fs.unlinkSync(fp);
        db.prepare('DELETE FROM documents WHERE id = ?').run(doc.id);
      }
      return sendJson(res, 200, { ok: true });
    }

    // ------------------------------------------------------------------
    // 23. DELIVERY PROOF (OTP + PHOTO)
    // ------------------------------------------------------------------
    const podOtpMatch = /^\/api\/shipments\/(\d+)\/pod\/otp$/.exec(p);
    if (podOtpMatch && method === 'POST') {
      if (!requireRoles(req, res, db, ['admin', 'dispatcher', 'driver'])) return;
      const shipId = Number(podOtpMatch[1]);
      const ship = db.prepare('SELECT * FROM shipments WHERE id = ?').get(shipId);
      if (!ship || !canAccessShipment(user, ship)) return sendError(res, ship ? 403 : 404, ship ? 'Forbidden' : 'Shipment not found');
      const otp = String(crypto.randomInt(100000, 999999));
      const hashed = hashOtp(otp);
      const exists = db.prepare('SELECT id FROM delivery_proofs WHERE shipment_id = ?').get(shipId);
      if (exists) db.prepare('UPDATE delivery_proofs SET otp_hash = ?, otp_verified = 0 WHERE shipment_id = ?').run(hashed, shipId);
      else db.prepare('INSERT INTO delivery_proofs (shipment_id, otp_hash, otp_verified) VALUES (?, ?, 0)').run(shipId, hashed);
      addNotification(db, 'POD OTP Generated', 'OTP issued for ' + ship.tracking_id + ' (configure SMS_WEBHOOK_URL for live SMS).', 'info', 'dispatcher');
      return sendJson(res, 200, {
        ok: true,
        message: 'OTP generated and hashed',
        dev_otp: cfg.nodeEnv !== 'production' ? otp : undefined
      });
    }

    const podVerifyMatch = /^\/api\/shipments\/(\d+)\/pod\/verify$/.exec(p);
    if (podVerifyMatch && method === 'POST') {
      if (!requireRoles(req, res, db, ['admin', 'dispatcher', 'driver'])) return;
      const shipId = Number(podVerifyMatch[1]);
      const ship = db.prepare('SELECT * FROM shipments WHERE id = ?').get(shipId);
      if (!ship || !canAccessShipment(user, ship)) return sendError(res, ship ? 403 : 404, ship ? 'Forbidden' : 'Shipment not found');
      const { data } = await readJson(req, cfg.maxUploadBytes * 2);
      const proof = db.prepare('SELECT * FROM delivery_proofs WHERE shipment_id = ?').get(shipId);
      if (!proof || !proof.otp_hash) return sendError(res, 400, 'Generate OTP first');
      if (!verifyOtpHash(String(data.otp || '').trim(), proof.otp_hash)) {
        return sendError(res, 400, 'Invalid OTP code');
      }
      let photoName = proof.photo_stored_name || '';
      let photoMime = proof.photo_mime_type || '';
      if (data.photo_data_url) {
        const saved = saveDataUrlUpload(data.photo_data_url, data.photo_name || 'pod.jpg', cfg.uploadDir, cfg.maxUploadBytes);
        photoName = saved.storedName;
        photoMime = saved.mimeType;
      }
      const now = new Date().toISOString().slice(0, 19).replace('T', ' ');
      db.prepare('UPDATE delivery_proofs SET otp_verified=1, recipient_name=?, note=?, photo_stored_name=?, photo_mime_type=?, verified_at=?, verified_by=? WHERE shipment_id=?')
        .run(String(data.recipient_name || 'Consignee'), String(data.note || ''), photoName, photoMime, now, user.id, shipId);
      db.prepare("UPDATE shipments SET status='delivered', current_step=4 WHERE id=?").run(shipId);
      db.prepare('INSERT INTO shipment_events (shipment_id, event_time, location, description) VALUES (?, ?, ?, ?)')
        .run(shipId, now, ship.destination, 'POD verified via OTP' + (photoName ? ' + photo' : '') + ' · Received by ' + String(data.recipient_name || 'Consignee'));
      addNotification(db, 'Delivery Confirmed (POD)', ship.tracking_id + ' verified and marked delivered.', 'success', 'admin');
      logAudit(db, user, req, 'POD_VERIFIED', 'shipment', ship.tracking_id, 'Recipient: ' + String(data.recipient_name || 'Consignee'));
      return sendJson(res, 200, { ok: true, has_photo: Boolean(photoName), verified_at: now });
    }

    const podPhotoMatch = /^\/api\/shipments\/(\d+)\/pod\/photo$/.exec(p);
    if (podPhotoMatch && method === 'GET') {
      const shipId = Number(podPhotoMatch[1]);
      const ship = db.prepare('SELECT * FROM shipments WHERE id = ?').get(shipId);
      if (!ship || !canAccessShipment(user, ship)) return sendError(res, ship ? 403 : 404, 'Not found');
      const proof = db.prepare('SELECT * FROM delivery_proofs WHERE shipment_id = ?').get(shipId);
      if (!proof || !proof.photo_stored_name) return sendError(res, 404, 'No POD photo');
      const fp = path.join(cfg.uploadDir, path.basename(proof.photo_stored_name));
      if (!fs.existsSync(fp)) return sendError(res, 404, 'Missing photo');
      res.writeHead(200, securityHeaders({ 'Content-Type': proof.photo_mime_type || 'image/jpeg' }));
      fs.createReadStream(fp).pipe(res);
      return;
    }

    // ------------------------------------------------------------------
    // 24. SUPPORT & COMPLAINTS
    // ------------------------------------------------------------------
    if (p === '/api/tickets' && method === 'GET') {
      let sql = 'SELECT t.*, c.company AS customer_name, s.tracking_id FROM tickets t LEFT JOIN customers c ON c.id = t.customer_id LEFT JOIN shipments s ON s.id = t.shipment_id';
      const rows = user.role === 'customer'
        ? db.prepare(sql + ' WHERE t.customer_id = ? ORDER BY t.id DESC').all(user.customer_id)
        : db.prepare(sql + ' ORDER BY t.id DESC').all();
      const enriched = rows.map((tk) => Object.assign({}, tk, {
        messages: db.prepare('SELECT * FROM ticket_messages WHERE ticket_id = ? ORDER BY id ASC').all(tk.id)
      }));
      return sendJson(res, 200, { tickets: enriched });
    }
    if (p === '/api/tickets' && method === 'POST') {
      const { data } = await readJson(req);
      if (!data.subject || !data.message) return sendError(res, 400, 'subject and message required');
      const code = 'SUP-' + Math.floor(1000 + Math.random() * 9000);
      const custId = user.role === 'customer' ? user.customer_id : (Number(data.customer_id) || null);
      const r = db.prepare('INSERT INTO tickets (ticket_code, customer_id, shipment_id, subject, category, priority, status) VALUES (?, ?, ?, ?, ?, ?, ?)')
        .run(code, custId, data.shipment_id || null, String(data.subject), data.category || 'general', data.priority || 'medium', 'open');
      db.prepare('INSERT INTO ticket_messages (ticket_id, user_id, sender_name, sender_role, message) VALUES (?, ?, ?, ?, ?)')
        .run(r.lastInsertRowid, user.id, user.name, user.role, String(data.message));
      addNotification(db, 'New Support Ticket ' + code, String(data.subject), data.priority === 'urgent' ? 'warning' : 'info', 'dispatcher');
      return sendJson(res, 201, { id: Number(r.lastInsertRowid), ticket_code: code });
    }
    const tkMsgMatch = /^\/api\/tickets\/(\d+)\/messages$/.exec(p);
    if (tkMsgMatch && method === 'POST') {
      const id = Number(tkMsgMatch[1]);
      const tk = db.prepare('SELECT * FROM tickets WHERE id = ?').get(id);
      if (!tk) return sendError(res, 404, 'Ticket not found');
      if (user.role === 'customer' && tk.customer_id !== user.customer_id) return sendError(res, 403, 'Forbidden');
      const { data } = await readJson(req);
      if (!data.message) return sendError(res, 400, 'message required');
      db.prepare('INSERT INTO ticket_messages (ticket_id, user_id, sender_name, sender_role, message) VALUES (?, ?, ?, ?, ?)')
        .run(id, user.id, user.name, user.role, String(data.message));
      if (data.status && STAFF_ROLES.includes(user.role)) {
        db.prepare('UPDATE tickets SET status = ? WHERE id = ?').run(data.status, id);
      }
      return sendJson(res, 201, { ok: true });
    }

    // ------------------------------------------------------------------
    // 25. AI-BASED ROUTE OPTIMIZATION (Haversine + Nearest-Neighbor + 2-opt)
    // ------------------------------------------------------------------
    if (p === '/api/ai/optimize-route' && method === 'POST') {
      const { data } = await readJson(req);
      const result = await optimizeRoute(data);
      return sendJson(res, 200, result);
    }

    // ------------------------------------------------------------------
    // 26. AUDIT LOG (Admin only — immutable read-only trail)
    // ------------------------------------------------------------------
    if (p === '/api/audit' && method === 'GET') {
      if (!requireRoles(req, res, db, ['admin'])) return;
      const q = String(url.searchParams.get('q') || '').trim().toLowerCase();
      let rows = db.prepare('SELECT * FROM audit_logs ORDER BY id DESC LIMIT 200').all();
      if (q) {
        rows = rows.filter((r) =>
          (r.action + ' ' + r.entity + ' ' + r.entity_id + ' ' + r.user_name + ' ' + r.details).toLowerCase().includes(q)
        );
      }
      return sendJson(res, 200, { logs: rows });
    }

    // ------------------------------------------------------------------
    // 27. AR AGING REPORT & CREDIT-LIMIT CHECK
    // ------------------------------------------------------------------
    if (p === '/api/reports/aging' && method === 'GET') {
      if (!requireRoles(req, res, db, STAFF_ROLES)) return;
      const rows = db.prepare(`
        SELECT i.id, i.invoice_number, i.customer_id, c.company, c.credit_limit, i.balance_due, i.issued_at, i.due_date, i.currency,
               CAST(julianday('now') - julianday(COALESCE(NULLIF(i.due_date,''), i.issued_at)) AS INTEGER) AS days_past_due
        FROM invoices i
        LEFT JOIN customers c ON c.id = i.customer_id
        WHERE i.balance_due > 0.009
        ORDER BY days_past_due DESC
      `).all();

      const totals = { b0_30: 0, b31_60: 0, b61_90: 0, b90_plus: 0, total: 0 };
      const byCust = {};
      rows.forEach((r) => {
        const d = Number(r.days_past_due) || 0;
        const b = Number(r.balance_due) || 0;
        const bucket = d > 90 ? 'b90_plus' : (d > 60 ? 'b61_90' : (d > 30 ? 'b31_60' : 'b0_30'));
        totals[bucket] = round2(totals[bucket] + b);
        totals.total = round2(totals.total + b);
        const ck = r.company || 'Unknown';
        if (!byCust[ck]) byCust[ck] = { company: ck, credit_limit: Number(r.credit_limit) || 0, b0_30: 0, b31_60: 0, b61_90: 0, b90_plus: 0, total: 0 };
        byCust[ck][bucket] = round2(byCust[ck][bucket] + b);
        byCust[ck].total = round2(byCust[ck].total + b);
      });
      const customers = Object.values(byCust).map((c) => Object.assign({}, c, { over_limit: c.credit_limit > 0 && c.total > c.credit_limit }));
      return sendJson(res, 200, { totals, customers, invoices: rows });
    }

    // ------------------------------------------------------------------
    // 28. COMPLIANCE EXPIRY ALERTS (Driver License / Vehicle Insurance & PUC)
    // ------------------------------------------------------------------
    if (p === '/api/compliance/alerts' && method === 'GET') {
      const alerts = [];
      const checkDate = (dateStr, kind, label) => {
        if (!dateStr) return;
        const diffDays = Math.floor((new Date(dateStr + 'T00:00:00Z').getTime() - Date.now()) / 86400000);
        if (diffDays <= 30) {
          alerts.push({
            kind, label, expiry_date: dateStr, days_left: diffDays,
            severity: diffDays < 0 ? 'expired' : 'warning'
          });
        }
      };
      if (user.role === 'driver') {
        const d = db.prepare('SELECT * FROM drivers WHERE id = ?').get(user.driver_id);
        if (d) checkDate(d.license_expiry, 'driver_license', 'License · ' + d.name);
      } else if (STAFF_ROLES.includes(user.role)) {
        db.prepare('SELECT name, license_expiry FROM drivers').all().forEach((d) => checkDate(d.license_expiry, 'driver_license', 'Driver License · ' + d.name));
        db.prepare('SELECT unit_code, insurance_expiry, puc_expiry FROM vehicles').all().forEach((v) => {
          checkDate(v.insurance_expiry, 'vehicle_insurance', 'Insurance · ' + v.unit_code);
          checkDate(v.puc_expiry, 'vehicle_puc', 'PUC · ' + v.unit_code);
        });
      }
      alerts.sort((a, b) => a.days_left - b.days_left);
      return sendJson(res, 200, { alerts });
    }

    // ------------------------------------------------------------------
    // 29. DRIVER PAYOUTS & ADVANCES
    // ------------------------------------------------------------------
    if (p === '/api/payouts' && method === 'GET') {
      let sql = `
        SELECT dp.*, d.name AS driver_name, t.trip_code
        FROM driver_payouts dp
        JOIN drivers d ON d.id = dp.driver_id
        LEFT JOIN trips t ON t.id = dp.trip_id
      `;
      let rows;
      if (user.role === 'driver') rows = db.prepare(sql + ' WHERE dp.driver_id = ? ORDER BY dp.id DESC').all(user.driver_id);
      else if (STAFF_ROLES.includes(user.role)) rows = db.prepare(sql + ' ORDER BY dp.id DESC').all();
      else return sendError(res, 403, 'Forbidden');
      return sendJson(res, 200, { payouts: rows });
    }
    if (p === '/api/payouts' && method === 'POST') {
      if (!requireRoles(req, res, db, FINANCE_ROLES.concat(['dispatcher']))) return;
      const { data } = await readJson(req);
      if (!data.driver_id || !Number(data.amount)) return sendError(res, 400, 'driver_id and amount required');
      const r = db.prepare('INSERT INTO driver_payouts (driver_id, trip_id, payout_type, amount, currency, status, reference, notes) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
        .run(Number(data.driver_id), data.trip_id || null, data.payout_type || 'trip_settlement', round2(data.amount), data.currency || cfg.company.currency, 'pending', data.reference || '', data.notes || '');
      logAudit(db, user, req, 'CREATE_PAYOUT', 'driver_payout', r.lastInsertRowid, 'Driver #' + data.driver_id + ' · ' + round2(data.amount));
      return sendJson(res, 201, { id: Number(r.lastInsertRowid) });
    }
    const payoutPatch = /^\/api\/payouts\/(\d+)$/.exec(p);
    if (payoutPatch && method === 'PATCH') {
      if (!requireRoles(req, res, db, FINANCE_ROLES)) return;
      const id = Number(payoutPatch[1]);
      const cur = db.prepare('SELECT * FROM driver_payouts WHERE id = ?').get(id);
      if (!cur) return sendError(res, 404, 'Payout not found');
      const { data } = await readJson(req);
      const nextStatus = data.status || 'paid';
      const ref = data.reference || cur.reference || ('DP-' + Date.now().toString().slice(-6));
      const now = new Date().toISOString().slice(0, 19).replace('T', ' ');
      db.prepare('UPDATE driver_payouts SET status=?, reference=?, paid_at=? WHERE id=?').run(nextStatus, ref, nextStatus === 'paid' ? now : cur.paid_at, id);
      if (nextStatus === 'paid' && cur.status !== 'paid') {
        db.prepare('INSERT INTO expenses (category, description, amount, currency, trip_id, expense_date) VALUES (?, ?, ?, ?, ?, date(\'now\'))')
          .run('allowance', 'Driver payout (' + cur.payout_type + ') · Ref ' + ref, cur.amount, cur.currency, cur.trip_id || null);
        logAudit(db, user, req, 'PAY_DRIVER', 'driver_payout', id, 'Paid ' + cur.amount + ' · Ref ' + ref);
      }
      return sendJson(res, 200, { ok: true, status: nextStatus, reference: ref });
    }

    // ------------------------------------------------------------------
    // 30. CHANGE PASSWORD (Current user)
    // ------------------------------------------------------------------
    if (p === '/api/auth/change-password' && method === 'POST') {
      const { data } = await readJson(req);
      const curPw = String(data.current_password || '');
      const newPw = String(data.new_password || '');
      if (newPw.length < 8) return sendError(res, 400, 'New password must be at least 8 characters');
      const full = db.prepare('SELECT password_hash FROM users WHERE id = ?').get(user.id);
      if (!full || !verifyPassword(curPw, full.password_hash)) return sendError(res, 400, 'Current password is incorrect');
      db.prepare('UPDATE users SET password_hash = ? WHERE id = ?').run(hashPassword(newPw), user.id);
      logAudit(db, user, req, 'PASSWORD_CHANGED', 'user', user.id, user.email);
      return sendJson(res, 200, { ok: true });
    }

    // ------------------------------------------------------------------
    // 31. GLOBAL SEARCH (Ctrl+K Command Palette — RBAC scoped)
    // ------------------------------------------------------------------
    if (p === '/api/search' && method === 'GET') {
      const q = String(url.searchParams.get('q') || '').trim().toLowerCase();
      const like = '%' + q + '%';
      const results = [];
      if (q.length >= 1) {
        if (user.role === 'customer') {
          db.prepare('SELECT id, tracking_id, origin, destination, status FROM shipments WHERE customer_id = ? AND (LOWER(tracking_id) LIKE ? OR LOWER(origin) LIKE ? OR LOWER(destination) LIKE ?) LIMIT 6')
            .all(user.customer_id, like, like, like)
            .forEach((s) => results.push({ view: 'shipments', kind: 'Shipment', title: s.tracking_id, sub: s.origin + ' → ' + s.destination + ' · ' + s.status }));
          db.prepare('SELECT id, invoice_number, status, grand_total FROM invoices WHERE customer_id = ? AND LOWER(invoice_number) LIKE ? LIMIT 5')
            .all(user.customer_id, like)
            .forEach((i) => results.push({ view: 'invoices', kind: 'Invoice', title: i.invoice_number, sub: '$' + i.grand_total + ' · ' + i.status }));
        } else if (user.role === 'driver') {
          db.prepare('SELECT t.id, t.trip_code, t.status, s.tracking_id FROM trips t LEFT JOIN shipments s ON s.id = t.shipment_id WHERE t.driver_id = ? AND (LOWER(t.trip_code) LIKE ? OR LOWER(COALESCE(s.tracking_id,\'\')) LIKE ?) LIMIT 6')
            .all(user.driver_id, like, like)
            .forEach((t) => results.push({ view: 'trips', kind: 'Trip', title: t.trip_code, sub: (t.tracking_id || '') + ' · ' + t.status }));
        } else {
          db.prepare('SELECT id, tracking_id, origin, destination, status FROM shipments WHERE LOWER(tracking_id) LIKE ? OR LOWER(origin) LIKE ? OR LOWER(destination) LIKE ? LIMIT 6')
            .all(like, like, like)
            .forEach((s) => results.push({ view: 'shipments', kind: 'Shipment', title: s.tracking_id, sub: s.origin + ' → ' + s.destination + ' · ' + s.status }));
          db.prepare('SELECT id, invoice_number, status, grand_total FROM invoices WHERE LOWER(invoice_number) LIKE ? LIMIT 5')
            .all(like)
            .forEach((i) => results.push({ view: 'invoices', kind: 'Invoice', title: i.invoice_number, sub: '$' + i.grand_total + ' · ' + i.status }));
          db.prepare('SELECT id, company, contact_name FROM customers WHERE LOWER(company) LIKE ? OR LOWER(contact_name) LIKE ? LIMIT 5')
            .all(like, like)
            .forEach((c) => results.push({ view: 'customers', kind: 'Customer', title: c.company, sub: c.contact_name }));
          db.prepare('SELECT id, name, license_no FROM drivers WHERE LOWER(name) LIKE ? OR LOWER(license_no) LIKE ? LIMIT 4')
            .all(like, like)
            .forEach((d) => results.push({ view: 'drivers', kind: 'Driver', title: d.name, sub: d.license_no }));
          db.prepare('SELECT id, ticket_code, subject, status FROM tickets WHERE LOWER(ticket_code) LIKE ? OR LOWER(subject) LIKE ? LIMIT 4')
            .all(like, like)
            .forEach((t) => results.push({ view: 'tickets', kind: 'Ticket', title: t.ticket_code, sub: t.subject + ' · ' + t.status }));
        }
      }
      return sendJson(res, 200, { results });
    }

    // ------------------------------------------------------------------
    // 32. SHAREABLE EXPIRING TRACKING LINKS
    // ------------------------------------------------------------------
    const shareMatch = /^\/api\/shipments\/(\d+)\/share$/.exec(p);
    if (shareMatch && method === 'POST') {
      const shipId = Number(shareMatch[1]);
      const ship = db.prepare('SELECT * FROM shipments WHERE id = ?').get(shipId);
      if (!ship || !canAccessShipment(user, ship)) return sendError(res, ship ? 403 : 404, ship ? 'Forbidden' : 'Shipment not found');
      const { data } = await readJson(req);
      const days = Math.max(1, Math.min(30, Number(data.days) || 7));
      const token = crypto.randomBytes(12).toString('hex');
      const expDate = new Date(Date.now() + days * 86400000).toISOString().slice(0, 10);
      db.prepare('INSERT INTO share_tokens (token, shipment_id, created_by, expires_at) VALUES (?, ?, ?, ?)')
        .run(token, shipId, user.id, expDate);
      logAudit(db, user, req, 'SHARE_LINK', 'shipment', ship.tracking_id, 'Expires ' + expDate);
      return sendJson(res, 201, {
        token,
        expires_at: expDate,
        url: cfg.appUrl.replace(/\/$/, '') + '/track/' + token,
        path: '/track/' + token
      });
    }

    // ------------------------------------------------------------------
    // 33. CREDIT / DEBIT NOTES (GST/VAT Adjustment Notes)
    // ------------------------------------------------------------------
    if (p === '/api/notes' && method === 'GET') {
      if (!requireRoles(req, res, db, STAFF_ROLES)) return;
      const rows = db.prepare(`
        SELECT n.*, i.invoice_number, c.company AS customer_name
        FROM credit_debit_notes n
        JOIN invoices i ON i.id = n.invoice_id
        LEFT JOIN customers c ON c.id = i.customer_id
        ORDER BY n.id DESC
      `).all();
      return sendJson(res, 200, { notes: rows });
    }
    if (p === '/api/notes' && method === 'POST') {
      if (!requireRoles(req, res, db, FINANCE_ROLES)) return;
      const { data } = await readJson(req);
      const inv = db.prepare('SELECT * FROM invoices WHERE id = ?').get(Number(data.invoice_id));
      if (!inv) return sendError(res, 404, 'Invoice not found');
      const noteType = data.note_type === 'debit' ? 'debit' : 'credit';
      const amount = Math.max(0.01, Number(data.amount) || 0);
      const reason = String(data.reason || '').trim();
      if (!reason) return sendError(res, 400, 'reason required');
      const calc = calculateInvoiceTotals([{ description: reason, qty: 1, unit_price: amount }], {
        taxRegime: inv.tax_regime,
        taxRate: inv.tax_rate
      });
      const prefix = noteType === 'credit' ? 'CN-' : 'DN-';
      const noteNo = prefix + new Date().getFullYear() + '-' + String(Math.floor(1000 + Math.random() * 9000));
      const r = db.prepare(`
        INSERT INTO credit_debit_notes (note_number, invoice_id, note_type, reason, subtotal, tax_regime, tax_rate, tax_total, grand_total)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(noteNo, inv.id, noteType, reason, calc.subtotal, calc.tax_regime, calc.tax_rate, calc.tax_total, calc.grand_total);
      const updated = refreshInvoiceTotals(db, inv.id);
      logAudit(db, user, req, noteType === 'credit' ? 'CREDIT_NOTE' : 'DEBIT_NOTE', 'invoice', inv.invoice_number, noteNo + ' · ' + calc.grand_total.toFixed(2));
      return sendJson(res, 201, { id: Number(r.lastInsertRowid), note_number: noteNo, grand_total: calc.grand_total, invoice: updated });
    }
    const notePrintMatch = /^\/api\/notes\/(\d+)\/print$/.exec(p);
    if (notePrintMatch && method === 'GET') {
      if (!requireRoles(req, res, db, STAFF_ROLES)) return;
      const note = db.prepare('SELECT * FROM credit_debit_notes WHERE id = ?').get(Number(notePrintMatch[1]));
      if (!note) return sendError(res, 404, 'Note not found');
      const inv = db.prepare('SELECT * FROM invoices WHERE id = ?').get(note.invoice_id);
      const cust = inv && inv.customer_id ? db.prepare('SELECT * FROM customers WHERE id = ?').get(inv.customer_id) : null;
      return sendHtml(res, 200, renderNoteHtml(note, inv, cust));
    }

    // ------------------------------------------------------------------
    // 34. CONSOLIDATED MONTHLY BILLING
    // ------------------------------------------------------------------
    if (p === '/api/invoices/consolidate' && method === 'POST') {
      if (!requireRoles(req, res, db, FINANCE_ROLES)) return;
      const { data } = await readJson(req);
      const custId = Number(data.customer_id);
      if (!custId) return sendError(res, 400, 'customer_id required');
      const cust = db.prepare('SELECT * FROM customers WHERE id = ?').get(custId);
      if (!cust) return sendError(res, 404, 'Customer not found');
      const uninvoiced = db.prepare(`
        SELECT s.* FROM shipments s
        WHERE s.customer_id = ?
          AND s.invoice_id IS NULL
          AND NOT EXISTS (SELECT 1 FROM invoices i WHERE i.shipment_id = s.id)
      `).all(custId);
      if (!uninvoiced.length) return sendError(res, 400, 'No uninvoiced shipments found for ' + cust.company);
      const lineItems = uninvoiced.map((s) => ({
        description: s.tracking_id + ' · ' + s.mode.toUpperCase() + ' (' + s.origin + ' → ' + s.destination + ', ' + s.weight_tonnes + 't)',
        sac_code: cfg.company.sacCode,
        qty: 1,
        unit_price: Number(s.quoted_amount) || 500
      }));
      const calc = calculateInvoiceTotals(lineItems, {
        taxRegime: data.tax_regime || cfg.company.taxRegime,
        taxRate: data.tax_rate
      });
      const invNo = nextInvoiceNumber(db);
      const ir = db.prepare(`
        INSERT INTO invoices (invoice_number, customer_id, currency, tax_regime, tax_rate, subtotal, discount, taxable_amount, cgst_amount, sgst_amount, igst_amount, vat_amount, tax_total, grand_total, amount_paid, balance_due, status, issued_at, due_date, notes)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, 'issued', date('now'), date('now','+30 day'), ?)
      `).run(invNo, custId, cfg.company.currency, calc.tax_regime, calc.tax_rate, calc.subtotal, calc.discount, calc.taxable_amount, calc.cgst_amount, calc.sgst_amount, calc.igst_amount, calc.vat_amount, calc.tax_total, calc.grand_total, calc.balance_due, 'Consolidated invoice covering ' + uninvoiced.length + ' shipment(s).');
      const invId = Number(ir.lastInsertRowid);
      const insItem = db.prepare('INSERT INTO invoice_items (invoice_id, description, sac_code, qty, unit_price, amount) VALUES (?, ?, ?, ?, ?, ?)');
      for (const it of calc.items) insItem.run(invId, it.description, it.sac_code, it.qty, it.unit_price, it.amount);
      const updShip = db.prepare('UPDATE shipments SET invoice_id = ? WHERE id = ?');
      for (const s of uninvoiced) updShip.run(invId, s.id);
      logAudit(db, user, req, 'CONSOLIDATED_INVOICE', 'invoice', invNo, cust.company + ' · ' + uninvoiced.length + ' shipments');
      return sendJson(res, 201, { id: invId, invoice_number: invNo, shipment_count: uninvoiced.length, totals: calc });
    }

    // ------------------------------------------------------------------
    // 35. ADMIN 1-CLICK SQLITE BACKUP (VACUUM INTO snapshot)
    // ------------------------------------------------------------------
    if (p === '/api/admin/backup' && method === 'GET') {
      if (!requireRoles(req, res, db, ['admin'])) return;
      const stamp = new Date().toISOString().slice(0, 10);
      const tmpFile = path.join(os.tmpdir(), 'ironline-backup-' + stamp + '-' + crypto.randomBytes(4).toString('hex') + '.db');
      db.exec("VACUUM INTO '" + tmpFile.replace(/'/g, "''") + "'");
      const stats = fs.statSync(tmpFile);
      logAudit(db, user, req, 'DB_BACKUP', 'system', stamp, Math.round(stats.size / 1024) + ' KB');
      res.writeHead(200, securityHeaders({
        'Content-Type': 'application/octet-stream',
        'Content-Length': stats.size,
        'Content-Disposition': 'attachment; filename="ironline-backup-' + stamp + '.db"'
      }));
      const stream = fs.createReadStream(tmpFile);
      stream.on('close', () => { try { fs.unlinkSync(tmpFile); } catch (_) {} });
      stream.pipe(res);
      return;
    }

    return sendError(res, 404, 'API route not found: ' + method + ' ' + p);
  } catch (err) {
    const status = err && err.status ? err.status : 500;
    return sendError(res, status, err && err.message ? err.message : 'Internal server error');
  }
}

module.exports = { handleApi };
