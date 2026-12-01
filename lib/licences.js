'use strict';
/**
 * lib/licences.js — Licence key generation + licence helpers.
 * Keys: XXXX-XXXX-XXXX-XXXX, chars A–Z and 2–9 only (no confusing 0/O/1/I).
 * No secrets in code. DB access via lib/db.js (node:sqlite DatabaseSync).
 */
const crypto = require('node:crypto');
const { db } = require('./db');

// A–Z minus I and O, plus 2–9 (no 0/1).
const KEY_CHARS = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';

function generateKey() {
  for (;;) {
    const groups = [];
    for (let g = 0; g < 4; g++) {
      let part = '';
      for (let i = 0; i < 4; i++) {
        part += KEY_CHARS[crypto.randomInt(KEY_CHARS.length)];
      }
      groups.push(part);
    }
    const key = groups.join('-');
    const exists = db.prepare('SELECT key FROM licences WHERE key = ?').get(key);
    if (!exists) return key;
    // Collision (astronomically unlikely): regenerate.
  }
}

/**
 * expiryFor('30d'|'90d'|'160d'|'lifetime') → ISO string, or null for lifetime.
 * Day counts are exact (owner's figures, 27 Nov 2026). Unknown/empty value
 * defaults to '30d'.
 */
function expiryFor(expiresIn) {
  const v = String(expiresIn || '30d');
  if (v === 'lifetime') return null;
  const days = { '30d': 30, '90d': 90, '160d': 160 }[v];
  const now = new Date();
  now.setTime(now.getTime() + (days || 30) * 24 * 3600 * 1000);
  return now.toISOString();
}

function getPlanOrThrow(planId) {
  const plan = db.prepare('SELECT * FROM plans WHERE id = ?').get(String(planId || ''));
  if (!plan) {
    const e = new Error(`Plan not found: ${planId}`);
    e.code = 'PLAN_NOT_FOUND'; e.status = 400; throw e;
  }
  return plan;
}

function createLicence({ buyer_name, buyer_contact, plan_id, device_limit, expires_in, note }) {
  const plan = getPlanOrThrow(plan_id);
  const name = String(buyer_name || '').trim();
  if (!name) {
    const e = new Error('buyer_name is required');
    e.code = 'BUYER_NAME_REQUIRED'; e.status = 400; throw e;
  }
  const limit = device_limit === undefined || device_limit === null || device_limit === ''
    ? 2 : Number(device_limit);
  if (!Number.isInteger(limit) || limit < 1 || limit > 20) {
    const e = new Error('device_limit must be an integer between 1 and 20');
    e.code = 'INVALID_DEVICE_LIMIT'; e.status = 400; throw e;
  }
  const key = generateKey();
  const now = new Date();
  const resetAt = new Date(now.getTime() + 30 * 24 * 3600 * 1000).toISOString();
  db.prepare(
    `INSERT INTO licences (key, buyer_name, buyer_contact, plan_id, status,
       units_monthly, units_used, units_reset_at, device_limit, expires_at, created_at, note)
     VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`
  ).run(
    key, name,
    buyer_contact === undefined || buyer_contact === null ? null : String(buyer_contact).trim() || null,
    plan.id, 'active', plan.units_monthly, 0, resetAt, limit,
    expiryFor(expires_in || '30d'), now.toISOString(),
    note === undefined || note === null ? null : String(note)
  );
  return getLicence(key);
}

const LICENCE_WITH_PLAN = `
  SELECT l.*, p.name AS plan_name,
         (SELECT COUNT(*) FROM sessions s WHERE s.licence_key = l.key) AS device_count
  FROM licences l LEFT JOIN plans p ON p.id = l.plan_id`;

function rowToPublic(row) {
  if (!row) return null;
  return {
    ...row,
    units_left: Math.max(0, row.units_monthly - row.units_used),
  };
}

function listLicences() {
  return db.prepare(`${LICENCE_WITH_PLAN} ORDER BY l.created_at DESC, l.key ASC`)
    .all().map(rowToPublic);
}

function getLicence(key) {
  const row = db.prepare(`${LICENCE_WITH_PLAN} WHERE l.key = ?`)
    .get(String(key || '').trim());
  return rowToPublic(row);
}

const UPDATABLE = ['status', 'expires_at', 'units_monthly', 'device_limit', 'note'];
const STATUSES = ['active', 'suspended', 'revoked'];

function updateLicence(key, fields) {
  const existing = db.prepare('SELECT key FROM licences WHERE key = ?')
    .get(String(key || '').trim());
  if (!existing) {
    const e = new Error('Licence not found');
    e.code = 'LICENCE_NOT_FOUND'; e.status = 404; throw e;
  }
  const sets = [];
  const values = [];
  for (const field of UPDATABLE) {
    if (fields === null || fields === undefined || !(field in fields)) continue;
    const value = fields[field];
    if (field === 'status') {
      if (!STATUSES.includes(value)) {
        const e = new Error('status must be active, suspended or revoked');
        e.code = 'INVALID_STATUS'; e.status = 400; throw e;
      }
      sets.push('status = ?'); values.push(value);
    } else if (field === 'expires_at') {
      if (value !== null && value !== '' && Number.isNaN(Date.parse(value))) {
        const e = new Error('expires_at must be a valid date or null');
        e.code = 'INVALID_EXPIRES_AT'; e.status = 400; throw e;
      }
      sets.push('expires_at = ?');
      values.push(value === '' ? null : (value === null ? null : new Date(value).toISOString()));
    } else if (field === 'units_monthly') {
      const n = Number(value);
      if (!Number.isInteger(n) || n < 0) {
        const e = new Error('units_monthly must be a non-negative integer');
        e.code = 'INVALID_UNITS'; e.status = 400; throw e;
      }
      sets.push('units_monthly = ?'); values.push(n);
    } else if (field === 'device_limit') {
      const n = Number(value);
      if (!Number.isInteger(n) || n < 1 || n > 20) {
        const e = new Error('device_limit must be an integer between 1 and 20');
        e.code = 'INVALID_DEVICE_LIMIT'; e.status = 400; throw e;
      }
      sets.push('device_limit = ?'); values.push(n);
    } else if (field === 'note') {
      sets.push('note = ?'); values.push(value === null ? null : String(value));
    }
  }
  if (sets.length === 0) {
    const e = new Error('No updatable fields supplied');
    e.code = 'NO_FIELDS'; e.status = 400; throw e;
  }
  values.push(existing.key);
  db.prepare(`UPDATE licences SET ${sets.join(', ')} WHERE key = ?`).run(...values);
  // Status changes take effect immediately: activation (lib/auth.js) checks
  // the live row on every request, so no cache invalidation is needed.
  return getLicence(existing.key);
}

/**
 * deleteLicence(key) — permanently removes a buyer account: the licence row
 * plus its sessions, jobs, results and usage rows, so no orphaned rows
 * remain. A deleted licence can never activate again. Sessions reference
 * licences(key) with foreign keys ON, so children are deleted first.
 * (Owner addition, 27 Nov 2026 — "user account delete option".)
 */
function deleteLicence(key) {
  const k = String(key || '').trim();
  const existing = db.prepare('SELECT key, buyer_name FROM licences WHERE key = ?').get(k);
  if (!existing) {
    const e = new Error('Licence not found');
    e.code = 'LICENCE_NOT_FOUND'; e.status = 404; throw e;
  }
  db.exec('BEGIN');
  try {
    db.prepare('DELETE FROM sessions WHERE licence_key = ?').run(k);
    const jobIds = db.prepare('SELECT id FROM jobs WHERE licence_key = ?').all(k);
    for (const row of jobIds) {
      db.prepare('DELETE FROM results WHERE job_id = ?').run(row.id);
    }
    db.prepare('DELETE FROM jobs WHERE licence_key = ?').run(k);
    db.prepare('DELETE FROM usage_log WHERE licence_key = ?').run(k);
    db.prepare('DELETE FROM licences WHERE key = ?').run(k);
    db.exec('COMMIT');
  } catch (err) {
    try { db.exec('ROLLBACK'); } catch (e) { /* already rolled back */ }
    throw err;
  }
  return { ok: true, key: k, buyer_name: existing.buyer_name };
}

module.exports = {
  generateKey, expiryFor, createLicence,
  listLicences, getLicence, updateLicence, deleteLicence,
};
