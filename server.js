'use strict';

const path = require('node:path');
const http = require('node:http');
const { loadEnv, getConfig } = require('./lib/env');
loadEnv();

const { initDb, getDb } = require('./lib/db');
const { handleApi } = require('./routes/api');
const { renderPublicTrackHtml } = require('./lib/billing');
const { serveStatic, sendError, sendHtml } = require('./lib/http');

initDb();
const cfg = getConfig();
const ROOT = process.cwd();

const server = http.createServer((req, res) => {
  const url = new URL(req.url || '/', 'http://' + (req.headers.host || '127.0.0.1'));
  const pathname = decodeURIComponent(url.pathname);

  if (pathname.startsWith('/api/')) {
    handleApi(req, res, url);
    return;
  }

  // Shareable read-only expiring tracking page (no login required!)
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

  // Block sensitive folders/files explicitly
  if (
    pathname.startsWith('/.env') ||
    pathname.startsWith('/data/') ||
    pathname.startsWith('/uploads/') ||
    pathname.startsWith('/lib/') ||
    pathname.startsWith('/routes/')
  ) {
    sendError(res, 403, 'Forbidden');
    return;
  }

  if (pathname === '/' || pathname === '/index.html') {
    serveStatic(res, path.join(ROOT, 'index.html'), ROOT);
    return;
  }
  if (pathname === '/portal' || pathname === '/portal/' || pathname === '/portal.html' || pathname === '/admin' || pathname === '/login') {
    serveStatic(res, path.join(ROOT, 'public', 'portal.html'), path.join(ROOT, 'public'));
    return;
  }
  if (pathname.startsWith('/public/')) {
    serveStatic(res, path.join(ROOT, pathname), path.join(ROOT, 'public'));
    return;
  }
  if (pathname.startsWith('/assets/')) {
    serveStatic(res, path.join(ROOT, pathname), path.join(ROOT, 'assets'));
    return;
  }

  // Convenience direct asset lookup for portal & PWA files
  if (
    pathname === '/portal.css' ||
    pathname === '/portal.js' ||
    pathname === '/manifest.webmanifest' ||
    pathname === '/sw.js' ||
    pathname === '/icon.svg'
  ) {
    serveStatic(res, path.join(ROOT, 'public', pathname.slice(1)), path.join(ROOT, 'public'));
    return;
  }

  sendError(res, 404, 'Not found');
});

server.listen(cfg.port, cfg.host, () => {
  console.log('IRONLINE LMS running at http://' + cfg.host + ':' + cfg.port);
  console.log('  Public Site : http://' + cfg.host + ':' + cfg.port + '/');
  console.log('  LMS Portal  : http://' + cfg.host + ':' + cfg.port + '/portal');
  console.log('  Health API  : http://' + cfg.host + ':' + cfg.port + '/api/health');
  console.log('  SQLite DB   : ' + cfg.dbPath);
  console.log('  Payments    : ' + cfg.payments.provider);
});

function shutdown(signal) {
  console.log('Received ' + signal + ', closing server gracefully...');
  server.close(() => {
    try { getDb().close(); } catch (_) {}
    process.exit(0);
  });
  setTimeout(() => process.exit(1), 5000).unref();
}
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));
