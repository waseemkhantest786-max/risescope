'use strict';
/**
 * lib/ratelimit.js — Tiny in-memory per-IP rate limiter (no dependencies).
 * Guards the auth endpoints against brute force: activation, admin login,
 * admin setup. Returns 429 with a plain message when the limit is hit.
 * Entries expire with their window; the map is swept when it grows large.
 */
function rateLimit({ windowMs, max }) {
  const hits = new Map(); // ip -> { count, resetAt }
  return (req, res, next) => {
    const ip = (req.headers && req.headers['x-forwarded-for']
      ? String(req.headers['x-forwarded-for']).split(',')[0].trim()
      : (req.socket && req.socket.remoteAddress) || 'unknown');
    const now = Date.now();
    let rec = hits.get(ip);
    if (!rec || now > rec.resetAt) {
      rec = { count: 0, resetAt: now + windowMs };
      hits.set(ip, rec);
    }
    if (hits.size > 5000) {
      for (const [k, v] of hits) if (now > v.resetAt) hits.delete(k);
    }
    rec.count += 1;
    if (rec.count > max) {
      return res.status(429).json({
        error: 'TOO_MANY_REQUESTS',
        message: 'Too many attempts. Please wait a few minutes and try again.',
      });
    }
    return next();
  };
}

module.exports = { rateLimit };
