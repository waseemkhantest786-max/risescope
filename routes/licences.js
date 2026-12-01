'use strict';
/**
 * routes/licences.js — Admin licence management.
 *
 * NOTE ON MOUNTING: server.js mounts this router at `/api`
 * (app.use('/api', require('./routes/licences'))), exactly like
 * routes/research.js and routes/dashboard.js, so the full paths are
 * declared here: GET/POST /admin/licences and PATCH /admin/licences/:key,
 * giving the contract endpoints GET/POST/PATCH /api/admin/licences*.
 * Every route requires adminAuth.
 */
const express = require('express');
const { adminAuth } = require('../lib/auth');
const { listLicences, getLicence, createLicence, updateLicence, deleteLicence } = require('../lib/licences');

const router = express.Router();
router.use(adminAuth);

const EXPIRES_IN = ['30d', '90d', '180d', 'lifetime'];

// GET /api/admin/licences — all licences with plan name, newest first.
router.get('/admin/licences', (req, res) => {
  try {
    return res.json({ licences: listLicences() });
  } catch (err) {
    return res.status(500).json({ error: 'INTERNAL_ERROR', message: err.message });
  }
});

// POST /api/admin/licences — create a licence. Returns the new licence
// INCLUDING the key. The key is shown once in the admin UI — it is not
// retrievable again from any other endpoint in full (the table shows it,
// but treat the create response as the one-time display).
router.post('/admin/licences', (req, res) => {
  try {
    const b = req.body || {};
    const expiresIn = b.expires_in === undefined || b.expires_in === null || b.expires_in === ''
      ? '30d' : String(b.expires_in);
    if (!EXPIRES_IN.includes(expiresIn)) {
      return res.status(400).json({
        error: 'INVALID_EXPIRES_IN',
        message: "expires_in must be one of '30d', '90d', '180d', 'lifetime'",
      });
    }
    if (!b.plan_id) {
      return res.status(400).json({ error: 'PLAN_REQUIRED', message: 'plan_id is required' });
    }
    const licence = createLicence({
      buyer_name: b.buyer_name,
      buyer_contact: b.buyer_contact,
      plan_id: b.plan_id,
      device_limit: b.device_limit,
      expires_in: expiresIn,
      note: b.note,
    });
    return res.status(201).json({ ok: true, licence });
  } catch (err) {
    return res.status(err.status || 400).json({
      error: err.code || 'CREATE_LICENCE_FAILED', message: err.message,
    });
  }
});

// PATCH /api/admin/licences/:key — status / expiry / units / devices / note.
// Suspend/revoke take effect immediately (activation checks status live).
router.patch('/admin/licences/:key', (req, res) => {
  try {
    const licence = updateLicence(req.params.key, req.body || {});
    return res.json({ ok: true, licence });
  } catch (err) {
    return res.status(err.status || 400).json({
      error: err.code || 'UPDATE_LICENCE_FAILED', message: err.message,
    });
  }
});

// DELETE /api/admin/licences/:key — permanently delete a buyer account
// (licence + sessions + jobs + results + usage). Owner addition 27 Nov 2026.
router.delete('/admin/licences/:key', (req, res) => {
  try {
    const out = deleteLicence(req.params.key);
    return res.json(out);
  } catch (err) {
    return res.status(err.status || 400).json({
      error: err.code || 'DELETE_LICENCE_FAILED', message: err.message,
    });
  }
});

module.exports = router;
