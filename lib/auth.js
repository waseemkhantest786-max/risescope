'use strict';
/**
 * lib/auth.js — Buyer (licence) + admin auth plumbing.
 * - Buyer: POST /api/auth/activate {key, device_id, device_label} → HttpOnly
 *   cookie `rs_session`; GET /api/auth/me; POST /api/auth/logout.
 * - Admin: POST /api/admin/setup (only while zero admins exist),
 *   POST /api/admin/login → cookie `rs_admin`, logout, change-password.
 * Passwords: node:crypto scrypt. Tokens: random bytes, only sha256 hashes stored.
 * No secrets in code. The admin account is seeded from env vars on boot
 * (RISESCOPE_ADMIN_EMAIL + RISESCOPE_ADMIN_PASSWORD, set in the Render
 * dashboard) — see seedAdminFromEnv. The setup form stays as a fallback.
 */
const crypto = require('node:crypto');
const { db } = require('./db');

const BUYER_COOKIE = 'rs_session';
const ADMIN_COOKIE = 'rs_admin';
const COOKIE_MAX_AGE = 30 * 24 * 3600; // 30 days, seconds

function parseCookies(req) {
  const out = {};
  const header = req.headers && req.headers.cookie;
  if (!header) return out;
  for (const part of header.split(';')) {
    const i = part.indexOf('=');
    if (i > 0) out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
  }
  return out;
}

function setCookie(res, name, value, maxAgeSec) {
  const parts = [
    `${name}=${encodeURIComponent(value)}`,
    'HttpOnly',
    'Path=/',
    'SameSite=Lax',
  ];
  if (maxAgeSec) parts.push(`Max-Age=${maxAgeSec}`);
  else parts.push('Max-Age=0');
  res.setHeader('Set-Cookie', parts.join('; '));
}

function clearCookie(res, name) {
  setCookie(res, name, '', 0);
}

function hashToken(token) {
  return crypto.createHash('sha256').update(token).digest('hex');
}

function hashPassword(password) {
  const salt = crypto.randomBytes(16).toString('hex');
  const hash = crypto.scryptSync(String(password), salt, 64).toString('hex');
  return `scrypt:${salt}:${hash}`;
}

function verifyPassword(password, stored) {
  try {
    const [algo, salt, hash] = String(stored).split(':');
    if (algo !== 'scrypt' || !salt || !hash) return false;
    const check = crypto.scryptSync(String(password), salt, 64).toString('hex');
    return crypto.timingSafeEqual(Buffer.from(check, 'hex'), Buffer.from(hash, 'hex'));
  } catch {
    return false;
  }
}

function licenceSummary(row) {
  return {
    key: row.key,
    plan: row.plan_id,
    plan_id: row.plan_id,
    buyer_name: row.buyer_name || null,
    status: row.status,
    units_monthly: row.units_monthly,
    units_used: row.units_used,
    units_left: Math.max(0, row.units_monthly - row.units_used),
    expires_at: row.expires_at,
    device_limit: row.device_limit,
  };
}

function licenceExpired(row) {
  return row.expires_at && new Date(row.expires_at).getTime() < Date.now();
}

/** Activation, in contract order: exists → active → not expired → device limit. */
function activateLicence(key, deviceId, deviceLabel) {
  const row = db.prepare('SELECT * FROM licences WHERE key = ?').get(String(key || '').trim());
  if (!row) {
    const e = new Error('Licence key not found');
    e.code = 'LICENCE_NOT_FOUND'; e.status = 404; throw e;
  }
  if (row.status === 'suspended') {
    const e = new Error('This licence is suspended. Contact support.');
    e.code = 'LICENCE_SUSPENDED'; e.status = 403; throw e;
  }
  if (row.status === 'revoked') {
    const e = new Error('This licence has been revoked. Contact support.');
    e.code = 'LICENCE_REVOKED'; e.status = 403; throw e;
  }
  if (licenceExpired(row)) {
    const e = new Error('This licence has expired.');
    e.code = 'LICENCE_EXPIRED'; e.status = 403; throw e;
  }
  const did = String(deviceId || '').trim();
  if (!did) {
    const e = new Error('device_id is required');
    e.code = 'DEVICE_ID_REQUIRED'; e.status = 400; throw e;
  }
  const known = db.prepare(
    'SELECT id FROM sessions WHERE licence_key = ? AND device_id = ?'
  ).get(row.key, did);
  if (!known) {
    const count = db.prepare(
      'SELECT COUNT(*) AS c FROM sessions WHERE licence_key = ?'
    ).get(row.key).c;
    if (count >= row.device_limit) {
      const e = new Error(`Device limit reached (${row.device_limit} devices). Remove a device or upgrade your licence.`);
      e.code = 'DEVICE_LIMIT_REACHED'; e.status = 403; throw e;
    }
  }
  const token = crypto.randomBytes(32).toString('hex');
  const now = new Date().toISOString();
  // One session row per (licence, device): re-activation updates the same row,
  // so the device count never grows from re-logins on a known device.
  const sessionId = `${row.key}:${did}`;
  db.prepare(
    `INSERT INTO sessions (id, licence_key, device_id, device_label, token_hash, created_at, last_seen_at)
     VALUES (?,?,?,?,?,?,?)
     ON CONFLICT(id) DO UPDATE SET token_hash=excluded.token_hash, device_label=excluded.device_label, last_seen_at=excluded.last_seen_at`
  ).run(sessionId, row.key, did, deviceLabel || null, hashToken(token), now, now);
  return { token, licence: licenceSummary(row) };
}

function findBuyerByToken(token) {
  if (!token) return null;
  const sess = db.prepare('SELECT * FROM sessions WHERE token_hash = ?').get(hashToken(token));
  if (!sess) return null;
  const row = db.prepare('SELECT * FROM licences WHERE key = ?').get(sess.licence_key);
  if (!row) return null;
  db.prepare('UPDATE sessions SET last_seen_at = ? WHERE id = ?')
    .run(new Date().toISOString(), sess.id);
  return { licence: row, session: sess };
}

/** Buyer middleware: rejects suspended/revoked/expired with 403 + plain message. */
function buyerAuth(req, res, next) {
  const found = findBuyerByToken(parseCookies(req)[BUYER_COOKIE]);
  if (!found) return res.status(401).json({ error: 'NOT_AUTHENTICATED', message: 'Activate your licence first.' });
  const { licence } = found;
  if (licence.status !== 'active') {
    return res.status(403).json({
      error: licence.status === 'suspended' ? 'LICENCE_SUSPENDED' : 'LICENCE_REVOKED',
      message: `This licence is ${licence.status}. Contact support.`,
    });
  }
  if (licenceExpired(licence)) {
    return res.status(403).json({ error: 'LICENCE_EXPIRED', message: 'This licence has expired.' });
  }
  req.licence = licenceSummary(licence);
  req.licenceRow = licence;
  req.session = found.session;
  return next();
}

// ---- Admin ----
function getSetting(key) {
  const row = db.prepare('SELECT value FROM settings WHERE key = ?').get(key);
  return row ? row.value : null;
}
function setSetting(key, value) {
  db.prepare('INSERT INTO settings (key, value) VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value')
    .run(key, value);
}

function adminCount() {
  return db.prepare('SELECT COUNT(*) AS c FROM admin_users').get().c;
}

function setupAdmin(username, password) {
  if (adminCount() > 0) {
    const e = new Error('Admin already set up');
    e.code = 'ADMIN_ALREADY_EXISTS'; e.status = 403; throw e;
  }
  if (!username || !password || String(password).length < 8) {
    const e = new Error('Username and a password of at least 8 characters are required');
    e.code = 'INVALID_ADMIN_CREDENTIALS'; e.status = 400; throw e;
  }
  db.prepare('INSERT INTO admin_users (username, password_hash, created_at) VALUES (?,?,?)')
    .run(String(username).trim(), hashPassword(password), new Date().toISOString());
  return { ok: true, username: String(username).trim() };
}

// Admin seed from env (owner order, 2 Dec 2026): the free-tier Render
// filesystem is wiped on every restart, so an admin created through the
// setup form vanishes and the setup form comes back. Same self-heal
// pattern as the owner licence in lib/db.js: RISESCOPE_ADMIN_EMAIL +
// RISESCOPE_ADMIN_PASSWORD (set ONCE in the Render dashboard — NEVER in
// the repo, which is public) re-create the admin on every boot if it is
// missing. Create-if-missing only: a password changed in the panel is
// NOT overwritten while the row exists. The password value is NEVER logged.
function seedAdminFromEnv() {
  const username = (process.env.RISESCOPE_ADMIN_EMAIL || '').trim();
  const password = process.env.RISESCOPE_ADMIN_PASSWORD || '';
  if (!username || !password) return false;
  if (String(password).length < 8) {
    console.log('[auth] RISESCOPE_ADMIN_PASSWORD is shorter than 8 characters — ignored');
    return false;
  }
  const existing = db.prepare('SELECT id FROM admin_users WHERE username = ?').get(username);
  if (existing) return false;
  db.prepare('INSERT INTO admin_users (username, password_hash, created_at) VALUES (?,?,?)')
    .run(username, hashPassword(password), new Date().toISOString());
  console.log('[auth] seeded admin from RISESCOPE_ADMIN_EMAIL');
  return true;
}

function loginAdmin(username, password) {
  const row = db.prepare('SELECT * FROM admin_users WHERE username = ?').get(String(username || '').trim());
  if (!row || !verifyPassword(password, row.password_hash)) {
    const e = new Error('Invalid username or password');
    e.code = 'INVALID_LOGIN'; e.status = 401; throw e;
  }
  const token = crypto.randomBytes(32).toString('hex');
  setSetting('admin_session_hash', hashToken(token));
  setSetting('admin_session_user', row.username);
  return { token, username: row.username };
}

function verifyAdminToken(token) {
  if (!token) return null;
  const stored = getSetting('admin_session_hash');
  if (!stored) return null;
  try {
    if (!crypto.timingSafeEqual(Buffer.from(hashToken(token), 'hex'), Buffer.from(stored, 'hex'))) return null;
  } catch { return null; }
  return getSetting('admin_session_user') || 'admin';
}

function adminAuth(req, res, next) {
  const username = verifyAdminToken(parseCookies(req)[ADMIN_COOKIE]);
  if (!username) return res.status(401).json({ error: 'NOT_AUTHENTICATED', message: 'Admin login required.' });
  req.adminUser = username;
  return next();
}

function logoutAdmin() {
  db.prepare('DELETE FROM settings WHERE key IN (?,?)').run('admin_session_hash', 'admin_session_user');
}

function changeAdminPassword(username, oldPassword, newPassword) {
  const row = db.prepare('SELECT * FROM admin_users WHERE username = ?').get(String(username || '').trim());
  if (!row || !verifyPassword(oldPassword, row.password_hash)) {
    const e = new Error('Current password is incorrect');
    e.code = 'INVALID_LOGIN'; e.status = 401; throw e;
  }
  if (!newPassword || String(newPassword).length < 8) {
    const e = new Error('New password must be at least 8 characters');
    e.code = 'INVALID_ADMIN_CREDENTIALS'; e.status = 400; throw e;
  }
  db.prepare('UPDATE admin_users SET password_hash = ? WHERE id = ?')
    .run(hashPassword(newPassword), row.id);
  logoutAdmin(); // force re-login everywhere
  return { ok: true };
}

module.exports = {
  BUYER_COOKIE, ADMIN_COOKIE, COOKIE_MAX_AGE,
  parseCookies, setCookie, clearCookie,
  hashPassword, verifyPassword, hashToken,
  licenceSummary, licenceExpired,
  activateLicence, findBuyerByToken, buyerAuth,
  adminCount, setupAdmin, seedAdminFromEnv, loginAdmin, verifyAdminToken, adminAuth,
  logoutAdmin, changeAdminPassword,
};
