'use strict';
/**
 * engine/demo.js — Deterministic demo engine (the ONLY engine active without
 * a YOUTUBE_API_KEY). Same topic always yields the same channels.
 * Applies the daily-creator gate + lib/score.js, exactly like the real engine.
 * Interface: run(db, job, params, onProgress) → { results, unitsCost }.
 * Results rows match the `results` table (minus job_id/id).
 */
const { scoreChannel } = require('../lib/score');

const COUNTRIES = ['Pakistan', 'United States', 'India', 'United Kingdom', 'Canada', 'Australia', 'Philippines', 'Bangladesh'];
const LANGUAGES = ['en', 'en', 'en', 'ur', 'hi', 'ar', 'es'];

const ADJECTIVES = ['Wild', 'Happy', 'True', 'Epic', 'Cozy', 'Brave', 'Rustic', 'Golden', 'Silent', 'Urban', 'Mountain', 'Trail', 'Little', 'Honest', 'Fresh', 'Bright', 'Calm', 'Free'];
const SUFFIXES = ['Tales', 'Co', 'Hub', 'Daily', 'Lab', 'TV', 'Official', 'Zone', 'World', 'Explores', 'Life', 'Vlogs', 'Studio', 'Diaries', 'Adventures', 'Journey', 'Guide', 'Crew', 'Family', 'Channel'];

function hashString(str) {
  let h = 2166136261;
  for (let i = 0; i < str.length; i++) { h ^= str.charCodeAt(i); h = Math.imul(h, 16777619); }
  return h >>> 0;
}
function mulberry32(seed) {
  let a = seed >>> 0;
  return function () {
    a |= 0; a = (a + 0x6D2B79F5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
function pick(rng, arr) { return arr[Math.floor(rng() * arr.length)]; }
function titleCase(s) {
  return s.split(/\s+/).map((w) => w.charAt(0).toUpperCase() + w.slice(1)).join(' ');
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function fbStatus(rng, checkFacebook) {
  if (!checkFacebook) return 'Not checked';
  const r = rng();
  if (r < 0.05) return 'Same page found';
  if (r < 0.08) return 'Copy page found';
  if (r < 0.33) return 'Possible match';
  if (r < 0.78) return 'Not on FB';
  return 'Not checked';
}

async function run(db, job, params, onProgress) {
  const topic = params.topic || 'topic';
  const rng = mulberry32(hashString(topic.toLowerCase() + '|' + JSON.stringify(params.keywords || [])));
  const count = Number(params.count) || 10;
  const minSubs = Number(params.minSubs) || 1000;
  const maxSubs = Number(params.maxSubs) || 50000;
  const countryFilter = String(params.country || '').trim();
  const languageFilter = String(params.language || '').trim();
  const videoType = params.videoType || 'any';
  const checkFacebook = params.checkFacebook !== false;
  const topicTitle = titleCase(topic);

  // --- Simulated pipeline with progress (total ~6–10s) ---
  const step = async (from, to, ms) => {
    const steps = 4;
    for (let i = 1; i <= steps; i++) {
      await sleep(ms / steps);
      if (onProgress) onProgress(Math.round(from + ((to - from) * i) / steps));
    }
  };
  await step(0, 20, 1800); // search

  // --- Generate candidate pool (~40, more when a big count is requested) ---
  const poolSize = Math.max(40, count * 5);
  const usedNames = new Set();
  const candidates = [];
  for (let i = 0; i < poolSize; i++) {
    let name;
    let guard = 0;
    do {
      const style = rng();
      if (style < 0.45) name = `${topicTitle} ${pick(rng, SUFFIXES)}`;
      else if (style < 0.8) name = `${pick(rng, ADJECTIVES)} ${topicTitle}`;
      else name = `${pick(rng, ADJECTIVES)} ${topicTitle} ${pick(rng, SUFFIXES)}`;
      if (guard++ > 20) name = `${name} ${i + 1}`;
    } while (usedNames.has(name));
    usedNames.add(name);

    const handle = '@' + name.toLowerCase().replace(/[^a-z0-9]+/g, '') + (rng() < 0.25 ? String(Math.floor(rng() * 90) + 10) : '');
    // Subs spread across the requested range (log-ish spread).
    const subs = Math.round(minSubs + (maxSubs - minSubs) * Math.pow(rng(), 1.6));
    // Skewed so a realistic share passes the gate.
    const posts14d = rng() < 0.7 ? 10 + Math.floor(rng() * 41) : Math.floor(rng() * 10);
    const lastVideoAgeDays = rng() < 0.6 ? Math.floor(rng() * 4) : 4 + Math.floor(rng() * 27);
    const ratio = 0.05 + rng() * 2.4;
    let avgViews = Math.round(subs * ratio);
    if (rng() < 0.08) avgViews = 50 + Math.floor(rng() * 450); // a few low-view channels
    const growth30d = Math.round(subs * (rng() * 0.3));
    const country = countryFilter && rng() < 0.55 ? countryFilter : pick(rng, COUNTRIES);
    const language = languageFilter && rng() < 0.7 ? languageFilter : pick(rng, LANGUAGES);
    let isShortsHeavy = rng() < 0.4;
    if (videoType === 'shorts') isShortsHeavy = rng() < 0.7;
    if (videoType === 'long') isShortsHeavy = rng() < 0.15;

    candidates.push({
      channel_id: 'UCdemo' + hashString(name).toString(36) + i,
      name, handle,
      url: `https://www.youtube.com/${handle}`,
      subs, country, language,
      posts_14d: posts14d,
      posts_per_week: +(posts14d / 2).toFixed(1),
      avg_views: avgViews,
      growth_30d: growth30d,
      last_video_age_days: lastVideoAgeDays,
      likes_rate: 0.01 + rng() * 0.11,
      is_shorts_heavy: isShortsHeavy ? 1 : 0,
    });
  }
  await step(20, 45, 1500); // filter

  // --- Daily-creator gate ---
  const survivors = candidates.filter((c) => {
    if (c.posts_14d < 10) return false;
    if (c.last_video_age_days > 3) return false;
    if (c.avg_views < 500) return false;
    if (c.subs < minSubs || c.subs > maxSubs) return false;
    if (countryFilter && c.country !== countryFilter) {
      if (!(params.keepNoCountry && !c.country)) return false;
    }
    if (languageFilter && c.language !== languageFilter) return false;
    if (videoType === 'shorts' && !c.is_shorts_heavy) return false;
    if (videoType === 'long' && c.is_shorts_heavy) return false;
    return true;
  });
  await step(45, 65, 1500); // gate

  // --- Score + sort + keep top `count` ---
  const scored = survivors.map((c) => {
    const s = scoreChannel({
      posts14d: c.posts_14d, postsPerWeek: c.posts_per_week, subs: c.subs,
      growth30d: c.growth_30d, avgViews: c.avg_views,
      lastVideoAgeDays: c.last_video_age_days, likesRate: c.likes_rate,
    });
    return { ...c, score: s };
  }).sort((a, b) => b.score.total - a.score.total).slice(0, count);
  await step(65, 85, 1500); // score

  if (checkFacebook) await step(85, 100, 1500); // facebook
  else if (onProgress) onProgress(100);

  const now = Date.now();
  const results = scored.map((c) => ({
    channel_id: c.channel_id,
    name: c.name,
    handle: c.handle,
    url: c.url,
    subs: c.subs,
    country: c.country,
    language: c.language,
    posts_14d: c.posts_14d,
    posts_per_week: c.posts_per_week,
    avg_views: c.avg_views,
    growth_30d: c.growth_30d,
    score: c.score.total,
    score_consistency: c.score.consistency,
    score_velocity: c.score.velocity,
    score_engagement: c.score.engagement,
    score_freshness: c.score.freshness,
    fb_status: fbStatus(rng, checkFacebook),
    last_video_at: new Date(now - c.last_video_age_days * 24 * 3600 * 1000).toISOString(),
    is_shorts_heavy: c.is_shorts_heavy,
  }));

  return { results, unitsCost: job.units_estimate || 0 };
}

module.exports = { run };
