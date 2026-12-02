'use strict';
/**
 * server.js — RiseScope backend entry. Express only, SQLite via node:sqlite.
 * Run: npm start (PORT env, default 3000).
 *
 * Auth plumbing lives in lib/auth.js. Business routes for licences/admin are
 * mounted CONDITIONALLY (try/catch) — those files may not exist yet.
 */
const path = require('node:path');
const express = require('express');
const { db, init } = require('./lib/db');
const auth = require('./lib/auth');
const { rateLimit } = require('./lib/ratelimit');
const engineIndex = require('./engine/index');

// Brute-force guards on the auth endpoints (per IP).
const activateLimit = rateLimit({ windowMs: 10 * 60 * 1000, max: 20 });
const adminLoginLimit = rateLimit({ windowMs: 10 * 60 * 1000, max: 10 });
const adminSetupLimit = rateLimit({ windowMs: 10 * 60 * 1000, max: 5 });

init();

// Admin seed from env (owner order, 2 Dec 2026): free-tier Render wipes
// SQLite on every restart, so a form-created admin vanishes. Seeding from
// RISESCOPE_ADMIN_EMAIL + RISESCOPE_ADMIN_PASSWORD re-creates it on boot.
auth.seedAdminFromEnv();

// Jobs left 'running' by a previous process (crash/restart) can never finish:
// mark them failed so they don't hang in the UI forever. No units were deducted.
db.prepare(
  `UPDATE jobs SET status='failed', error='Server restarted while the job was running', finished_at=?
   WHERE status='running'`
).run(new Date().toISOString());

const app = express();
app.use(express.json({ limit: '1mb' }));

// ---- Host separation: the public user website and the admin web are
// served by the SAME server but must be FULLY SEPARATE (owner order,
// 27 Nov 2026). When USER_HOST / ADMIN_HOST are set (the two public
// tunnel hostnames), the user hostname can NEVER serve the admin panel,
// its JS or any /api/admin route — those return 404 there, even if the
// path is guessed. The admin hostname serves everything (it is private,
// owner-only, and the panel itself is password-locked). Without the env
// vars (local dev) nothing is blocked.
const USER_HOST = (process.env.USER_HOST || '').toLowerCase();
const ADMIN_HOST = (process.env.ADMIN_HOST || '').toLowerCase();
function isAdminPath(p) {
  return p === '/admin.html' || p.startsWith('/admin') || p === '/assets/admin.js' || p.startsWith('/api/admin');
}
app.use((req, res, next) => {
  const host = (req.headers.host || '').split(':')[0].toLowerCase();
  if (USER_HOST && host === USER_HOST && isAdminPath(req.path)) {
    return res.status(404).json({ error: 'NOT_FOUND', message: 'No such route' });
  }
  next();
});

// ---- Public ----
app.get('/api/status', (req, res) => {
  res.json({ engine: engineIndex.name, version: '1.2.5' });
});

app.get('/api/plans', (req, res) => {
  const plans = db.prepare(
    `SELECT id, name, price_pkr, units_monthly, max_channels, billing
     FROM plans WHERE active = 1 ORDER BY price_pkr ASC`
  ).all();
  res.json({ plans });
});

// ---- Buyer auth ----
app.post('/api/auth/activate', activateLimit, (req, res) => {
  try {
    const { key, device_id, device_label } = req.body || {};
    const { token, licence } = auth.activateLicence(key, device_id, device_label);
    auth.setCookie(res, auth.BUYER_COOKIE, token, auth.COOKIE_MAX_AGE);
    // Return the FULL licence summary (not just plan/units_left/expires_at):
    // the app falls back to this object when its follow-up /api/auth/me call
    // fails, and a thin object made it display "0 used of 0" + "Devices
    // allowed 0" (2 Dec 2026). Same shape as /api/auth/me, so the app parses
    // it identically.
    return res.json({ ok: true, licence });
  } catch (err) {
    return res.status(err.status || 400).json({ error: err.code || 'ACTIVATION_FAILED', message: err.message });
  }
});

app.get('/api/auth/me', auth.buyerAuth, (req, res) => {
  return res.json({ ok: true, licence: req.licence });
});

app.post('/api/auth/logout', (req, res) => {
  const cookies = auth.parseCookies(req);
  const token = cookies[auth.BUYER_COOKIE];
  if (token) {
    db.prepare('DELETE FROM sessions WHERE token_hash = ?').run(auth.hashToken(token));
  }
  auth.clearCookie(res, auth.BUYER_COOKIE);
  return res.json({ ok: true });
});

// ---- Admin auth (plumbing here; business routes live in routes/admin.js) ----
app.post('/api/admin/setup', adminSetupLimit, (req, res) => {
  try {
    const { username, password } = req.body || {};
    const out = auth.setupAdmin(username, password);
    return res.status(201).json(out);
  } catch (err) {
    return res.status(err.status || 400).json({ error: err.code || 'SETUP_FAILED', message: err.message });
  }
});

app.post('/api/admin/login', adminLoginLimit, (req, res) => {
  try {
    const { username, password } = req.body || {};
    const { token, username: user } = auth.loginAdmin(username, password);
    auth.setCookie(res, auth.ADMIN_COOKIE, token, auth.COOKIE_MAX_AGE);
    return res.json({ ok: true, username: user });
  } catch (err) {
    return res.status(err.status || 400).json({ error: err.code || 'LOGIN_FAILED', message: err.message });
  }
});

app.post('/api/admin/logout', (req, res) => {
  auth.logoutAdmin();
  auth.clearCookie(res, auth.ADMIN_COOKIE);
  return res.json({ ok: true });
});

app.post('/api/admin/change-password', auth.adminAuth, (req, res) => {
  try {
    const { old_password, new_password } = req.body || {};
    const out = auth.changeAdminPassword(req.adminUser, old_password, new_password);
    auth.clearCookie(res, auth.ADMIN_COOKIE);
    return res.json(out);
  } catch (err) {
    return res.status(err.status || 400).json({ error: err.code || 'CHANGE_PASSWORD_FAILED', message: err.message });
  }
});

// ---- Feature routers (mine) ----
app.use('/api', require('./routes/research'));
app.use('/api', require('./routes/dashboard'));

// ---- Routers owned by other builders: mount only if the file exists ----
for (const [mount, file] of [
  ['/api', './routes/licences'],
  ['/api', './routes/admin'],
]) {
  try {
    app.use(mount, require(file));
    console.log(`[server] mounted ${file}`);
  } catch (err) {
    if (err.code === 'MODULE_NOT_FOUND') {
      console.log(`[server] ${file} not present yet — skipped (other builder owns it)`);
    } else {
      throw err;
    }
  }
}

// ---- Static frontend (owned by another builder; serve if present) ----
app.use(express.static(path.join(__dirname, 'public')));

app.use((req, res) => {
  res.status(404).json({ error: 'NOT_FOUND', message: 'No such route' });
});

// eslint-disable-next-line no-unused-vars
app.use((err, req, res, next) => {
  console.error('[server] error:', err);
  res.status(500).json({ error: 'INTERNAL_ERROR', message: 'Something went wrong' });
});

const PORT = Number(process.env.PORT) || 3000;
app.listen(PORT, () => {
  console.log(`[server] RiseScope listening on http://localhost:${PORT}`);
  console.log(`[server] engine: ${engineIndex.name}${engineIndex.name === 'demo' ? ' (stored YouTube credential not available — demo engine)' : ' (stored YouTube credential via vault surrogate)'}`);
});
