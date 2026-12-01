'use strict';
/**
 * routes/admin.js — Admin business routes (stats + plans).
 *
 * NOTE ON MOUNTING: server.js mounts this router at `/api`
 * (app.use('/api', require('./routes/admin'))), so the full paths are
 * declared here: GET /admin/stats, GET/POST /admin/plans, giving the
 * contract endpoints /api/admin/stats and /api/admin/plans.
 * Auth routes (setup/login/logout/change-password) live in server.js +
 * lib/auth.js and are NOT duplicated here. Every route below requires
 * adminAuth.
 */
const express = require('express');
const { db } = require('../lib/db');
const { adminAuth } = require('../lib/auth');

const router = express.Router();
router.use(adminAuth);

// GET /api/admin/stats
// revenue_pkr = sum of plan prices of non-revoked licences (an estimate —
// it counts each licence once at its plan's current price, not actual
// payments received; the UI labels it as such).
router.get('/admin/stats', (req, res) => {
  try {
    const licencesTotal = db.prepare('SELECT COUNT(*) AS c FROM licences').get().c;
    const licencesActive = db.prepare(
      "SELECT COUNT(*) AS c FROM licences WHERE status = 'active'"
    ).get().c;
    const monthStart = new Date();
    monthStart.setUTCDate(1);
    monthStart.setUTCHours(0, 0, 0, 0);
    const unitsRow = db.prepare(
      'SELECT COALESCE(SUM(units), 0) AS total FROM usage_log WHERE created_at >= ?'
    ).get(monthStart.toISOString());
    const jobsTotal = db.prepare('SELECT COUNT(*) AS c FROM jobs').get().c;
    const revenueRow = db.prepare(
      `SELECT COALESCE(SUM(p.price_pkr), 0) AS total
       FROM licences l JOIN plans p ON p.id = l.plan_id
       WHERE l.status != 'revoked'`
    ).get();
    return res.json({
      licences_total: licencesTotal,
      licences_active: licencesActive,
      units_used_this_month: unitsRow.total,
      jobs_total: jobsTotal,
      revenue_pkr: revenueRow.total,
    });
  } catch (err) {
    return res.status(500).json({ error: 'INTERNAL_ERROR', message: err.message });
  }
});

// GET /api/admin/plans — all plans (including inactive ones, for the admin).
router.get('/admin/plans', (req, res) => {
  try {
    const plans = db.prepare(
      'SELECT * FROM plans ORDER BY price_pkr ASC, id ASC'
    ).all();
    return res.json({ plans });
  } catch (err) {
    return res.status(500).json({ error: 'INTERNAL_ERROR', message: err.message });
  }
});

// POST /api/admin/plans — create a new plan, or update an existing one
// when the given id already exists.
router.post('/admin/plans', (req, res) => {
  try {
    const b = req.body || {};
    const name = String(b.name || '').trim();
    if (!name) {
      return res.status(400).json({ error: 'NAME_REQUIRED', message: 'name is required' });
    }
    const price = Number(b.price_pkr);
    const units = Number(b.units_monthly);
    const maxChannels = Number(b.max_channels);
    const billing = b.billing === 'lifetime' ? 'lifetime' : 'monthly';
    if (!Number.isInteger(price) || price < 0) {
      return res.status(400).json({ error: 'INVALID_PRICE', message: 'price_pkr must be a non-negative integer' });
    }
    if (!Number.isInteger(units) || units < 0) {
      return res.status(400).json({ error: 'INVALID_UNITS', message: 'units_monthly must be a non-negative integer' });
    }
    if (!Number.isInteger(maxChannels) || maxChannels < 1) {
      return res.status(400).json({ error: 'INVALID_MAX_CHANNELS', message: 'max_channels must be an integer of at least 1' });
    }
    let id = b.id === undefined || b.id === null ? '' : String(b.id).trim();
    if (!id) {
      id = name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '') || 'plan';
      let n = 2;
      const base = id;
      while (db.prepare('SELECT id FROM plans WHERE id = ?').get(id)) id = `${base}-${n++}`;
    }
    const active = b.active === undefined || b.active === null ? 1 : (b.active ? 1 : 0);
    const existing = db.prepare('SELECT id FROM plans WHERE id = ?').get(id);
    if (existing) {
      db.prepare(
        `UPDATE plans SET name=?, price_pkr=?, units_monthly=?, max_channels=?, billing=?, active=?
         WHERE id=?`
      ).run(name, price, units, maxChannels, billing, active, id);
    } else {
      db.prepare(
        `INSERT INTO plans (id, name, price_pkr, units_monthly, max_channels, billing, active)
         VALUES (?,?,?,?,?,?,?)`
      ).run(id, name, price, units, maxChannels, billing, active);
    }
    const plan = db.prepare('SELECT * FROM plans WHERE id = ?').get(id);
    return res.status(existing ? 200 : 201).json({ ok: true, plan });
  } catch (err) {
    return res.status(err.status || 400).json({
      error: err.code || 'SAVE_PLAN_FAILED', message: err.message,
    });
  }
});

module.exports = router;
