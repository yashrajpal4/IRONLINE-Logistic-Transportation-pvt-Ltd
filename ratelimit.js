'use strict';

/**
 * Simple in-memory sliding-window rate limiter per IP + bucket.
 */
const buckets = new Map();

function getClientIp(req) {
  const fwd = req.headers['x-forwarded-for'];
  if (fwd) return String(fwd).split(',')[0].trim();
  return (req.socket && req.socket.remoteAddress) || 'unknown';
}

function checkRateLimit(req, bucketName, maxHits, windowMs) {
  const now = Date.now();
  const key = bucketName + ':' + getClientIp(req);
  const cutoff = now - windowMs;
  let arr = buckets.get(key);
  if (!arr) {
    arr = [];
    buckets.set(key, arr);
  }
  while (arr.length && arr[0] <= cutoff) arr.shift();
  if (arr.length >= maxHits) {
    const retryAfterSec = Math.max(1, Math.ceil((arr[0] + windowMs - now) / 1000));
    return { allowed: false, retryAfterSec };
  }
  arr.push(now);
  // Opportunistic cleanup to keep memory bounded
  if (buckets.size > 2000) {
    for (const [k, v] of buckets.entries()) {
      if (!v.length || v[v.length - 1] <= cutoff) buckets.delete(k);
    }
  }
  return { allowed: true, retryAfterSec: 0 };
}

module.exports = { checkRateLimit, getClientIp };
