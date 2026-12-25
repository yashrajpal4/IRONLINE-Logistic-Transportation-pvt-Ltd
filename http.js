'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.mp4': 'video/mp4',
  '.pdf': 'application/pdf',
  '.txt': 'text/plain; charset=utf-8',
  '.csv': 'text/csv; charset=utf-8'
};

const ALLOWED_UPLOAD_EXT = new Set(['.pdf', '.png', '.jpg', '.jpeg', '.webp', '.txt', '.csv']);
const EXT_BY_MIME = {
  'application/pdf': '.pdf',
  'image/png': '.png',
  'image/jpeg': '.jpg',
  'image/webp': '.webp',
  'text/plain': '.txt',
  'text/csv': '.csv'
};

function securityHeaders(extra) {
  return Object.assign({
    'X-Content-Type-Options': 'nosniff',
    'X-Frame-Options': 'SAMEORIGIN',
    'Referrer-Policy': 'strict-origin-when-cross-origin',
    'Permissions-Policy': 'camera=(self), geolocation=(self), microphone=()'
  }, extra || {});
}

function sendJson(res, status, data, extraHeaders) {
  const body = JSON.stringify(data);
  res.writeHead(status, securityHeaders(Object.assign({
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store'
  }, extraHeaders)));
  res.end(body);
}

function sendHtml(res, status, html, extraHeaders) {
  res.writeHead(status, securityHeaders(Object.assign({
    'Content-Type': 'text/html; charset=utf-8'
  }, extraHeaders)));
  res.end(html);
}

function sendError(res, status, message, details) {
  const payload = { error: message };
  if (details !== undefined) payload.details = details;
  sendJson(res, status, payload);
}

function readRawBody(req, maxBytes) {
  const limit = maxBytes || 8 * 1024 * 1024;
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on('data', (chunk) => {
      total += chunk.length;
      if (total > limit) {
        req.destroy();
        const err = new Error('Payload too large');
        err.status = 413;
        reject(err);
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

async function readJson(req, maxBytes) {
  const raw = await readRawBody(req, maxBytes);
  if (!raw.length) return { data: {}, raw: '' };
  const text = raw.toString('utf8');
  try {
    return { data: JSON.parse(text), raw: text };
  } catch (_) {
    const err = new Error('Invalid JSON body');
    err.status = 400;
    throw err;
  }
}

function serveStatic(res, filePath, rootDir) {
  const resolvedRoot = path.resolve(rootDir);
  const resolvedFile = path.resolve(filePath);
  if (!resolvedFile.startsWith(resolvedRoot + path.sep) && resolvedFile !== resolvedRoot) {
    sendError(res, 403, 'Forbidden');
    return;
  }
  fs.stat(resolvedFile, (err, stats) => {
    if (err || !stats.isFile()) {
      sendError(res, 404, 'Not found');
      return;
    }
    const ext = path.extname(resolvedFile).toLowerCase();
    const contentType = MIME_TYPES[ext] || 'application/octet-stream';
    res.writeHead(200, securityHeaders({
      'Content-Type': contentType,
      'Content-Length': stats.size,
      'Cache-Control': (ext === '.html' || ext === '.js' || ext === '.css' || ext === '.webmanifest') ? 'no-cache' : 'public, max-age=3600'
    }));
    fs.createReadStream(resolvedFile).pipe(res);
  });
}

function sanitizeFileName(name) {
  return String(name || 'file').replace(/[^a-zA-Z0-9._-]+/g, '_').replace(/^\.+/, '').slice(0, 120) || 'file';
}

function saveDataUrlUpload(dataUrl, originalName, uploadDir, maxBytes) {
  fs.mkdirSync(uploadDir, { recursive: true });
  const match = /^data:([a-zA-Z0-9/+.-]+);base64,([A-Za-z0-9+/=\s]+)$/.exec(String(dataUrl || ''));
  if (!match) {
    const err = new Error('Invalid upload payload (expected base64 data URL)');
    err.status = 400;
    throw err;
  }
  const mimeType = match[1].toLowerCase();
  const base64 = match[2].replace(/\s+/g, '');
  const buf = Buffer.from(base64, 'base64');
  if (!buf.length) {
    const err = new Error('Empty upload file');
    err.status = 400;
    throw err;
  }
  if (buf.length > maxBytes) {
    const err = new Error('File exceeds maximum allowed size');
    err.status = 413;
    throw err;
  }
  let ext = path.extname(String(originalName || '')).toLowerCase();
  if (!ALLOWED_UPLOAD_EXT.has(ext)) {
    ext = EXT_BY_MIME[mimeType] || '';
  }
  if (!ALLOWED_UPLOAD_EXT.has(ext)) {
    const err = new Error('Unsupported file type. Allowed: PDF, PNG, JPG, WEBP, TXT, CSV.');
    err.status = 400;
    throw err;
  }
  const safeOriginal = sanitizeFileName(originalName || ('upload' + ext));
  const storedName = crypto.randomUUID() + ext;
  const fullPath = path.join(uploadDir, storedName);
  fs.writeFileSync(fullPath, buf);
  return {
    storedName,
    originalName: safeOriginal,
    mimeType: MIME_TYPES[ext] ? MIME_TYPES[ext].split(';')[0] : mimeType,
    sizeBytes: buf.length
  };
}

function escapeCsvCell(value) {
  let str = value === null || value === undefined ? '' : String(value);
  if (/^[=+\-@\t\r]/.test(str)) str = "'" + str;
  if (/[",\r\n]/.test(str)) return '"' + str.replace(/"/g, '""') + '"';
  return str;
}

function toCsv(rows, columns) {
  const header = columns.map((c) => escapeCsvCell(c.label)).join(',');
  const lines = rows.map((row) => columns.map((c) => escapeCsvCell(row[c.key])).join(','));
  return [header].concat(lines).join('\r\n');
}

function escapeHtml(str) {
  return String(str === null || str === undefined ? '' : str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

module.exports = {
  MIME_TYPES,
  securityHeaders,
  sendJson,
  sendHtml,
  sendError,
  readRawBody,
  readJson,
  serveStatic,
  saveDataUrlUpload,
  toCsv,
  escapeHtml
};
