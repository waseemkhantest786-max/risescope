'use strict';
/**
 * routes/dashboard.js — Buyer dashboard (buyer auth, buyer-scoped):
 *   GET /api/dashboard →
 *   { totals:{channels_researched, fb_found, fb_not_found},
 *     usage:{units_used, units_monthly, units_left},
 *     best:[{name, handle, subs, posts_per_week, score}],
 *     recent_jobs:[...] }
 */
const express = require('express');
const { db } = require('../lib/db');
const { buyerAuth } = require('../lib/auth');

const router = express.Router();

router.get('/dashboard', buyerAuth, (req, res) => {
  const key = req.licence.key;
  const jobIds = db.prepare('SELECT id FROM jobs WHERE licence_key = ?').all(key).map((r) => r.id);
  let totals = { channels_researched: 0, fb_found: 0, fb_not_found: 0 };
  let best = [];
  if (jobIds.length > 0) {
    const ph = jobIds.map(() => '?').join(',');
    totals.channels_researched = db.prepare(
      `SELECT COUNT(*) AS c FROM results WHERE job_id IN (${ph})`
    ).get(...jobIds).c;
    totals.fb_found = db.prepare(
      `SELECT COUNT(*) AS c FROM results WHERE job_id IN (${ph})
       AND fb_status IN ('Same page found','Copy page found','Possible match')`
    ).get(...jobIds).c;
    totals.fb_not_found = db.prepare(
      `SELECT COUNT(*) AS c FROM results WHERE job_id IN (${ph}) AND fb_status = 'Not on FB'`
    ).get(...jobIds).c;
    best = db.prepare(
      `SELECT name, handle, subs, posts_per_week, score FROM results
       WHERE job_id IN (${ph}) ORDER BY score DESC LIMIT 5`
    ).all(...jobIds);
  }
  const recentJobs = db.prepare(
    `SELECT id, topic, status, progress, channels_found, units_cost, created_at
     FROM jobs WHERE licence_key = ? ORDER BY id DESC LIMIT 5`
  ).all(key);
  return res.json({
    totals,
    usage: {
      units_used: req.licence.units_used,
      units_monthly: req.licence.units_monthly,
      units_left: req.licence.units_left,
    },
    best,
    recent_jobs: recentJobs,
  });
});

module.exports = router;
