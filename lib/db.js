'use strict';
/**
 * lib/db.js — SQLite storage via Node built-in node:sqlite (DatabaseSync).
 * Exports { db, init } where db is the DatabaseSync instance and init()
 * creates the schema (idempotent) and seeds plans + the demo licence.
 */
const fs = require('node:fs');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');

const DATA_DIR = process.env.RISESCOPE_DATA_DIR || path.join(__dirname, '..', 'data');
const DB_PATH = path.join(DATA_DIR, 'risescope.sqlite');

fs.mkdirSync(DATA_DIR, { recursive: true });
const db = new DatabaseSync(DB_PATH);
// Sensible pragmas for a small single-writer app.
db.exec('PRAGMA journal_mode = WAL;');
db.exec('PRAGMA foreign_keys = ON;');

const SCHEMA = `
CREATE TABLE IF NOT EXISTS plans (
  id TEXT PRIMARY KEY, name TEXT NOT NULL, price_pkr INTEGER NOT NULL,
  units_monthly INTEGER NOT NULL, max_channels INTEGER NOT NULL,
  billing TEXT NOT NULL CHECK (billing IN ('monthly','lifetime')),
  active INTEGER NOT NULL DEFAULT 1);
CREATE TABLE IF NOT EXISTS licences (
  key TEXT PRIMARY KEY, buyer_name TEXT, buyer_contact TEXT,
  plan_id TEXT NOT NULL REFERENCES plans(id),
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','suspended','revoked')),
  units_monthly INTEGER NOT NULL, units_used INTEGER NOT NULL DEFAULT 0,
  units_reset_at TEXT NOT NULL, device_limit INTEGER NOT NULL DEFAULT 2,
  expires_at TEXT, created_at TEXT NOT NULL, note TEXT);
CREATE TABLE IF NOT EXISTS sessions (
  id TEXT PRIMARY KEY, licence_key TEXT NOT NULL REFERENCES licences(key),
  device_id TEXT NOT NULL, device_label TEXT, token_hash TEXT NOT NULL,
  created_at TEXT NOT NULL, last_seen_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS admin_users (
  id INTEGER PRIMARY KEY AUTOINCREMENT, username TEXT UNIQUE NOT NULL,
  password_hash TEXT NOT NULL, created_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS jobs (
  id INTEGER PRIMARY KEY AUTOINCREMENT, licence_key TEXT NOT NULL,
  topic TEXT NOT NULL, keywords TEXT NOT NULL, params TEXT NOT NULL,
  mode TEXT NOT NULL CHECK (mode IN ('deep','fast')),
  status TEXT NOT NULL DEFAULT 'running' CHECK (status IN ('running','done','failed')),
  progress INTEGER NOT NULL DEFAULT 0, units_cost INTEGER NOT NULL DEFAULT 0,
  channels_found INTEGER NOT NULL DEFAULT 0, error TEXT,
  created_at TEXT NOT NULL, finished_at TEXT);
CREATE TABLE IF NOT EXISTS results (
  id INTEGER PRIMARY KEY AUTOINCREMENT, job_id INTEGER NOT NULL REFERENCES jobs(id),
  channel_id TEXT NOT NULL, name TEXT NOT NULL, handle TEXT, url TEXT,
  subs INTEGER NOT NULL, country TEXT, language TEXT,
  posts_14d INTEGER NOT NULL, posts_per_week REAL NOT NULL,
  avg_views INTEGER NOT NULL, growth_30d INTEGER NOT NULL,
  score INTEGER NOT NULL, score_consistency INTEGER NOT NULL,
  score_velocity INTEGER NOT NULL, score_engagement INTEGER NOT NULL,
  score_freshness INTEGER NOT NULL, fb_status TEXT NOT NULL,
  last_video_at TEXT, is_shorts_heavy INTEGER NOT NULL DEFAULT 0);
CREATE TABLE IF NOT EXISTS usage_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT, licence_key TEXT NOT NULL,
  job_id INTEGER, units INTEGER NOT NULL, created_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS fb_usage (
  date TEXT PRIMARY KEY, searches INTEGER NOT NULL DEFAULT 0,
  visits INTEGER NOT NULL DEFAULT 0);
CREATE TABLE IF NOT EXISTS channel_snapshots (
  channel_id TEXT NOT NULL, subs INTEGER NOT NULL, checked_at INTEGER NOT NULL,
  PRIMARY KEY (channel_id, checked_at));
CREATE INDEX IF NOT EXISTS idx_snapshots_channel_time ON channel_snapshots(channel_id, checked_at);
`;

const DEMO_KEY = 'DEMO-2026-RISE-SCOPE';

function init() {
  db.exec(SCHEMA);

  // Migrations for tables created before the column existed.
  const resultCols = db.prepare('PRAGMA table_info(results)').all().map((c) => c.name);
  if (!resultCols.includes('fb_detail')) {
    db.exec('ALTER TABLE results ADD COLUMN fb_detail TEXT');
  }
  if (!resultCols.includes('photo_match')) {
    db.exec('ALTER TABLE results ADD COLUMN photo_match TEXT');
  }
  // v1.2.0 channel-detail fields (owner order, 2 Dec 2026): total videos /
  // total views (channel statistics), shorts + long counts (from the videos
  // fetched for the channel), channel join date (snippet.publishedAt).
  for (const col of ['total_videos', 'total_views', 'shorts_count', 'long_count', 'channel_created_at']) {
    if (!resultCols.includes(col)) {
      db.exec(`ALTER TABLE results ADD COLUMN ${col} ${col === 'channel_created_at' ? 'TEXT' : 'INTEGER'}`);
    }
  }
  // v1.2.2 channel avatar (owner order, 2 Dec 2026): the channel's YouTube
  // profile picture URL, shown next to the channel in the app's results.
  if (!resultCols.includes('avatar_url')) {
    db.exec('ALTER TABLE results ADD COLUMN avatar_url TEXT');
  }

  const planCount = db.prepare('SELECT COUNT(*) AS c FROM plans').get().c;
  if (planCount === 0) {
    const ins = db.prepare(
      'INSERT INTO plans (id, name, price_pkr, units_monthly, max_channels, billing) VALUES (?,?,?,?,?,?)'
    );
    ins.run('starter', 'Starter', 1500, 30000, 10, 'monthly');
    ins.run('pro', 'Pro', 3000, 100000, 30, 'monthly');
    ins.run('lifetime', 'Lifetime Pro', 15000, 100000, 30, 'lifetime');
    console.log('[db] seeded plans: starter, pro, lifetime');
  }

  const demo = db.prepare('SELECT key FROM licences WHERE key = ?').get(DEMO_KEY);
  if (!demo) {
    const now = new Date().toISOString();
    const resetAt = new Date(Date.now() + 30 * 24 * 3600 * 1000).toISOString();
    db.prepare(
      `INSERT INTO licences (key, buyer_name, buyer_contact, plan_id, status,
        units_monthly, units_used, units_reset_at, device_limit, expires_at, created_at, note)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`
    ).run(DEMO_KEY, 'Demo', null, 'pro', 'active', 100000, 0, resetAt, 2, null, now,
      'Seeded demo licence — free to use for exercising the app end-to-end.');
    console.log('[db] seeded demo licence:', DEMO_KEY);
  }

  // Owner key (owner order, 2 Dec 2026): a REAL licence seeded from the
  // RISESCOPE_OWNER_KEY env var (set in the Render dashboard — NEVER in the
  // repo, which is public). Same "create if missing" pattern as the demo key,
  // so it self-heals on every boot/restart, unlike admin-created keys which
  // the free tier wipes. Pro plan, 100,000 units/mo, 2 devices, never
  // expires. The key value is NEVER logged.
  const ownerKey = (process.env.RISESCOPE_OWNER_KEY || '').trim().toUpperCase();
  if (ownerKey) {
    // Same charset as the key generator (lib/licences.js): A–Z minus I/O, 2–9.
    const KEY_RE = /^[ABCDEFGHJKLMNPQRSTUVWXYZ23456789]{4}(-[ABCDEFGHJKLMNPQRSTUVWXYZ23456789]{4}){3}$/;
    if (!KEY_RE.test(ownerKey)) {
      console.log('[db] RISESCOPE_OWNER_KEY has an invalid format — ignored (expected XXXX-XXXX-XXXX-XXXX, A-Z/2-9, no I/O/0/1)');
    } else {
      const existing = db.prepare('SELECT key FROM licences WHERE key = ?').get(ownerKey);
      if (!existing) {
        const now = new Date().toISOString();
        const resetAt = new Date(Date.now() + 30 * 24 * 3600 * 1000).toISOString();
        db.prepare(
          `INSERT INTO licences (key, buyer_name, buyer_contact, plan_id, status,
            units_monthly, units_used, units_reset_at, device_limit, expires_at, created_at, note)
           VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`
        ).run(ownerKey, 'Owner', null, 'pro', 'active', 100000, 0, resetAt, 2, null, now,
          'Owner licence — seeded from RISESCOPE_OWNER_KEY env var on every boot.');
        console.log('[db] seeded owner licence from RISESCOPE_OWNER_KEY');
      }
    }
  }
}

module.exports = { db, init, DEMO_KEY, getGrowth30d, saveSnapshot };

// Velocity snapshots (v1.2.4, 2 Dec 2026 — owner: "Velocity wala hissa
// theek karo"): the YouTube API gives no 30-day subscriber-growth figure,
// so each scored channel's subscriber count is snapshotted here; the next
// sighting of the same channel measures REAL growth against its oldest
// snapshot, scaled to 30 days. First sighting still scores velocity 0 —
// there is nothing to compare against yet. Snapshots older than 90 days
// are pruned on save. NOTE: free-tier Render wipes this table on every
// restart/redeploy, like jobs and licences — history restarts after each
// deploy.
const SNAPSHOT_KEEP_MS = 90 * 24 * 3600 * 1000;
const DAY_MS = 24 * 3600 * 1000;

function getGrowth30d(channelId, currentSubs, nowMs = Date.now()) {
  const rows = db.prepare(
    'SELECT subs, checked_at FROM channel_snapshots WHERE channel_id = ? ORDER BY checked_at ASC'
  ).all(channelId);
  if (rows.length === 0) return 0;
  const anchor = rows[0];
  const spanDays = (nowMs - anchor.checked_at) / DAY_MS;
  if (spanDays < 1) return 0; // too soon to measure — never extrapolate hours into a month
  const delta = currentSubs - anchor.subs;
  if (delta <= 0) return 0; // flat or shrinking — velocity 0
  return Math.round((delta * 30) / spanDays);
}

function saveSnapshot(channelId, subs, nowMs = Date.now()) {
  db.prepare(
    'INSERT OR REPLACE INTO channel_snapshots (channel_id, subs, checked_at) VALUES (?,?,?)'
  ).run(channelId, subs, nowMs);
  db.prepare('DELETE FROM channel_snapshots WHERE checked_at < ?').run(nowMs - SNAPSHOT_KEEP_MS);
}
