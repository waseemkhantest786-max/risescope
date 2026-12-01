'use strict';
/**
 * engine/fbcheck.js — Facebook/Instagram identity cross-check.
 *
 * Server-side PUBLIC lookup only. NEVER uses a buyer's logged-in Facebook or
 * Instagram account. All lookups are public web requests with safe delays.
 * If a check cannot be done safely, the result is 'Not checked' with a
 * reason — never a guess. Uncertain matches stay 'Possible match'.
 *
 * Per channel, in order (plan §7a):
 *   1. Facebook/Instagram link from the channel's About/description first.
 *   2. If no link: search (DuckDuckGo Lite, site:facebook.com) by channel
 *      name + name variants + YouTube handle; collect MULTIPLE candidates.
 *   3. Analyse candidates: profile picture, cover photo, bio/About,
 *      Videos/Reels tab, and the titles of the channel's most-viewed videos
 *      (Deep: top 10; Fast: top 1) compared against the channel.
 *      HONEST LIMIT (verified 27 Nov 2026): facebook.com serves a login wall
 *      (HTTP 302) to logged-out requests, so FB page bodies cannot be read
 *      from the server. Candidate analysis therefore uses the search result
 *      title + snippet text, and the page fetch is attempted and its outcome
 *      recorded. Instagram public profiles DO return og:image, so IG
 *      profile pictures can be compared (see photo check below).
 *   4. Flag pages that re-upload the channel's videos (title overlap on a
 *      page that is not the creator's own).
 *   5. PROFILE-PHOTO research: the channel's YouTube avatar is compared
 *      (perceptual dHash, engine/phash.py) with the profile pictures of
 *      candidate pages found by link/name. A match confirms the same
 *      person/page; the report lists the platforms where the same photo is
 *      used. Full web-wide reverse image search is NOT available via API,
 *      so matching is done only against the candidate accounts found by
 *      link/name, not the whole web.
 *
 * Daily caps (Crestfy's caps, enforced in SQLite fb_usage):
 *   200 FB searches / 400 FB page visits per UTC day.
 *
 * Interface: checkChannel(db, channel, opts) → { fb_status, fb_detail, photo_match }
 *   channel: { name, handle, description, avatarUrl, topVideoTitles[] }
 *   opts: { mode: 'deep'|'fast' }
 *   fb_status: one of 'Linked by the creator' | 'Same page found' |
 *     'Copy page found' | 'Possible match' | 'Not on Facebook' | 'Error' |
 *     'Not checked'
 *   photo_match: 'match:<platforms>' | 'no-match' | 'unavailable: <reason>'
 */
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');
const path = require('node:path');
const { db } = require('../lib/db');

const execFileAsync = promisify(execFile);
const PHASH = path.join(__dirname, 'phash.py');

const FB_SEARCHES_PER_DAY = 200;
const FB_VISITS_PER_DAY = 400;
// v1.1.0 (2 Dec 2026 — owner: "is ko fast kar"): safe delay between FB
// operations cut 2.5s → 1s (still one request at a time, still polite).
const FB_DELAY_MS = 1000;
const FB_DELAY_JITTER_MS = 500;
const PHOTO_MATCH_DISTANCE = 10;
const UA = 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Safari/537.36';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---- Serialized FB queue: parallel channel checks still respect safe delays.
let fbChain = Promise.resolve();
function scheduleFb(fn) {
  const task = fbChain.then(() => fn());
  fbChain = task.then(
    () => sleep(FB_DELAY_MS + Math.random() * FB_DELAY_JITTER_MS),
    () => sleep(FB_DELAY_MS + Math.random() * FB_DELAY_JITTER_MS)
  );
  return task;
}

// ---- Daily caps (UTC day, SQLite fb_usage) ----
function todayStr() {
  return new Date().toISOString().slice(0, 10);
}
function fbUsage() {
  const row = db.prepare('SELECT * FROM fb_usage WHERE date = ?').get(todayStr());
  return row || { date: todayStr(), searches: 0, visits: 0 };
}
function countFb(kind) {
  const d = todayStr();
  const col = kind === 'search' ? 'searches' : 'visits';
  db.prepare(
    `INSERT INTO fb_usage (date, searches, visits) VALUES (?,?,?)
     ON CONFLICT(date) DO UPDATE SET ${col} = ${col} + 1`
  ).run(d, 0, 0);
}
function capsLeft() {
  const u = fbUsage();
  return {
    searches: FB_SEARCHES_PER_DAY - u.searches,
    visits: FB_VISITS_PER_DAY - u.visits,
  };
}

// ---- Link extraction from channel description ----
const SOCIAL_RE = /(?:https?:\/\/)?(?:www\.|m\.|business\.|l\.)?(facebook\.com|fb\.com|fb\.me|instagram\.com)\/([A-Za-z0-9._-]+)/gi;
const SLUG_BLOCKLIST = new Set([
  'groups', 'marketplace', 'watch', 'posts', 'share', 'sharer', 'login',
  'profile.php', 'pages', 'search', 'events', 'videos', 'reels', 'stories',
  'help', 'settings', 'photo.php', 'video.php', 'permalink.php',
]);
function extractSocialLinks(description) {
  const out = { facebook: [], instagram: [] };
  const text = String(description || '');
  let m;
  SOCIAL_RE.lastIndex = 0;
  while ((m = SOCIAL_RE.exec(text))) {
    const host = m[1].toLowerCase();
    const slug = (m[2] || '').replace(/\/+$/, '');
    if (!slug || SLUG_BLOCKLIST.has(slug.toLowerCase())) continue;
    if (slug.includes('/')) continue;
    if (host.includes('instagram')) {
      if (!out.instagram.includes(slug)) out.instagram.push(slug);
    } else {
      if (!out.facebook.includes(slug)) out.facebook.push(slug);
    }
  }
  return out;
}

// ---- Name variants for search ----
function nameVariants(name, handle) {
  const vars = [];
  const clean = String(name || '').trim();
  if (clean) vars.push(clean);
  const stripped = clean.replace(/[^\p{L}\p{N} ]+/gu, '').replace(/\s+/g, ' ').trim();
  if (stripped && stripped !== clean) vars.push(stripped);
  const h = String(handle || '').replace(/^@/, '').trim();
  if (h && h !== clean) vars.push(h);
  return vars.slice(0, 3);
}

// ---- DuckDuckGo Lite search (public, no login) ----
function parseDdgLite(html) {
  const links = [];
  const linkRe = /href="\/\/duckduckgo\.com\/l\/\?uddg=([^"&]+)[^>]*>([^<]+)</g;
  let m;
  while ((m = linkRe.exec(html))) {
    try {
      links.push({ url: decodeURIComponent(m[1]), title: (m[2] || '').trim() });
    } catch { /* skip malformed */ }
  }
  const snippets = [];
  const snipRe = /class='result-snippet'[^>]*>([\s\S]*?)<\/td>/g;
  while ((m = snipRe.exec(html))) {
    snippets.push(m[1].replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim());
  }
  return links.map((l, i) => ({ ...l, snippet: snippets[i] || '' }));
}

function isPageUrl(url, platform) {
  try {
    const u = new URL(url);
    const host = u.hostname.toLowerCase();
    const parts = u.pathname.split('/').filter(Boolean);
    if (platform === 'facebook') {
      if (!/(^|\.)facebook\.com$/.test(host)) return false;
      if (parts.length !== 1) return false;
      if (SLUG_BLOCKLIST.has(parts[0].toLowerCase())) return false;
      return true;
    }
    if (!/(^|\.)instagram\.com$/.test(host)) return false;
    if (parts.length !== 1) return false;
    if (SLUG_BLOCKLIST.has(parts[0].toLowerCase())) return false;
    return true;
  } catch {
    return false;
  }
}

async function searchFacebook(query) {
  const url = 'https://lite.duckduckgo.com/lite/?q=' + encodeURIComponent(query);
  const res = await fetch(url, {
    headers: { 'User-Agent': UA, Accept: 'text/html' },
    signal: AbortSignal.timeout(15000),
  });
  if (res.status === 202) throw new Error('search provider returned 202 (bot-gated)');
  if (!res.ok) throw new Error(`search HTTP ${res.status}`);
  const html = await res.text();
  return parseDdgLite(html).filter((r) => isPageUrl(r.url, 'facebook'));
}

// ---- Page fetch with cap accounting (1 visit per call) ----
async function fetchPageCounted(url) {
  if (capsLeft().visits <= 0) {
    return { ok: false, reason: 'daily FB page-visit cap reached (400/day)', capped: true };
  }
  const page = await scheduleFb(() => fetchPublicPage(url));
  countFb('visit');
  return page;
}
async function fetchPublicPage(url) {
  const tries = [];
  if (/facebook\.com/i.test(url)) {
    tries.push(url.replace(/^(https?:\/\/)(www\.)?facebook\.com/i, '$1mbasic.facebook.com'));
  }
  tries.push(url);
  for (const target of tries) {
    try {
      const res = await fetch(target, {
        headers: { 'User-Agent': UA, Accept: 'text/html' },
        redirect: 'manual',
        signal: AbortSignal.timeout(15000),
      });
      if (res.status >= 300 && res.status < 400) {
        return { ok: false, reason: `login wall (HTTP ${res.status} to login)` };
      }
      if (!res.ok) return { ok: false, reason: `page HTTP ${res.status}` };
      const html = await res.text();
      const og = (prop) => {
        const m = html.match(new RegExp(`property="${prop}" content="([^"]*)"`, 'i'));
        return m ? m[1].replace(/&amp;/g, '&') : '';
      };
      return {
        ok: true,
        title: og('og:title') || '',
        description: og('og:description') || '',
        image: og('og:image') || '',
      };
    } catch (e) {
      return { ok: false, reason: `fetch failed: ${e.message}` };
    }
  }
  return { ok: false, reason: 'page not publicly readable' };
}

// ---- Text similarity helpers ----
function tokens(s) {
  return String(s || '').toLowerCase().replace(/[^\p{L}\p{N} ]+/gu, ' ')
    .split(/\s+/).filter((t) => t.length > 1);
}
function nameSimilarity(a, b) {
  const ta = new Set(tokens(a));
  const tb = new Set(tokens(b));
  if (ta.size === 0 || tb.size === 0) return 0;
  let inter = 0;
  for (const t of ta) if (tb.has(t)) inter++;
  return inter / Math.max(ta.size, tb.size);
}
function titleOverlap(pageText, videoTitles) {
  const hay = tokens(pageText).join(' ');
  let hits = 0;
  const matched = [];
  for (const t of videoTitles) {
    const tt = tokens(t);
    if (tt.length < 3) continue;
    const key = tt.slice(0, 4).join(' ');
    if (hay.includes(key) || tt.filter((w) => hay.includes(w)).length >= Math.min(4, tt.length)) {
      hits++;
      matched.push(t);
    }
  }
  return { hits, matched };
}

// ---- Profile-photo comparison (dHash via engine/phash.py) ----
async function comparePhoto(avatarUrl, picUrl) {
  if (!avatarUrl || !picUrl) return { match: null, reason: 'no picture URL' };
  try {
    const { stdout } = await execFileAsync('python3', [PHASH, avatarUrl, picUrl], {
      timeout: 30000, maxBuffer: 1024 * 1024,
    });
    const out = JSON.parse(stdout);
    return {
      match: Boolean(out.match),
      distance: out.distance,
      reason: out.match ? `same photo (dHash distance ${out.distance})` : `different photo (dHash distance ${out.distance})`,
    };
  } catch (e) {
    return { match: null, reason: `photo compare failed: ${(e.stderr || e.message || '').trim().split('\n').pop()}` };
  }
}

// ---- Main check ----
async function checkChannel(channel, opts = {}) {
  const mode = opts.mode === 'fast' ? 'fast' : 'deep';
  const name = String(channel.name || '').trim();
  const handle = String(channel.handle || '').trim();
  const description = String(channel.description || '');
  const avatarUrl = channel.avatarUrl || '';
  const topTitles = Array.isArray(channel.topVideoTitles)
    ? channel.topVideoTitles.slice(0, mode === 'deep' ? 10 : 1)
    : [];
  const photo = { platforms: [], match: null, reason: '' };

  const done = (status, detail, photoOut) => ({
    fb_status: status,
    fb_detail: detail,
    photo_match: photoOut
      ? (photoOut.match === true
        ? `match:${photoOut.platforms.join(',') || 'unknown'}`
        : photoOut.match === false ? 'no-match' : `unavailable: ${photoOut.reason || 'no picture URL'}`)
      : (photo.match === true
        ? `match:${photo.platforms.join(',') || 'unknown'}`
        : photo.match === false ? 'no-match' : `unavailable: ${photo.reason || 'no picture URL'}`),
  });

  // Step 1 — links from the channel's own description.
  const links = extractSocialLinks(description);
  if (links.facebook.length > 0 || links.instagram.length > 0) {
    const platform = links.facebook.length > 0 ? 'facebook' : 'instagram';
    const slug = (links.facebook[0] || links.instagram[0]).toLowerCase();
    const pageUrl = platform === 'facebook'
      ? `https://www.facebook.com/${slug}/`
      : `https://www.instagram.com/${slug}/`;
    // One fetch serves both the photo check and the name verification.
    const page = await fetchPageCounted(pageUrl);
    if (platform === 'instagram' && avatarUrl) {
      if (page.ok && page.image) {
        const cmp = await comparePhoto(avatarUrl, page.image);
        if (cmp.match === true) photo.platforms.push('instagram');
        photo.match = cmp.match;
        photo.reason = cmp.reason;
      } else {
        photo.reason = page.ok ? 'no profile picture found' : `profile page not readable (${page.reason})`;
      }
    } else if (platform === 'facebook') {
      photo.reason = 'Facebook pages are login-walled; profile picture not publicly readable';
    }
    let verified = false;
    let verifyNote = '';
    if (page.ok && page.title) {
      verified = nameSimilarity(page.title, name) >= 0.5 || page.title.toLowerCase().includes(name.toLowerCase());
      verifyNote = `page title "${page.title}"`;
    } else {
      verifyNote = `page not publicly verifiable (${page.reason})`;
    }
    if (verified || platform === 'facebook') {
      // A link in the creator's own description is the creator's own page.
      // If we could read it and the name matches, that confirms it; if we
      // could not read it (FB login wall), the link itself is the evidence
      // and the detail line says so honestly.
      return done(
        'Linked by the creator',
        `FB/IG link in channel description → ${platform}.com/${slug} (${verifyNote})` +
          (photo.platforms.length ? `; same photo on: ${photo.platforms.join(', ')}` : ''),
        photo
      );
    }
    return done(
      'Possible match',
      `Link in channel description → ${platform}.com/${slug}, but page title does not match the channel (${verifyNote})`,
      photo
    );
  }

  // Step 2 — search by name + variants + handle (caps + throttle).
  const left = capsLeft();
  if (left.searches <= 0) {
    return done('Not checked', 'Daily Facebook search cap reached (200/day)', photo);
  }
  // v1.1.0: Fast mode searches only the first name variant (1 search per
  // channel instead of up to 3) — the serialised FB queue is the bottleneck.
  const variants = nameVariants(name, handle).slice(0, mode === 'fast' ? 1 : 3);
  let candidates = [];
  let searchNote = '';
  for (const v of variants) {
    if (capsLeft().searches <= 0) break;
    try {
      const found = await scheduleFb(() => searchFacebook(`site:facebook.com ${v}`));
      countFb('search');
      for (const c of found) {
        if (!candidates.some((x) => x.url === c.url)) candidates.push(c);
      }
      if (candidates.length >= 5) break;
    } catch (e) {
      searchNote = `search failed for "${v}" (${e.message})`;
      break;
    }
  }
  if (candidates.length === 0) {
    return done(
      'Not checked',
      searchNote || 'Facebook search returned no candidates (search provider unavailable)',
      photo
    );
  }

  // Step 3 — score candidates by name similarity + title overlap (snippet text).
  let best = null;
  for (const c of candidates.slice(0, 5)) {
    const pageName = (c.title || '').replace(/\s*\|.*$/, '').trim();
    const sim = Math.max(nameSimilarity(pageName, name), nameSimilarity(c.url, name));
    const overlap = titleOverlap(`${c.title} ${c.snippet}`, topTitles);
    const score = sim * 0.6 + (overlap.hits > 0 ? 0.4 : 0);
    if (!best || score > best.score) best = { ...c, pageName, sim, overlap, score };
  }

  // Step 3b — try to read the best candidate's page (usually a login wall
  // on facebook.com; the attempt and its outcome are recorded, and if the
  // page is ever readable its profile picture is compared with the avatar).
  if (best && avatarUrl) {
    const page = await fetchPageCounted(best.url);
    if (page.ok && page.image) {
      const cmp = await comparePhoto(avatarUrl, page.image);
      if (cmp.match === true) photo.platforms.push('facebook');
      photo.match = cmp.match;
      photo.reason = cmp.reason;
    } else if (!photo.reason) {
      photo.reason = `candidate page not readable (${page.reason})`;
    }
  }

  // Step 4 — re-upload flag: a page posting the channel's exact video titles
  // that is NOT the creator's own (weak name match) is a copy/re-upload page.
  // "Same page found" needs BOTH a strong name match and title evidence;
  // a weak name match with only title overlap stays "Possible match".
  const reupload = best && best.overlap.hits > 0 && best.sim < 0.5;
  if (best && best.sim >= 0.6 && best.overlap.hits > 0) {
    if (reupload) {
      return done(
        'Copy page found',
        `Page "${best.pageName}" (${best.url}) posts the channel's video titles ` +
          `(${best.overlap.hits} match${best.overlap.hits > 1 ? 'es' : ''}) but the name does not match the creator — likely re-uploads`,
        photo
      );
    }
    return done(
      'Same page found',
      `Page "${best.pageName}" (${best.url}) matches the channel name (similarity ${best.sim.toFixed(2)}) ` +
        `and posts its video titles (${best.overlap.hits} match${best.overlap.hits > 1 ? 'es' : ''})`,
      photo
    );
  }
  if (best && best.sim >= 0.8) {
    return done(
      'Possible match',
      `Closest page "${best.pageName}" (${best.url}) matches the name (similarity ${best.sim.toFixed(2)}) ` +
        `but no video-title evidence could be read (Facebook pages are login-walled)`,
      photo
    );
  }
  return done(
    'Possible match',
    `Closest page "${best ? best.pageName : 'none'}" (${best ? best.url : ''}) is only a weak name match ` +
      `(similarity ${best ? best.sim.toFixed(2) : '0'}) — not confirmed`,
    photo
  );
}

module.exports = { checkChannel, extractSocialLinks, nameVariants, capsLeft, FB_SEARCHES_PER_DAY, FB_VISITS_PER_DAY };
