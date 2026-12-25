'use strict';

const crypto = require('node:crypto');
const { getConfig } = require('./env');
const { sendError } = require('./http');

const EPHEMERAL_FALLBACK = crypto.randomBytes(32).toString('hex');

function getSecret() {
  const cfg = getConfig();
  return cfg.authSecret && cfg.authSecret.length >= 16 ? cfg.authSecret : EPHEMERAL_FALLBACK;
}

function hashPassword(plain) {
  const salt = crypto.randomBytes(16).toString('hex');
  const hash = crypto.scryptSync(String(plain), salt, 64).toString('hex');
  return 'scrypt:' + salt + ':' + hash;
}

function verifyPassword(plain, stored) {
  const parts = String(stored || '').split(':');
  if (parts.length !== 3 || parts[0] !== 'scrypt') return false;
  const salt = parts[1];
  const expected = Buffer.from(parts[2], 'hex');
  const actual = crypto.scryptSync(String(plain), salt, 64);
  if (expected.length !== actual.length) return false;
  return crypto.timingSafeEqual(expected, actual);
}

function base64Url(input) {
  return Buffer.from(input).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function signToken(payload) {
  const cfg = getConfig();
  const header = base64Url(JSON.stringify({ alg: 'HS256', typ: 'JWT' }));
  const exp = Math.floor(Date.now() / 1000) + Math.max(1, cfg.tokenTtlHours) * 3600;
  const body = base64Url(JSON.stringify(Object.assign({}, payload, { exp })));
  const sig = crypto
    .createHmac('sha256', getSecret())
    .update(header + '.' + body)
    .digest('base64')
    .replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  return header + '.' + body + '.' + sig;
}

function verifyToken(token) {
  try {
    const parts = String(token || '').split('.');
    if (parts.length !== 3) return null;
    const [header, body, sig] = parts;
    const expected = crypto
      .createHmac('sha256', getSecret())
      .update(header + '.' + body)
      .digest('base64')
      .replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
    const a = Buffer.from(sig);
    const b = Buffer.from(expected);
    if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
    const normalized = body.replace(/-/g, '+').replace(/_/g, '/');
    const pad = normalized + '='.repeat((4 - (normalized.length % 4)) % 4);
    const decoded = JSON.parse(Buffer.from(pad, 'base64').toString('utf8'));
    if (!decoded.exp || decoded.exp < Math.floor(Date.now() / 1000)) return null;
    return decoded;
  } catch (_) {
    return null;
  }
}

function parseCookies(cookieHeader) {
  const out = {};
  if (!cookieHeader) return out;
  for (const part of String(cookieHeader).split(';')) {
    const idx = part.indexOf('=');
    if (idx <= 0) continue;
    const k = part.slice(0, idx).trim();
    const v = part.slice(idx + 1).trim();
    out[k] = decodeURIComponent(v);
  }
  return out;
}

function extractToken(req) {
  const auth = req.headers.authorization || '';
  if (auth.startsWith('Bearer ')) return auth.slice(7).trim();
  const cookies = parseCookies(req.headers.cookie);
  return cookies.ironline_token || '';
}

function buildAuthCookie(token, maxAgeSec) {
  const cfg = getConfig();
  const parts = [
    'ironline_token=' + encodeURIComponent(token),
    'Path=/',
    'HttpOnly',
    'SameSite=Lax',
    'Max-Age=' + String(maxAgeSec)
  ];
  if (cfg.nodeEnv === 'production' && cfg.appUrl.startsWith('https://')) {
    parts.push('Secure');
  }
  return parts.join('; ');
}

function getAuthUser(req, db) {
  const token = extractToken(req);
  if (!token) return null;
  const payload = verifyToken(token);
  if (!payload || !payload.sub) return null;
  const user = db.prepare(
    'SELECT id, name, email, role, phone, customer_id, driver_id, active FROM users WHERE id = ?'
  ).get(payload.sub);
  if (!user || !user.active) return null;
  return user;
}

function requireAuth(req, res, db) {
  const user = getAuthUser(req, db);
  if (!user) {
    sendError(res, 401, 'Authentication required');
    return null;
  }
  return user;
}

function requireRoles(req, res, db, roles) {
  const user = requireAuth(req, res, db);
  if (!user) return null;
  if (!roles.includes(user.role)) {
    sendError(res, 403, 'Insufficient permissions for role: ' + user.role);
    return null;
  }
  return user;
}

function hashOtp(otp) {
  return crypto.createHmac('sha256', getSecret()).update(String(otp)).digest('hex');
}

function verifyOtpHash(otp, storedHash) {
  const a = Buffer.from(hashOtp(otp), 'hex');
  const b = Buffer.from(String(storedHash || ''), 'hex');
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

module.exports = {
  hashPassword,
  verifyPassword,
  signToken,
  verifyToken,
  buildAuthCookie,
  getAuthUser,
  requireAuth,
  requireRoles,
  hashOtp,
  verifyOtpHash
};
