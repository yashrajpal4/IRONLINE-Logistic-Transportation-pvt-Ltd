'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const { getConfig } = require('./env');
const { hashPassword } = require('./auth');
const { calculateInvoiceTotals } = require('./billing');

let dbInstance = null;

function getDb() {
  if (!dbInstance) return initDb();
  return dbInstance;
}

function initDb() {
  if (dbInstance) return dbInstance;
  const cfg = getConfig();
  fs.mkdirSync(path.dirname(cfg.dbPath), { recursive: true });
  fs.mkdirSync(cfg.uploadDir, { recursive: true });

  const db = new DatabaseSync(cfg.dbPath);
  db.exec('PRAGMA journal_mode = WAL;');
  db.exec('PRAGMA foreign_keys = ON;');

  db.exec(`
    CREATE TABLE IF NOT EXISTS customers (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      company TEXT NOT NULL,
      contact_name TEXT NOT NULL,
      email TEXT NOT NULL,
      phone TEXT DEFAULT '',
      tax_id TEXT DEFAULT '',
      state TEXT DEFAULT 'Maharashtra',
      billing_address TEXT DEFAULT '',
      payment_terms_days INTEGER DEFAULT 15,
      credit_limit REAL DEFAULT 50000,
      status TEXT DEFAULT 'active',
      created_at TEXT DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS vehicles (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      unit_code TEXT UNIQUE NOT NULL,
      plate_number TEXT NOT NULL,
      vehicle_type TEXT NOT NULL,
      mode TEXT DEFAULT 'road',
      capacity_tonnes REAL DEFAULT 20,
      fuel_type TEXT DEFAULT 'diesel',
      odometer_km INTEGER DEFAULT 0,
      next_service_date TEXT DEFAULT '',
      status TEXT DEFAULT 'available',
      created_at TEXT DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS drivers (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      phone TEXT NOT NULL,
      email TEXT DEFAULT '',
      license_no TEXT NOT NULL,
      license_expiry TEXT DEFAULT '',
      vehicle_id INTEGER REFERENCES vehicles(id) ON DELETE SET NULL,
      safety_score INTEGER DEFAULT 95,
      status TEXT DEFAULT 'available',
      created_at TEXT DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS users (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      email TEXT UNIQUE NOT NULL,
      password_hash TEXT NOT NULL,
      role TEXT NOT NULL CHECK(role IN ('admin','dispatcher','accountant','customer','driver')),
      phone TEXT DEFAULT '',
      customer_id INTEGER REFERENCES customers(id) ON DELETE SET NULL,
      driver_id INTEGER REFERENCES drivers(id) ON DELETE SET NULL,
      active INTEGER DEFAULT 1,
      created_at TEXT DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS routes (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      origin TEXT NOT NULL,
      destination TEXT NOT NULL,
      origin_lat REAL,
      origin_lon REAL,
      dest_lat REAL,
      dest_lon REAL,
      mode TEXT NOT NULL,
      distance_km INTEGER DEFAULT 0,
      est_hours REAL DEFAULT 0,
      toll_estimate REAL DEFAULT 0,
      rate_per_tonne_km REAL DEFAULT 0.05,
      active INTEGER DEFAULT 1,
      created_at TEXT DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS warehouses (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      code TEXT UNIQUE NOT NULL,
      name TEXT NOT NULL,
      city TEXT NOT NULL,
      country TEXT NOT NULL,
      manager TEXT DEFAULT '',
      capacity_pallets INTEGER DEFAULT 1000,
      used_pallets INTEGER DEFAULT 0,
      temp_zones TEXT DEFAULT 'Ambient',
      status TEXT DEFAULT 'active',
      created_at TEXT DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS inventory (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      sku TEXT UNIQUE NOT NULL,
      item_name TEXT NOT NULL,
      warehouse_id INTEGER REFERENCES warehouses(id) ON DELETE SET NULL,
      customer_id INTEGER REFERENCES customers(id) ON DELETE SET NULL,
      qty INTEGER DEFAULT 0,
      reorder_level INTEGER DEFAULT 25,
      unit_weight_kg REAL DEFAULT 10,
      location_bin TEXT DEFAULT '',
      updated_at TEXT DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS shipments (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      tracking_id TEXT UNIQUE NOT NULL,
      customer_id INTEGER REFERENCES customers(id) ON DELETE SET NULL,
      origin TEXT NOT NULL,
      destination TEXT NOT NULL,
      mode TEXT NOT NULL,
      cargo_type TEXT DEFAULT 'dry',
      weight_tonnes REAL DEFAULT 1,
      container_ref TEXT DEFAULT '',
      vessel_or_unit TEXT DEFAULT '',
      seal_or_temp TEXT DEFAULT '',
      customs_ref TEXT DEFAULT '',
      status TEXT DEFAULT 'booked',
      current_step INTEGER DEFAULT 0,
      eta_date TEXT DEFAULT '',
      quoted_amount REAL DEFAULT 0,
      co2_kg REAL DEFAULT 0,
      priority INTEGER DEFAULT 0,
      notes TEXT DEFAULT '',
      created_at TEXT DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS shipment_events (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      shipment_id INTEGER NOT NULL REFERENCES shipments(id) ON DELETE CASCADE,
      event_time TEXT NOT NULL,
      location TEXT DEFAULT '',
      description TEXT NOT NULL,
      created_at TEXT DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS trips (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      trip_code TEXT UNIQUE NOT NULL,
      shipment_id INTEGER REFERENCES shipments(id) ON DELETE SET NULL,
      driver_id INTEGER REFERENCES drivers(id) ON DELETE SET NULL,
      vehicle_id INTEGER REFERENCES vehicles(id) ON DELETE SET NULL,
      route_id INTEGER REFERENCES routes(id) ON DELETE SET NULL,
      status TEXT DEFAULT 'scheduled',
      dispatched_at TEXT DEFAULT '',
      started_at TEXT DEFAULT '',
      completed_at TEXT DEFAULT '',
      notes TEXT DEFAULT '',
      created_at TEXT DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS gps_pings (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      trip_id INTEGER NOT NULL REFERENCES trips(id) ON DELETE CASCADE,
      vehicle_id INTEGER REFERENCES vehicles(id) ON DELETE SET NULL,
      driver_id INTEGER REFERENCES drivers(id) ON DELETE SET NULL,
      lat REAL NOT NULL,
      lon REAL NOT NULL,
      speed_kmh REAL DEFAULT 0,
      heading REAL DEFAULT 0,
      note TEXT DEFAULT '',
      pinged_at TEXT DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS maintenance_logs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      vehicle_id INTEGER NOT NULL REFERENCES vehicles(id) ON DELETE CASCADE,
      service_type TEXT NOT NULL,
      service_date TEXT NOT NULL,
      cost REAL DEFAULT 0,
      vendor_name TEXT DEFAULT '',
      status TEXT DEFAULT 'scheduled',
      notes TEXT DEFAULT '',
      created_at TEXT DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS vendors (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      category TEXT NOT NULL,
      contact_name TEXT DEFAULT '',
      email TEXT DEFAULT '',
      phone TEXT DEFAULT '',
      tax_id TEXT DEFAULT '',
      payment_terms_days INTEGER DEFAULT 30,
      rating REAL DEFAULT 4.5,
      status TEXT DEFAULT 'active',
      created_at TEXT DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS invoices (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      invoice_number TEXT UNIQUE NOT NULL,
      customer_id INTEGER REFERENCES customers(id) ON DELETE SET NULL,
      shipment_id INTEGER REFERENCES shipments(id) ON DELETE SET NULL,
      currency TEXT DEFAULT 'USD',
      tax_regime TEXT DEFAULT 'GST_INTRA',
      tax_rate REAL DEFAULT 18,
      subtotal REAL DEFAULT 0,
      discount REAL DEFAULT 0,
      taxable_amount REAL DEFAULT 0,
      cgst_amount REAL DEFAULT 0,
      sgst_amount REAL DEFAULT 0,
      igst_amount REAL DEFAULT 0,
      vat_amount REAL DEFAULT 0,
      tax_total REAL DEFAULT 0,
      grand_total REAL DEFAULT 0,
      amount_paid REAL DEFAULT 0,
      balance_due REAL DEFAULT 0,
      status TEXT DEFAULT 'draft',
      issued_at TEXT DEFAULT (date('now')),
      due_date TEXT DEFAULT '',
      notes TEXT DEFAULT '',
      created_at TEXT DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS invoice_items (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      invoice_id INTEGER NOT NULL REFERENCES invoices(id) ON DELETE CASCADE,
      description TEXT NOT NULL,
      sac_code TEXT DEFAULT '996511',
      qty REAL DEFAULT 1,
      unit_price REAL DEFAULT 0,
      amount REAL DEFAULT 0
    );

    CREATE TABLE IF NOT EXISTS payments (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      invoice_id INTEGER NOT NULL REFERENCES invoices(id) ON DELETE CASCADE,
      amount REAL NOT NULL,
      currency TEXT DEFAULT 'USD',
      method TEXT DEFAULT 'bank_transfer',
      provider TEXT DEFAULT 'manual',
      gateway_order_id TEXT DEFAULT '',
      reference TEXT DEFAULT '',
      status TEXT DEFAULT 'completed',
      paid_at TEXT DEFAULT (datetime('now')),
      created_at TEXT DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS expenses (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      category TEXT NOT NULL,
      description TEXT NOT NULL,
      amount REAL NOT NULL,
      currency TEXT DEFAULT 'USD',
      trip_id INTEGER REFERENCES trips(id) ON DELETE SET NULL,
      vehicle_id INTEGER REFERENCES vehicles(id) ON DELETE SET NULL,
      vendor_id INTEGER REFERENCES vendors(id) ON DELETE SET NULL,
      expense_date TEXT DEFAULT (date('now')),
      status TEXT DEFAULT 'approved',
      created_at TEXT DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS documents (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      shipment_id INTEGER REFERENCES shipments(id) ON DELETE SET NULL,
      customer_id INTEGER REFERENCES customers(id) ON DELETE SET NULL,
      doc_type TEXT NOT NULL,
      original_name TEXT NOT NULL,
      stored_name TEXT NOT NULL,
      mime_type TEXT NOT NULL,
      size_bytes INTEGER DEFAULT 0,
      uploaded_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
      created_at TEXT DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS delivery_proofs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      shipment_id INTEGER UNIQUE NOT NULL REFERENCES shipments(id) ON DELETE CASCADE,
      otp_hash TEXT DEFAULT '',
      otp_verified INTEGER DEFAULT 0,
      recipient_name TEXT DEFAULT '',
      note TEXT DEFAULT '',
      photo_stored_name TEXT DEFAULT '',
      photo_mime_type TEXT DEFAULT '',
      verified_at TEXT DEFAULT '',
      verified_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
      created_at TEXT DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS tickets (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      ticket_code TEXT UNIQUE NOT NULL,
      customer_id INTEGER REFERENCES customers(id) ON DELETE SET NULL,
      shipment_id INTEGER REFERENCES shipments(id) ON DELETE SET NULL,
      subject TEXT NOT NULL,
      category TEXT DEFAULT 'general',
      priority TEXT DEFAULT 'medium',
      status TEXT DEFAULT 'open',
      created_at TEXT DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS ticket_messages (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      ticket_id INTEGER NOT NULL REFERENCES tickets(id) ON DELETE CASCADE,
      user_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
      sender_name TEXT NOT NULL,
      sender_role TEXT NOT NULL,
      message TEXT NOT NULL,
      created_at TEXT DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS notifications (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id INTEGER REFERENCES users(id) ON DELETE CASCADE,
      role_target TEXT DEFAULT '',
      title TEXT NOT NULL,
      body TEXT NOT NULL,
      level TEXT DEFAULT 'info',
      is_read INTEGER DEFAULT 0,
      created_at TEXT DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS quote_requests (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      ref_code TEXT UNIQUE NOT NULL,
      name TEXT NOT NULL,
      email TEXT NOT NULL,
      mode TEXT NOT NULL,
      lane TEXT NOT NULL,
      notes TEXT DEFAULT '',
      urgent INTEGER DEFAULT 0,
      status TEXT DEFAULT 'new',
      converted_shipment_id INTEGER REFERENCES shipments(id) ON DELETE SET NULL,
      created_at TEXT DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS audit_logs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id INTEGER,
      user_name TEXT DEFAULT 'System',
      user_role TEXT DEFAULT 'system',
      action TEXT NOT NULL,
      entity TEXT NOT NULL,
      entity_id TEXT DEFAULT '',
      details TEXT DEFAULT '',
      ip_address TEXT DEFAULT '',
      created_at TEXT DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS driver_payouts (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      driver_id INTEGER NOT NULL REFERENCES drivers(id) ON DELETE CASCADE,
      trip_id INTEGER REFERENCES trips(id) ON DELETE SET NULL,
      payout_type TEXT NOT NULL DEFAULT 'trip_settlement',
      amount REAL NOT NULL,
      currency TEXT DEFAULT 'USD',
      status TEXT DEFAULT 'pending',
      reference TEXT DEFAULT '',
      notes TEXT DEFAULT '',
      paid_at TEXT DEFAULT '',
      created_at TEXT DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS share_tokens (
      token TEXT PRIMARY KEY,
      shipment_id INTEGER NOT NULL REFERENCES shipments(id) ON DELETE CASCADE,
      created_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
      expires_at TEXT NOT NULL,
      created_at TEXT DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS credit_debit_notes (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      note_number TEXT UNIQUE NOT NULL,
      invoice_id INTEGER NOT NULL REFERENCES invoices(id) ON DELETE CASCADE,
      note_type TEXT NOT NULL CHECK(note_type IN ('credit','debit')),
      reason TEXT NOT NULL,
      subtotal REAL DEFAULT 0,
      tax_regime TEXT DEFAULT 'GST_INTRA',
      tax_rate REAL DEFAULT 18,
      tax_total REAL DEFAULT 0,
      grand_total REAL DEFAULT 0,
      issued_at TEXT DEFAULT (date('now')),
      created_at TEXT DEFAULT (datetime('now'))
    );
  `);

  // Safe additive column migrations for existing databases
  const safeAlter = (sql) => { try { db.exec(sql); } catch (_) {} };
  safeAlter("ALTER TABLE vehicles ADD COLUMN insurance_expiry TEXT DEFAULT ''");
  safeAlter("ALTER TABLE vehicles ADD COLUMN puc_expiry TEXT DEFAULT ''");
  safeAlter("ALTER TABLE shipments ADD COLUMN eway_bill_no TEXT DEFAULT ''");
  safeAlter("ALTER TABLE shipments ADD COLUMN freight_terms TEXT DEFAULT 'TBB'");
  safeAlter("ALTER TABLE shipments ADD COLUMN declared_value REAL DEFAULT 0");
  safeAlter("ALTER TABLE shipments ADD COLUMN invoice_id INTEGER");

  seedIfEmpty(db, cfg);

  // Seed sample compliance dates & payouts if empty
  const payoutCnt = db.prepare('SELECT COUNT(*) AS c FROM driver_payouts').get().c;
  if (payoutCnt === 0) {
    const firstDrv = db.prepare('SELECT id FROM drivers ORDER BY id ASC LIMIT 1').get();
    const firstTrip = db.prepare('SELECT id FROM trips ORDER BY id ASC LIMIT 1').get();
    if (firstDrv) {
      db.prepare("INSERT INTO driver_payouts (driver_id, trip_id, payout_type, amount, currency, status, reference, notes) VALUES (?, ?, 'diesel_allowance', 320, 'USD', 'paid', 'PAY-D-101', 'Rotterdam Europoort fuel advance')").run(firstDrv.id, firstTrip ? firstTrip.id : null);
      db.prepare("INSERT INTO driver_payouts (driver_id, trip_id, payout_type, amount, currency, status, reference, notes) VALUES (?, ?, 'trip_settlement', 480, 'USD', 'pending', '', 'Awaiting Hamburg POD confirmation')").run(firstDrv.id, firstTrip ? firstTrip.id : null);
    }
    db.prepare("UPDATE vehicles SET insurance_expiry = date('now','+18 day'), puc_expiry = date('now','+90 day') WHERE unit_code = 'TR-208'").run();
    db.prepare("UPDATE vehicles SET insurance_expiry = date('now','+180 day'), puc_expiry = date('now','+12 day') WHERE unit_code = 'RF-104'").run();
    db.prepare("UPDATE drivers SET license_expiry = date('now','+22 day') WHERE email = 'marcus@ironline.local'").run();
    db.prepare("UPDATE shipments SET eway_bill_no = '281094552019', freight_terms = 'TBB', declared_value = 48500 WHERE tracking_id = 'IL-8841-SEA'").run();
  }

  dbInstance = db;
  return db;
}

function logAudit(db, user, req, action, entity, entityId, details) {
  try {
    const ip = req ? (req.headers['x-forwarded-for'] || req.socket?.remoteAddress || '') : '';
    db.prepare(
      'INSERT INTO audit_logs (user_id, user_name, user_role, action, entity, entity_id, details, ip_address) VALUES (?, ?, ?, ?, ?, ?, ?, ?)'
    ).run(
      user ? user.id : null,
      user ? user.name : 'System',
      user ? user.role : 'system',
      String(action || ''),
      String(entity || ''),
      String(entityId === undefined || entityId === null ? '' : entityId),
      String(details || '').slice(0, 400),
      String(ip).slice(0, 80)
    );
  } catch (_) {}
}

function addNotification(db, title, body, level, roleTarget, userId) {
  db.prepare(
    'INSERT INTO notifications (user_id, role_target, title, body, level) VALUES (?, ?, ?, ?, ?)'
  ).run(userId || null, roleTarget || '', title, body, level || 'info');
}

function seedIfEmpty(db, cfg) {
  const userCount = db.prepare('SELECT COUNT(*) AS c FROM users').get().c;
  if (userCount > 0) return;

  // Customers (aligned with public testimonials including Yashraj Pal!)
  const insCust = db.prepare(`
    INSERT INTO customers (company, contact_name, email, phone, tax_id, state, billing_address, payment_terms_days, credit_limit)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  const c1 = insCust.run('Harbour Fit Group', 'Yashraj Pal', 'customer@harbourfit.local', '+91 98201 11220', '27AABCH8812F1Z9', 'Maharashtra', '88 Marine Trade Centre, Mumbai 400001', 15, 120000).lastInsertRowid;
  const c2 = insCust.run('Northline Projects', 'Ana Park', 'ana@northline.example', '+1 312 555 0144', 'US-36-4918201', 'Illinois', '240 W Madison St, Chicago, IL', 30, 200000).lastInsertRowid;
  const c3 = insCust.run('Coastline Foods', 'Liam Carter', 'liam@coastline.example', '+31 10 555 0198', 'NL812345678B01', 'Rotterdam', 'Maasvlakte Boulevard 12, Rotterdam', 15, 95000).lastInsertRowid;

  // Vehicles
  const insVeh = db.prepare(`
    INSERT INTO vehicles (unit_code, plate_number, vehicle_type, mode, capacity_tonnes, fuel_type, odometer_km, next_service_date, status)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  const v1 = insVeh.run('TR-208', 'NL-88-KRT', 'Curtain Semi-Trailer', 'road', 24, 'diesel', 84200, '2027-01-20', 'on_trip').lastInsertRowid;
  const v2 = insVeh.run('RF-104', 'MH-43-BG-4421', 'Active Reefer Truck', 'road', 18, 'diesel', 52100, '2027-02-10', 'available').lastInsertRowid;
  const v3 = insVeh.run('FB-312', 'IL-TRK-9021', '40ft Container Chassis', 'road', 32, 'hybrid', 39450, '2027-01-05', 'maintenance').lastInsertRowid;
  const v4 = insVeh.run('IR-412', 'RAIL-CONS-412', 'Double-Stack Rail Consist', 'rail', 1400, 'electric', 194000, '2027-03-01', 'on_trip').lastInsertRowid;

  // Drivers
  const insDrv = db.prepare(`
    INSERT INTO drivers (name, phone, email, license_no, license_expiry, vehicle_id, safety_score, status)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `);
  const d1 = insDrv.run('Rohan Deshmukh', '+91 98200 44109', 'driver@ironline.local', 'MH43-2019-88412', '2028-09-14', v1, 98, 'on_trip').lastInsertRowid;
  const d2 = insDrv.run('Elena Novak', '+31 6 555 20118', 'elena@ironline.local', 'EU-NL-901244', '2029-04-02', v2, 96, 'available').lastInsertRowid;
  const d3 = insDrv.run('Marcus Cole', '+1 312 555 0172', 'marcus@ironline.local', 'IL-CDL-552109', '2027-11-30', v4, 94, 'on_trip').lastInsertRowid;

  // Users (all roles!)
  const pw = hashPassword(cfg.demoPassword);
  const insUser = db.prepare(`
    INSERT INTO users (name, email, password_hash, role, phone, customer_id, driver_id)
    VALUES (?, ?, ?, ?, ?, ?, ?)
  `);
  insUser.run('Vikram Mehta', 'admin@ironline.local', pw, 'admin', '+91 22 4090 1101', null, null);
  insUser.run('Priya Sharma', 'dispatch@ironline.local', pw, 'dispatcher', '+91 22 4090 1102', null, null);
  insUser.run('Daniel Ross', 'accounts@ironline.local', pw, 'accountant', '+91 22 4090 1103', null, null);
  const custUserId = insUser.run('Yashraj Pal', 'customer@harbourfit.local', pw, 'customer', '+91 98201 11220', c1, null).lastInsertRowid;
  insUser.run('Rohan Deshmukh', 'driver@ironline.local', pw, 'driver', '+91 98200 44109', null, d1);

  // Routes
  const insRoute = db.prepare(`
    INSERT INTO routes (name, origin, destination, origin_lat, origin_lon, dest_lat, dest_lon, mode, distance_km, est_hours, toll_estimate, rate_per_tonne_km)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  const r1 = insRoute.run('JNPT → Rotterdam Sea', 'Mumbai (JNPT)', 'Rotterdam', 18.95, 72.95, 51.92, 4.48, 'ocean', 7120, 360, 420, 0.021).lastInsertRowid;
  const r2 = insRoute.run('Chicago → Halifax Rail', 'Chicago', 'Halifax', 41.88, -87.63, 44.65, -63.58, 'rail', 2160, 74, 180, 0.042).lastInsertRowid;
  const r3 = insRoute.run('Rotterdam → Hamburg Linehaul', 'Rotterdam', 'Hamburg', 51.92, 4.48, 53.55, 9.99, 'road', 530, 8.5, 95, 0.095).lastInsertRowid;
  const r4 = insRoute.run('Frankfurt → Singapore Air', 'Frankfurt', 'Singapore', 50.03, 8.56, 1.36, 103.99, 'air', 10280, 26, 260, 0.34).lastInsertRowid;

  // Warehouses
  const insWh = db.prepare(`
    INSERT INTO warehouses (code, name, city, country, manager, capacity_pallets, used_pallets, temp_zones)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `);
  const w1 = insWh.run('WH-BOM-01', 'JNPT Bonded Hub', 'Navi Mumbai', 'India', 'S. Kulkarni', 2400, 1840, 'Ambient / Cold +2 to +8°C').lastInsertRowid;
  const w2 = insWh.run('WH-RTM-02', 'Maasvlakte Cross-Dock', 'Rotterdam', 'Netherlands', 'J. Bakker', 3200, 2110, 'Ambient / Reefer -20°C').lastInsertRowid;
  const w3 = insWh.run('WH-CHI-03', 'Southland Rail Depot', 'Chicago', 'USA', 'R. Jenkins', 1800, 920, 'Ambient').lastInsertRowid;

  // Inventory
  const insInv = db.prepare(`
    INSERT INTO inventory (sku, item_name, warehouse_id, customer_id, qty, reorder_level, unit_weight_kg, location_bin)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `);
  insInv.run('HF-VALVE-400', 'Industrial Steel Valves', w1, c1, 340, 100, 14.5, 'A-04-B');
  insInv.run('HF-SEAL-99', 'Thermal Gasket Packs', w1, c1, 18, 40, 3.2, 'A-09-C');
  insInv.run('NP-BEAM-12', 'Modular Bridge Brackets', w3, c2, 120, 30, 88.0, 'R-02-A');
  insInv.run('CF-SPICE-05', 'Vacuum Packed Spice Lots', w2, c3, 520, 150, 22.0, 'C-01-D');

  // Vendors
  const insVnd = db.prepare(`
    INSERT INTO vendors (name, category, contact_name, email, phone, tax_id, payment_terms_days, rating)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `);
  const vn1 = insVnd.run('Meridian Sea Lines', 'ocean_carrier', 'Capt. H. Rao', 'ops@meridiansea.example', '+91 22 5011 9001', '27AABCM2201D1Z2', 30, 4.8).lastInsertRowid;
  const vn2 = insVnd.run('EuroRail Express', 'rail_carrier', 'K. Fischer', 'cargo@eurorail.example', '+49 40 555 910', 'DE298401992', 30, 4.7).lastInsertRowid;
  const vn3 = insVnd.run('Harbour Diesel & Fleet', 'fuel_service', 'M. Patel', 'fleet@hdiesel.example', '+91 22 5011 4400', '27AABCH1102M1Z6', 15, 4.6).lastInsertRowid;

  // Shipments (exact same IDs featured on public index.html!)
  const insShip = db.prepare(`
    INSERT INTO shipments (tracking_id, customer_id, origin, destination, mode, cargo_type, weight_tonnes, container_ref, vessel_or_unit, seal_or_temp, customs_ref, status, current_step, eta_date, quoted_amount, co2_kg, priority, notes)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  const s1 = insShip.run('IL-8841-SEA', c1, 'Mumbai (JNPT)', 'Rotterdam', 'ocean', 'dry', 21.4, 'ILCU 482910-4 (40ft HC)', 'MV North Meridian · V-214', 'High-Sec #7742 · Dry', 'NL-IMP-991042', 'customs', 3, '2026-12-27', 4280, 2285, 0, 'Pre-cleared import manifest').lastInsertRowid;
  const s2 = insShip.run('IL-2094-RL', c2, 'Chicago Intermodal Ramp', 'Port of Halifax', 'rail', 'dry', 18.95, 'ILRU 119034-8 (53ft Domestic)', 'TRAIN IR-412 Eastbound', '690 kg CO₂ saved vs road', 'CA-BOND-38120', 'in_transit', 2, '2026-12-28', 2490, 1146, 0, 'Infrastructure bracket lot').lastInsertRowid;
  const s3 = insShip.run('IL-5510-AIR', c1, 'Frankfurt (FRA)', 'Singapore (SIN)', 'air', 'reefer', 2.64, '774-90128411 · PMC-884', 'ILC-902 Freighter', '+4.2 °C avg (spec +2 to +8 °C)', 'SG-GDP-44102', 'delivered', 4, '2026-12-24', 11200, 15198, 1, 'GDP pharma cold chain').lastInsertRowid;
  const s4 = insShip.run('IL-7328-RD', c3, 'Rotterdam Europoort', 'Hamburg Distribution', 'road', 'dry', 14.2, '26 EUR Pallets', 'Tractor TR-208 · Curtain Trailer', 'GPS active A1 corridor', 'EU-T1-88120', 'in_transit', 2, '2026-12-26', 1180, 722, 1, 'Urgent retail replenishment').lastInsertRowid;

  const insEv = db.prepare('INSERT INTO shipment_events (shipment_id, event_time, location, description) VALUES (?, ?, ?, ?)');
  insEv.run(s1, '26 Dec · 08:40 CET', 'Rotterdam', 'Pre-arrival entry cleared by Rotterdam customs broker.');
  insEv.run(s1, '23 Dec · 19:12 UTC', 'Suez', 'Passed Suez northern convoy; berth window confirmed.');
  insEv.run(s1, '14 Dec · 06:05 IST', 'Mumbai (JNPT)', 'Loaded onto MV North Meridian at JNPT Terminal 3.');
  insEv.run(s1, '12 Dec · 14:20 IST', 'Mumbai (JNPT)', 'Booking confirmed; empty container gated out.');

  insEv.run(s2, '26 Dec · 04:15 EST', 'Montreal', 'Cleared Montreal interchange ahead of target slot.');
  insEv.run(s2, '24 Dec · 21:30 CST', 'Chicago', 'Departed Chicago Southland yard on consist IR-412.');
  insEv.run(s2, '24 Dec · 11:08 CST', 'Chicago', 'Container inspected and crane-loaded to flatcar 14B.');

  insEv.run(s3, '24 Dec · 14:02 SGT', 'Singapore', 'Proof of delivery signed at Tuas dock 4; zero excursion.');
  insEv.run(s3, '24 Dec · 09:20 SGT', 'Changi Airport', 'Released from Changi Cargo Centre priority lane.');
  insEv.run(s3, '23 Dec · 18:45 CET', 'Frankfurt', 'Flight ILC-902 departed Frankfurt Cargo City South.');

  insEv.run(s4, '26 Dec · 12:18 CET', 'Bremen', 'Passed Bremen checkpoint on schedule; traffic clear.');
  insEv.run(s4, '26 Dec · 06:55 CET', 'Rotterdam', 'Departed Rotterdam Maasvlakte cross-dock bay 11.');

  // Trips & GPS pings
  const insTrip = db.prepare(`
    INSERT INTO trips (trip_code, shipment_id, driver_id, vehicle_id, route_id, status, dispatched_at, started_at, notes)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  const t1 = insTrip.run('TRIP-2026-01', s4, d1, v1, r3, 'in_transit', '2026-12-26 06:00', '2026-12-26 06:55', 'Rotterdam to Hamburg priority FTL').lastInsertRowid;
  const t2 = insTrip.run('TRIP-2026-02', s2, d3, v4, r2, 'in_transit', '2026-12-24 19:00', '2026-12-24 21:30', 'Eastbound rail consist IR-412').lastInsertRowid;
  insTrip.run('TRIP-2026-03', s1, d2, v2, r1, 'scheduled', '', '', 'Final Rotterdam port drayage leg');

  const insPing = db.prepare(`
    INSERT INTO gps_pings (trip_id, vehicle_id, driver_id, lat, lon, speed_kmh, heading, note)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `);
  insPing.run(t1, v1, d1, 51.9244, 4.4777, 0, 72, 'Departed Rotterdam bay 11');
  insPing.run(t1, v1, d1, 52.5200, 6.9500, 78, 65, 'Crossing NL/DE border corridor');
  insPing.run(t1, v1, d1, 53.0793, 8.8017, 81, 48, 'Passed Bremen checkpoint');
  insPing.run(t2, v4, d3, 41.8781, -87.6298, 0, 75, 'Chicago Southland departure');
  insPing.run(t2, v4, d3, 45.5017, -73.5673, 62, 88, 'Montreal interchange');

  // Maintenance log
  db.prepare(`
    INSERT INTO maintenance_logs (vehicle_id, service_type, service_date, cost, vendor_name, status, notes)
    VALUES (?, ?, ?, ?, ?, ?, ?)
  `).run(v3, 'Brake & Axle Inspection', '2026-12-26', 840, 'Harbour Diesel & Fleet', 'in_progress', 'Routine 40k km chassis check');

  // Invoices (with real GST & VAT calculations!)
  const calc1 = calculateInvoiceTotals([
    { description: 'Ocean Freight FCL 40ft HC (Mumbai → Rotterdam)', sac_code: '996511', qty: 1, unit_price: 3850 },
    { description: 'Export Customs Pre-Clearance & THC', sac_code: '996712', qty: 1, unit_price: 430 }
  ], { taxRegime: 'GST_INTRA', taxRate: 18, discount: 0, amountPaid: 2500 });

  const inv1 = db.prepare(`
    INSERT INTO invoices (invoice_number, customer_id, shipment_id, currency, tax_regime, tax_rate, subtotal, discount, taxable_amount, cgst_amount, sgst_amount, igst_amount, vat_amount, tax_total, grand_total, amount_paid, balance_due, status, issued_at, due_date, notes)
    VALUES (?, ?, ?, 'USD', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'partial', '2026-12-14', '2026-12-29', 'Partial advance received via bank transfer.')
  `).run('INV-2026-0001', c1, s1, calc1.tax_regime, calc1.tax_rate, calc1.subtotal, calc1.discount, calc1.taxable_amount, calc1.cgst_amount, calc1.sgst_amount, calc1.igst_amount, calc1.vat_amount, calc1.tax_total, calc1.grand_total, 2500, calc1.balance_due).lastInsertRowid;

  const insItem = db.prepare('INSERT INTO invoice_items (invoice_id, description, sac_code, qty, unit_price, amount) VALUES (?, ?, ?, ?, ?, ?)');
  for (const it of calc1.items) insItem.run(inv1, it.description, it.sac_code, it.qty, it.unit_price, it.amount);

  db.prepare(`
    INSERT INTO payments (invoice_id, amount, currency, method, provider, gateway_order_id, reference, status, paid_at)
    VALUES (?, ?, 'USD', 'bank_transfer', 'manual', 'ADV-001', 'UTR-20261214-8821', 'completed', '2026-12-14 17:10:00')
  `).run(inv1, 2500);

  const calc2 = calculateInvoiceTotals([
    { description: 'GDP Air Express Cold Chain (FRA → SIN)', sac_code: '996531', qty: 1, unit_price: 11200 }
  ], { taxRegime: 'ZERO_RATED', taxRate: 0, discount: 200, amountPaid: 11000 });
  const inv2 = db.prepare(`
    INSERT INTO invoices (invoice_number, customer_id, shipment_id, currency, tax_regime, tax_rate, subtotal, discount, taxable_amount, cgst_amount, sgst_amount, igst_amount, vat_amount, tax_total, grand_total, amount_paid, balance_due, status, issued_at, due_date, notes)
    VALUES (?, ?, ?, 'USD', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'paid', '2026-12-22', '2027-01-06', 'Export zero-rated under LUT.')
  `).run('INV-2026-0002', c1, s3, calc2.tax_regime, calc2.tax_rate, calc2.subtotal, calc2.discount, calc2.taxable_amount, calc2.cgst_amount, calc2.sgst_amount, calc2.igst_amount, calc2.vat_amount, calc2.tax_total, calc2.grand_total, 11000, calc2.balance_due).lastInsertRowid;
  for (const it of calc2.items) insItem.run(inv2, it.description, it.sac_code, it.qty, it.unit_price, it.amount);
  db.prepare(`
    INSERT INTO payments (invoice_id, amount, currency, method, provider, gateway_order_id, reference, status, paid_at)
    VALUES (?, ?, 'USD', 'card', 'sandbox', 'ORD-PAID88', 'TXN-IL-5510', 'completed', '2026-12-23 09:15:00')
  `).run(inv2, 11000);

  const calc3 = calculateInvoiceTotals([
    { description: 'Direct FTL Linehaul (Rotterdam → Hamburg)', sac_code: '996511', qty: 1, unit_price: 1180 }
  ], { taxRegime: 'VAT', taxRate: 21, discount: 0, amountPaid: 0 });
  const inv3 = db.prepare(`
    INSERT INTO invoices (invoice_number, customer_id, shipment_id, currency, tax_regime, tax_rate, subtotal, discount, taxable_amount, cgst_amount, sgst_amount, igst_amount, vat_amount, tax_total, grand_total, amount_paid, balance_due, status, issued_at, due_date, notes)
    VALUES (?, ?, ?, 'USD', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'issued', '2026-12-25', '2027-01-09', 'Standard EU 21% VAT applied.')
  `).run('INV-2026-0003', c3, s4, calc3.tax_regime, calc3.tax_rate, calc3.subtotal, calc3.discount, calc3.taxable_amount, calc3.cgst_amount, calc3.sgst_amount, calc3.igst_amount, calc3.vat_amount, calc3.tax_total, calc3.grand_total, 0, calc3.balance_due).lastInsertRowid;
  for (const it of calc3.items) insItem.run(inv3, it.description, it.sac_code, it.qty, it.unit_price, it.amount);

  // Expenses
  const insExp = db.prepare('INSERT INTO expenses (category, description, amount, trip_id, vehicle_id, vendor_id, expense_date) VALUES (?, ?, ?, ?, ?, ?, ?)');
  insExp.run('fuel', 'Diesel fill-up Rotterdam Europoort', 420, t1, v1, vn3, '2026-12-26');
  insExp.run('toll', 'A1 Autobahn freight toll pass', 95, t1, v1, null, '2026-12-26');
  insExp.run('maintenance', 'Brake & axle inspection FB-312', 840, null, v3, vn3, '2026-12-26');
  insExp.run('carrier_fee', 'Ocean slot reservation V-214', 2100, null, null, vn1, '2026-12-14');
  insExp.run('rail_tariff', 'Intermodal rail trackage IR-412', 1120, t2, v4, vn2, '2026-12-24');

  // Delivery proof already verified for delivered shipment s3
  db.prepare(`
    INSERT INTO delivery_proofs (shipment_id, otp_verified, recipient_name, note, verified_at)
    VALUES (?, 1, 'K. Tan · Tuas Bio Hub', 'Signed on dock 4; zero thermal excursion.', '2026-12-24 14:02:00')
  `).run(s3);

  // Ticket
  const tk1 = db.prepare(`
    INSERT INTO tickets (ticket_code, customer_id, shipment_id, subject, category, priority, status)
    VALUES (?, ?, ?, ?, ?, ?, ?)
  `).run('SUP-1041', c1, s1, 'Confirm Rotterdam berth gate release time', 'customs', 'high', 'in_progress').lastInsertRowid;
  db.prepare(`
    INSERT INTO ticket_messages (ticket_id, sender_name, sender_role, message)
    VALUES (?, ?, ?, ?)
  `).run(tk1, 'Yashraj Pal', 'customer', 'Please share the confirmed gate release slot so our receiver can book unloading.');
  db.prepare(`
    INSERT INTO ticket_messages (ticket_id, sender_name, sender_role, message)
    VALUES (?, ?, ?, ?)
  `).run(tk1, 'Priya Sharma', 'dispatcher', 'Entry NL-IMP-991042 cleared this morning. Gate release slot is confirmed for 27 Dec 09:00 CET.');

  // Seed Notifications
  addNotification(db, 'Customs Pre-Clearance Approved', 'IL-8841-SEA cleared Rotterdam import entry NL-IMP-991042.', 'success', 'admin');
  addNotification(db, 'Low Stock Alert', 'SKU HF-SEAL-99 (Thermal Gasket Packs) is at 18 units (reorder 40).', 'warning', 'dispatcher');
  addNotification(db, 'Partial Payment Received', 'INV-2026-0001 received $2,500.00 via bank transfer.', 'info', 'accountant');
  addNotification(db, 'Welcome to Customer Portal', 'Track shipments, pay GST invoices, and download documents in one place.', 'info', '', Number(custUserId));
}

module.exports = { getDb, initDb, addNotification, logAudit };
