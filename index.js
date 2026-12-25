'use strict';

const path = require('node:path');
const { loadEnv } = require('../lib/env');
loadEnv();

const { initDb, getDb } = require('../lib/db');
const { handleApi } = require('../routes/api');
const { renderPublicTrackHtml } = require('../lib/billing');
const { serveStatic, sendError, sendHtml } = require('../lib/http');

const ROOT = path.resolve(__dirname, '..');

let booted = false;
function ensureBoot() {
  if (!booted) {
    initDb();
    booted = true;
  }
}

module.exports = function handler(req, res) {
  ensureBoot();
  const url = new URL(req.url || '/', 'https://' + (req.headers.host || 'localhost'));
  const pathname = decodeURIComponent(url.pathname);

  if (pathname.startsWith('/api/')) {
    return handleApi(req, res, url);
  }

  // Shareable read-only expiring tracking page
  const trackMatch = /^\/track\/([a-f0-9]{16,48})$/i.exec(pathname);
  if (trackMatch) {
    const db = getDb();
    const row = db.prepare('SELECT * FROM share_tokens WHERE token = ?').get(trackMatch[1]);
    if (!row) return sendError(res, 404, 'Tracking link not found');
    if (row.expires_at < new Date().toISOString().slice(0, 10)) {
      return sendHtml(res, 410, '<!doctype html><body style="font-family:sans-serif;background:#0a0b0c;color:#f7f5ef;padding:60px;text-align:center"><h1>Tracking link expired</h1><p>Ask the shipper for a fresh link.</p></body>');
    }
    const ship = db.prepare('SELECT id, tracking_id, origin, destination, mode, weight_tonnes, status, current_step, eta_date FROM shipments WHERE id = ?').get(row.shipment_id);
    if (!ship) return sendError(res, 404, 'Shipment not found');
    const events = db.prepare('SELECT event_time, description FROM shipment_events WHERE shipment_id = ? ORDER BY id DESC').all(ship.id);
    const pod = db.prepare('SELECT otp_verified, recipient_name FROM delivery_proofs WHERE shipment_id = ?').get(ship.id);
    return sendHtml(res, 200, renderPublicTrackHtml(ship, events, pod, row.expires_at));
  }

  // Block sensitive directories explicitly
  if (
    pathname.startsWith('/.env') ||
    pathname.startsWith('/data/') ||
    pathname.startsWith('/uploads/') ||
    pathname.startsWith('/lib/') ||
    pathname.startsWith('/routes/')
  ) {
    return sendError(res, 403, 'Forbidden');
  }

  if (pathname === '/' || pathname === '/index.html') {
    return serveStatic(res, path.join(ROOT, 'index.html'), ROOT);
  }
  if (pathname.startsWith('/assets/')) {
    return serveStatic(res, path.join(ROOT, pathname), path.join(ROOT, 'assets'));
  }
  if (pathname === '/portal' || pathname === '/portal/' || pathname === '/admin' || pathname === '/login') {
    return serveStatic(res, path.join(ROOT, 'public', 'portal.html'), path.join(ROOT, 'public'));
  }
  if (pathname === '/portal.css' || pathname === '/portal.js' || pathname === '/sw.js' || pathname === '/manifest.webmanifest' || pathname === '/icon.svg') {
    return serveStatic(res, path.join(ROOT, 'public', pathname.slice(1)), path.join(ROOT, 'public'));
  }

  return sendError(res, 404, 'Not found');
};
