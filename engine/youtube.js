'use strict';
/**
 * engine/youtube.js — Real YouTube Data API v3 engine.
 *
 * The API key NEVER lives here. Two call paths, in order:
 *   1) On this dev VM: every YouTube call goes through
 *      ~/workspace/custom-connectors/custom.youtube-data-api/bin/yt.py,
 *      which adds a vault-surrogate query param that Sentinel swaps for
 *      the real key on approved egress. No key in code, env, files or logs.
 *   2) On Render (public deploy): when YOUTUBE_API_KEY is set in the
 *      environment (owner sets it in the Render dashboard — it is never
 *      committed, pasted in chat, or logged), calls go direct to
 *      googleapis.com with key=<env>. The key is never logged.
 *
 * Active only when a credential is available (env key or stored
 * connector — see probe() / engine/index.js); otherwise the demo
 * engine runs.
 *
 * Search semantics (fixed 27 Nov 2026): search.list type=video with
 * publishedAfter finds VIDEOS posted in the window, and channels are
 * derived from those videos. The previous type=channel + publishedAfter
 * only found channels CREATED in the window — the wrong population for
 * the "posted in the last N days" filter.
 *
 * Speed (owner directive 27 Nov 2026 — better AND faster than Crestfy):
 * per-channel video fetching runs in parallel (concurrency 5), channel
 * and video lookups are batched (50 per call), and the Facebook
 * cross-check runs in parallel with the YouTube work (one promise per
 * scored channel, awaited at the end). Quota per search is unchanged
 * (100 units per search.list call).
 *
 * Interface: run(db, job, params, onProgress) → { results, unitsCost }.
 * Same gate + same lib/score.js as the demo engine, same result shape,
 * plus fb_detail + photo_match per result.
 *
 * NOTE (v1.2.4): the API gives no 30-day subscriber-growth figure, so
 * velocity comes from channel_snapshots (lib/db.js) — each scored
 * channel's subs are snapshotted, and the next sighting measures real
 * growth against its oldest snapshot, scaled to 30 days. First sighting
 * still scores velocity 0.
 */
const { execFile, execFileSync } = require('node:child_process');
const { promisify } = require('node:util');
const path = require('node:path');
const { scoreChannel } = require('../lib/score');
const { getGrowth30d, saveSnapshot } = require('../lib/db');
const { checkChannel } = require('./fbcheck');

const execFileAsync = promisify(execFile);
const API = 'https://www.googleapis.com/youtube/v3';
const HELPER = process.env.YOUTUBE_HELPER
  || path.join(__dirname, '..', '..', 'custom-connectors', 'custom.youtube-data-api', 'bin', 'yt.py');
// YouTube-phase parallelism (v1.2.1, 2 Dec 2026 — owner: "speed barahao"):
// 20 channels fetch at once (I/O-bound, no extra quota — YouTube bills
// per call, not per second). A 5-channel job now finishes in ~3-4s.
const CHANNEL_CONCURRENCY = 20;

/** Sync probe for engine selection: true when a credential answers. */
function probe() {
  // Render path: an env key is enough to select the live engine.
  if (process.env.YOUTUBE_API_KEY) return true;
  try {
    execFileSync('python3', [HELPER, '--probe'], { timeout: 15000, stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}

function parseDurationISO8601(iso) {
  const m = /PT(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?/.exec(iso || '');
  if (!m) return 0;
  return (Number(m[1]) || 0) * 3600 + (Number(m[2]) || 0) * 60 + (Number(m[3]) || 0);
}

async function yt(pathQuery) {
  // Render path: direct call with the env key (never logged).
  const directKey = process.env.YOUTUBE_API_KEY;
  if (directKey) {
    const sep = pathQuery.includes('?') ? '&' : '?';
    const res = await fetch(`${API}${pathQuery}${sep}key=${encodeURIComponent(directKey)}`, {
      headers: { Accept: 'application/json' },
    });
    const body = await res.json();
    if (body && body.error) {
      throw new Error(`YouTube API error: ${body.error.message || 'unknown error'}`);
    }
    return body;
  }
  let out;
  try {
    out = await execFileAsync('python3', [HELPER, `${API}${pathQuery}`], {
      timeout: 150000, maxBuffer: 10 * 1024 * 1024,
    });
  } catch (e) {
    const tail = String((e.stderr || e.message || 'request failed')).trim().split('\n').pop();
    throw new Error(`YouTube API request failed: ${tail}`);
  }
  let body;
  try {
    body = JSON.parse(out.stdout);
  } catch {
    throw new Error('YouTube API returned invalid JSON');
  }
  if (body && body.error) {
    throw new Error(`YouTube API error: ${body.error.message || 'unknown error'}`);
  }
  return body;
}

/** Run async fns over items with at most `limit` in flight. */
async function mapLimit(items, limit, fn) {
  const results = new Array(items.length);
  let next = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const idx = next++;
      results[idx] = await fn(items[idx], idx);
    }
  });
  await Promise.all(workers);
  return results;
}

async function run(db, job, params, onProgress) {
  const keywords = Array.isArray(params.keywords) ? params.keywords : [params.topic];
  const count = Number(params.count) || 10;
  const minSubs = Number(params.minSubs) || 1000;
  const maxSubs = Number(params.maxSubs) || 50000;
  const countryFilter = String(params.country || '').trim();
  const languageFilter = String(params.language || '').trim();
  const videoType = params.videoType || 'any';
  const postedDays = Number(params.postedDays) || 30;
  const checkFacebook = params.checkFacebook !== false;
  const mode = params.mode === 'fast' ? 'fast' : 'deep';
  const publishedAfter = new Date(Date.now() - postedDays * 24 * 3600 * 1000).toISOString();

  let units = 0;
  const progress = (p) => { if (onProgress) onProgress(Math.min(100, Math.round(p))); };

  // 1) Search per keyword for VIDEOS posted in the window (100 units each)
  //    → candidate channel ids from the videos found. The keyword searches
  //    are independent, so they run in parallel (concurrency 5).
  const channelIds = new Set();
  let searchesDone = 0;
  await mapLimit(keywords, 5, async (keyword) => {
    const q = encodeURIComponent(keyword);
    const body = await yt(
      `/search?part=snippet&type=video&maxResults=50&order=date&q=${q}&publishedAfter=${encodeURIComponent(publishedAfter)}`
    );
    units += 100;
    for (const item of body.items || []) {
      if (item.snippet && item.snippet.channelId) channelIds.add(item.snippet.channelId);
    }
    searchesDone++;
    progress(5 + (15 * searchesDone) / keywords.length);
  });
  const ids = [...channelIds];
  if (ids.length === 0) { progress(100); return { results: [], unitsCost: units, fbPending: [] }; }

  // 2) Channel details in batches of 50 (1 unit per call).
  const channels = new Map();
  for (let i = 0; i < ids.length; i += 50) {
    const batch = ids.slice(i, i + 50);
    const body = await yt(
      `/channels?part=snippet,statistics,contentDetails&id=${batch.join(',')}`
    );
    units += 1;
    for (const ch of body.items || []) channels.set(ch.id, ch);
    progress(20 + (25 * (i + batch.length)) / ids.length);
  }

  // 3) Recent videos per channel (PARALLEL, max 5 in flight) → cadence,
  //    views, freshness, shorts. Channels failing a gate are dropped.
  const now = Date.now();
  const dayMs = 24 * 3600 * 1000;
  const chanList = [...channels.values()];
  let doneCount = 0;
  const bump = () => { doneCount++; progress(45 + (40 * doneCount) / chanList.length); };

  const perChannel = async (ch) => {
    try {
      const subs = Number(ch.statistics && ch.statistics.subscriberCount) || 0;
      if (subs < minSubs || subs > maxSubs) { bump(); return null; }
      const country = (ch.snippet && ch.snippet.country) || '';
      if (countryFilter && country !== countryFilter) {
        if (!(params.keepNoCountry && !country)) { bump(); return null; }
      }
      const language = (ch.snippet && ch.snippet.defaultLanguage) || '';
      if (languageFilter && language !== languageFilter) { bump(); return null; }
      // Owner order (2 Dec 2026): only channels created 2024–2026 appear
      // in results — channels made before 2024 are excluded. Checked here,
      // before the playlist fetch, so old channels cost no extra units.
      const createdAt = ch.snippet && ch.snippet.publishedAt;
      const createdYear = createdAt ? new Date(createdAt).getUTCFullYear() : 0;
      if (createdYear < 2024 || createdYear > 2026) { bump(); return null; }
      const uploads = ch.contentDetails && ch.contentDetails.relatedPlaylists
        && ch.contentDetails.relatedPlaylists.uploads;
      if (!uploads) { bump(); return null; }

      const pl = await yt(
        `/playlistItems?part=contentDetails&playlistId=${uploads}&maxResults=50`
      );
      units += 1;
      const videoIds = (pl.items || []).map((it) => it.contentDetails && it.contentDetails.videoId).filter(Boolean);
      if (videoIds.length === 0) { bump(); return null; }

      let videos = [];
      for (let i = 0; i < videoIds.length; i += 50) {
        const vb = await yt(
          `/videos?part=snippet,statistics,contentDetails&id=${videoIds.slice(i, i + 50).join(',')}`
        );
        units += 1;
        videos = videos.concat(vb.items || []);
      }
      videos.sort((a, b) => new Date(b.snippet.publishedAt) - new Date(a.snippet.publishedAt));
      const lastVideoAt = videos[0] && videos[0].snippet.publishedAt;
      const lastVideoAgeDays = lastVideoAt ? (now - new Date(lastVideoAt).getTime()) / dayMs : 999;
      const recent14 = videos.filter((v) => now - new Date(v.snippet.publishedAt).getTime() <= 14 * dayMs);
      const posts14d = recent14.length;
      const postsPerWeek = +(posts14d / 2).toFixed(1);
      const recentViews = recent14.slice(0, 10).map((v) => Number(v.statistics.viewCount) || 0);
      const avgViews = recentViews.length
        ? Math.round(recentViews.reduce((a, b) => a + b, 0) / recentViews.length)
        : 0;
      const likes = recent14.slice(0, 10).reduce((a, v) => a + (Number(v.statistics.likeCount) || 0), 0);
      const viewsSum = recentViews.reduce((a, b) => a + b, 0);
      const likesRate = viewsSum > 0 ? likes / viewsSum : 0;
      const shortsCount = videos.filter((v) => parseDurationISO8601(v.contentDetails.duration) <= 60).length;
      const isShortsHeavy = videos.length > 0 && shortsCount / videos.length >= 0.6 ? 1 : 0;

      // Daily-creator gate (same as demo).
      if (posts14d < 10) { bump(); return null; }
      if (lastVideoAgeDays > 3) { bump(); return null; }
      if (avgViews < 500) { bump(); return null; }
      if (videoType === 'shorts' && !isShortsHeavy) { bump(); return null; }
      if (videoType === 'long' && isShortsHeavy) { bump(); return null; }

      // Velocity (v1.2.4): real 30-day growth from earlier snapshots of this
      // channel — 0 on first sighting (nothing to compare against yet).
      // Read growth BEFORE saving today's snapshot, or the channel would
      // compare against itself.
      const growth30d = getGrowth30d(ch.id, subs);
      saveSnapshot(ch.id, subs);
      if (growth30d > 0) console.log('[youtube] velocity', ch.id, 'growth30d', growth30d);
      const s = scoreChannel({
        posts14d, postsPerWeek, subs, growth30d, avgViews,
        lastVideoAgeDays, likesRate,
      });
      const handle = (ch.snippet.customUrl || '').replace(/^@/, '');
      const avatarUrl = (ch.snippet.thumbnails && ch.snippet.thumbnails.default
        && ch.snippet.thumbnails.default.url) || '';
      const topVideoTitles = videos.slice(0, 10).map((v) => v.snippet.title || '');
      bump();
      const out = {
        channel_id: ch.id,
        name: ch.snippet.title,
        handle: handle ? '@' + handle : '',
        url: `https://www.youtube.com/channel/${ch.id}`,
        avatar_url: avatarUrl || null,
        subs,
        country,
        language,
        posts_14d: posts14d,
        posts_per_week: postsPerWeek,
        avg_views: avgViews,
        growth_30d: growth30d,
        total_videos: Number(ch.statistics && ch.statistics.videoCount) || 0,
        total_views: Number(ch.statistics && ch.statistics.viewCount) || 0,
        shorts_count: shortsCount,
        long_count: videos.length - shortsCount,
        channel_created_at: (ch.snippet && ch.snippet.publishedAt) || null,
        score: s.total,
        score_consistency: s.consistency,
        score_velocity: s.velocity,
        score_engagement: s.engagement,
        score_freshness: s.freshness,
        fb_status: checkFacebook ? 'Checking…' : 'Not checked',
        fb_detail: '',
        photo_match: '',
        last_video_at: lastVideoAt || null,
        is_shorts_heavy: isShortsHeavy,
      };
      // Facebook check input, carried to step 4 — the check itself starts
      // ONLY for finalists (v1.2.1): starting it here for every channel
      // clogged the serialised FB queue with ~40 checks nobody needed, so
      // the finalists' FB statuses took 10+ minutes to fill in.
      if (checkFacebook) {
        out._fbChannel = {
          name: out.name,
          handle: out.handle,
          description: ch.snippet.description || '',
          avatarUrl,
          topVideoTitles,
        };
      } else {
        out.fb_detail = 'Facebook check was off for this research';
        out.photo_match = 'unavailable: Facebook check off';
      }
      return out;
    } catch (e) {
      // One channel failing must not kill the whole research.
      console.error(`[youtube] channel ${ch.id} skipped:`, e.message);
      bump();
      return null;
    }
  };

  const scored = (await mapLimit(chanList, CHANNEL_CONCURRENCY, perChannel))
    .filter(Boolean);
  scored.sort((a, b) => b.score - a.score);
  const finalists = scored.slice(0, count);

  // 4) Facebook + profile-photo checks run in the BACKGROUND (v1.2.0,
  //    2 Dec 2026 — owner: "search data 4-8 seconds main found ho"): the FB
  //    queue is serialised, so awaiting it held the job at 85% for minutes
  //    (the Ai Cartoon job, 2 Dec). The job now completes as soon as the
  //    YouTube data is ready (~3-4s) with fb_status 'Checking…';
  //    research.js fills each row's FB fields in when its check settles.
  //    v1.2.1: checks start ONLY for the finalists — starting one per
  //    channel clogged the queue with ~40 unneeded checks and the
  //    finalists' statuses took 10+ minutes to fill in.
  const fbPending = [];
  if (checkFacebook) {
    for (const r of finalists) {
      const p = checkChannel(r._fbChannel, { mode }).catch((e) => ({
        fb_status: 'Error',
        fb_detail: `FB check failed: ${e.message}`,
        photo_match: 'unavailable: FB check failed',
      }));
      fbPending.push({ channel_id: r.channel_id, promise: p });
    }
  }

  progress(100);
  const results = finalists.map((r) => {
    const { _fbChannel, ...pub } = r;
    return pub;
  });
  return { results, unitsCost: units, fbPending };
}

module.exports = { run, probe };
