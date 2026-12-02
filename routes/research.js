'use strict';
/**
 * routes/research.js — Buyer research API (all routes need buyer auth):
 *   POST /api/estimate            unit estimate for a research
 *   POST /api/research            create a job, run engine async, deduct on success
 *   GET  /api/jobs                own jobs, newest first
 *   GET  /api/jobs/:id            job + params
 *   GET  /api/jobs/:id/results    results sorted by score desc (+ source field)
 *   GET  /api/jobs/:id/export     CSV download
 *   GET  /api/me/usage            usage history (limit 50)
 */
const express = require('express');
const { db } = require('../lib/db');
const { buyerAuth } = require('../lib/auth');
const { keywordVariants, estimateUnits } = require('../lib/estimate');
const engineIndex = require('../engine/index');

const router = express.Router();

const ALLOWED_COUNTS = [5, 10, 15, 20, 25, 30];

function parseResearchForm(body) {
  const b = body || {};
  const topic = String(b.topic || '').trim();
  if (!topic) {
    const e = new Error('topic is required'); e.status = 400; throw e;
  }
  const count = b.count === undefined ? 10 : Number(b.count);
  if (!ALLOWED_COUNTS.includes(count)) {
    const e = new Error('count must be one of 5, 10, 15, 20, 25, 30'); e.status = 400; throw e;
  }
  const mode = b.mode === 'fast' ? 'fast' : 'deep';
  if (count >= 20 && mode !== 'fast') {
    const e = new Error('count 20, 25 and 30 are Fast mode only'); e.status = 400; throw e;
  }
  const minSubs = b.minSubs === undefined ? 1000 : Number(b.minSubs);
  if (!Number.isFinite(minSubs) || minSubs < 300) {
    const e = new Error('minSubs must be at least 300'); e.status = 400; throw e;
  }
  const maxSubs = b.maxSubs === undefined ? 50000 : Number(b.maxSubs);
  if (!Number.isFinite(maxSubs) || maxSubs < minSubs) {
    const e = new Error('maxSubs must be >= minSubs'); e.status = 400; throw e;
  }
  const videoType = ['any', 'shorts', 'long'].includes(b.videoType) ? b.videoType : 'any';
  return {
    topic,
    extraKeywords: typeof b.extraKeywords === 'string' ? b.extraKeywords : '',
    keywords: keywordVariants(topic, b.extraKeywords),
    minSubs,
    maxSubs,
    postedDays: Number(b.postedDays) > 0 ? Number(b.postedDays) : 30,
    country: typeof b.country === 'string' ? b.country.trim() : '',
    keepNoCountry: b.keepNoCountry === true,
    language: typeof b.language === 'string' ? b.language.trim() : '',
    count,
    videoType,
    mode,
    checkFacebook: b.checkFacebook !== false,
  };
}

function loadJobForLicence(req, id) {
  const job = db.prepare('SELECT * FROM jobs WHERE id = ?').get(Number(id));
  if (!job) return null;
  if (job.licence_key !== req.licence.key) return null;
  return job;
}

function insertResults(jobId, results) {
  const ins = db.prepare(
    `INSERT INTO results (job_id, channel_id, name, handle, url, subs, country, language,
       posts_14d, posts_per_week, avg_views, growth_30d, score,
       score_consistency, score_velocity, score_engagement, score_freshness,
       fb_status, fb_detail, photo_match, last_video_at, is_shorts_heavy,
       total_videos, total_views, shorts_count, long_count, channel_created_at,
       avatar_url)
     VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`
  );
  for (const r of results) {
    ins.run(jobId, r.channel_id, r.name, r.handle || null, r.url || null,
      r.subs, r.country || null, r.language || null,
      r.posts_14d, r.posts_per_week, r.avg_views, r.growth_30d, r.score,
      r.score_consistency, r.score_velocity, r.score_engagement, r.score_freshness,
      r.fb_status, r.fb_detail || null, r.photo_match || null, r.last_video_at || null, r.is_shorts_heavy ? 1 : 0,
      r.total_videos || 0, r.total_views || 0, r.shorts_count || 0, r.long_count || 0, r.channel_created_at || null,
      r.avatar_url || null);
  }
}

async function runJobAsync(jobId, params, unitsEstimate) {
  const setProgress = (p) => {
    db.prepare('UPDATE jobs SET progress = ? WHERE id = ?').run(Math.min(100, Math.max(0, p)), jobId);
  };
  try {
    const jobObj = { id: jobId, units_estimate: unitsEstimate };
    const { results, unitsCost, fbPending } = await engineIndex.run(db, jobObj, params, setProgress);
    const cost = Number(unitsCost) || 0;
    insertResults(jobId, results);
    const now = new Date().toISOString();
    db.prepare(
      `UPDATE jobs SET status='done', progress=100, units_cost=?, channels_found=?, finished_at=? WHERE id=?`
    ).run(cost, results.length, now, jobId);
    // Deduct units only when the job finishes OK.
    const lic = db.prepare('SELECT key, units_used FROM licences WHERE key = ?')
      .get(params._licence_key);
    if (lic) {
      db.prepare('UPDATE licences SET units_used = units_used + ? WHERE key = ?').run(cost, lic.key);
      db.prepare('INSERT INTO usage_log (licence_key, job_id, units, created_at) VALUES (?,?,?,?)')
        .run(lic.key, jobId, cost, now);
    }
    // FB checks finish in the BACKGROUND (v1.2.0 — the job is already done
    // at ~4-8s; the FB queue is serialised and slow). Each settled check
    // fills its row's FB fields in; failures are swallowed — the YouTube
    // data is complete either way.
    for (const p of fbPending || []) {
      p.promise.then((v) => {
        try {
          db.prepare(
            `UPDATE results SET fb_status=?, fb_detail=?, photo_match=?
             WHERE job_id=? AND channel_id=?`
          ).run(v.fb_status, v.fb_detail || '', v.photo_match || '', jobId, p.channel_id);
        } catch { /* row gone / DB closed — nothing to do */ }
      }).catch(() => {});
    }
  } catch (err) {
    const now = new Date().toISOString();
    db.prepare(`UPDATE jobs SET status='failed', error=?, finished_at=? WHERE id=?`)
      .run(String(err && err.message ? err.message : err), now, jobId);
    console.error(`[job ${jobId}] failed:`, err && err.message ? err.message : err);
  }
}

router.post('/estimate', buyerAuth, (req, res) => {
  try {
    const topic = String((req.body && req.body.topic) || '').trim();
    if (!topic) return res.status(400).json({ error: 'TOPIC_REQUIRED', message: 'topic is required' });
    const est = estimateUnits({
      topic,
      keywords: req.body.keywords,
      extraKeywords: req.body.extraKeywords,
      count: req.body.count,
      mode: req.body.mode,
      checkFacebook: req.body.checkFacebook,
    });
    return res.json({
      keywords: est.keywords,
      units_min: est.units_min,
      units_max: est.units_max,
      units_estimate: est.units_estimate,
      units_left: req.licence.units_left,
    });
  } catch (err) {
    return res.status(400).json({ error: 'BAD_REQUEST', message: err.message });
  }
});

router.post('/research', buyerAuth, (req, res) => {
  let params;
  try {
    params = parseResearchForm(req.body);
  } catch (err) {
    return res.status(err.status || 400).json({ error: 'BAD_REQUEST', message: err.message });
  }
  const est = estimateUnits(params);
  if (req.licence.units_left < est.units_max) {
    return res.status(402).json({
      error: 'INSUFFICIENT_UNITS',
      message: `Not enough units: need up to ${est.units_max}, you have ${req.licence.units_left}.`,
      units_left: req.licence.units_left,
      units_needed: est.units_max,
    });
  }
  const fullParams = { ...params, engine: engineIndex.name, units_estimate: est.units_estimate };
  fullParams._licence_key = req.licence.key;
  const now = new Date().toISOString();
  const info = db.prepare(
    `INSERT INTO jobs (licence_key, topic, keywords, params, mode, status, progress, units_cost, channels_found, created_at)
     VALUES (?,?,?,?,?,'running',0,0,0,?)`
  ).run(req.licence.key, params.topic, JSON.stringify(params.keywords),
    JSON.stringify(fullParams), params.mode, now);
  const jobId = Number(info.lastInsertRowid);
  // Fire and forget — the client polls GET /api/jobs/:id.
  runJobAsync(jobId, fullParams, est.units_estimate);
  return res.status(201).json({ job_id: jobId });
});

router.get('/jobs', buyerAuth, (req, res) => {
  const rows = db.prepare(
    `SELECT id, topic, status, progress, channels_found, units_cost, created_at
     FROM jobs WHERE licence_key = ? ORDER BY id DESC`
  ).all(req.licence.key);
  return res.json({ jobs: rows });
});

// Clear history (owner order, 2 Dec 2026 — app "Clear history" button):
// deletes ALL of the licence's jobs + their results. Usage log (billing
// records) is kept. Results are deleted first (FK to jobs).
router.delete('/jobs', buyerAuth, (req, res) => {
  const ids = db.prepare('SELECT id FROM jobs WHERE licence_key = ?')
    .all(req.licence.key).map((r) => r.id);
  if (ids.length > 0) {
    const marks = ids.map(() => '?').join(',');
    db.prepare(`DELETE FROM results WHERE job_id IN (${marks})`).run(...ids);
  }
  const info = db.prepare('DELETE FROM jobs WHERE licence_key = ?').run(req.licence.key);
  return res.json({ deleted_jobs: info.changes });
});

// Delete ONE job (+ its results).
router.delete('/jobs/:id', buyerAuth, (req, res) => {
  const job = loadJobForLicence(req, req.params.id);
  if (!job) return res.status(404).json({ error: 'JOB_NOT_FOUND', message: 'Job not found' });
  db.prepare('DELETE FROM results WHERE job_id = ?').run(job.id);
  db.prepare('DELETE FROM jobs WHERE id = ?').run(job.id);
  return res.json({ deleted_jobs: 1 });
});

router.get('/jobs/:id', buyerAuth, (req, res) => {
  const job = loadJobForLicence(req, req.params.id);
  if (!job) return res.status(404).json({ error: 'JOB_NOT_FOUND', message: 'Job not found' });
  let params = {};
  try { params = JSON.parse(job.params); } catch { /* keep {} */ }
  delete params._licence_key;
  return res.json({ ...job, params });
});

router.get('/jobs/:id/results', buyerAuth, (req, res) => {
  const job = loadJobForLicence(req, req.params.id);
  if (!job) return res.status(404).json({ error: 'JOB_NOT_FOUND', message: 'Job not found' });
  let engine = 'demo';
  try { engine = JSON.parse(job.params).engine || 'demo'; } catch { /* default */ }
  const rows = db.prepare(
    'SELECT * FROM results WHERE job_id = ? ORDER BY score DESC'
  ).all(job.id);
  const source = engine === 'youtube' ? 'youtube' : 'demo';
  return res.json({ job_id: job.id, status: job.status, source, results: rows.map((r) => ({ ...r, source })) });
});

function csvEscape(v) {
  if (v === null || v === undefined) return '';
  const s = String(v);
  return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

router.get('/jobs/:id/export', buyerAuth, (req, res) => {
  const job = loadJobForLicence(req, req.params.id);
  if (!job) return res.status(404).json({ error: 'JOB_NOT_FOUND', message: 'Job not found' });
  const rows = db.prepare(
    'SELECT * FROM results WHERE job_id = ? ORDER BY score DESC'
  ).all(job.id);
  const cols = ['name', 'handle', 'url', 'subs', 'country', 'language', 'posts_14d',
    'posts_per_week', 'avg_views', 'growth_30d', 'score', 'score_consistency',
    'score_velocity', 'score_engagement', 'score_freshness', 'fb_status',
    'fb_detail', 'photo_match',
    'last_video_at', 'is_shorts_heavy', 'total_videos', 'total_views',
    'shorts_count', 'long_count', 'channel_created_at', 'avatar_url'];
  const lines = [cols.join(',')];
  for (const r of rows) lines.push(cols.map((c) => csvEscape(r[c])).join(','));
  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', `attachment; filename="risescope-job-${job.id}-results.csv"`);
  return res.send(lines.join('\n'));
});

router.get('/me/usage', buyerAuth, (req, res) => {
  const rows = db.prepare(
    'SELECT id, job_id, units, created_at FROM usage_log WHERE licence_key = ? ORDER BY id DESC LIMIT 50'
  ).all(req.licence.key);
  return res.json({ usage: rows });
});

module.exports = router;
