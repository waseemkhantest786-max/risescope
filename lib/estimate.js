'use strict';
/**
 * lib/estimate.js — Keyword variants + unit estimate.
 * Must match Crestfy's demo numbers: topic "camping", 5 keywords, count 5,
 * deep, FB on → 500 + 40 + 35 = 575 (min 500, max 753).
 */

function keywordVariants(topic, extraKeywords) {
  const t = String(topic || '').trim().toLowerCase();
  if (!t) return [];
  if (typeof extraKeywords === 'string' && extraKeywords.trim()) {
    const extras = extraKeywords.split(',').map((s) => s.trim().toLowerCase())
      .filter(Boolean).slice(0, 5);
    return [t, ...extras].slice(0, 6);
  }
  if (Array.isArray(extraKeywords) && extraKeywords.length) {
    const extras = extraKeywords.map((s) => String(s).trim().toLowerCase())
      .filter(Boolean).slice(0, 5);
    return [t, ...extras].slice(0, 6);
  }
  // No extras: exactly 5 auto variants from the topic.
  return [t, `${t} ideas`, `${t} tutorial`, `easy ${t}`, `diy ${t}`];
}

/**
 * Body: { topic, keywords[] | extraKeywords, count, mode, checkFacebook }
 * Returns { keywords, units_min, units_max, units_estimate, base, detail, facebook }
 */
function estimateUnits(opts) {
  const topic = String(opts.topic || '').trim();
  // `keywords` (array) is an already-expanded variant list — count it as-is.
  // `extraKeywords` (string/array of raw extras) is expanded via keywordVariants.
  let keywords;
  if (Array.isArray(opts.keywords) && opts.keywords.length) {
    keywords = opts.keywords.map((s) => String(s).trim().toLowerCase())
      .filter(Boolean).length;
  } else {
    keywords = keywordVariants(topic, opts.extraKeywords).length;
  }
  const count = Number(opts.count) || 10;
  const mode = opts.mode === 'fast' ? 'fast' : 'deep';
  const checkFacebook = opts.checkFacebook !== false;

  const base = keywords * 100;
  const detailPer = mode === 'deep' ? 8 : 4;
  const detail = count * detailPer;
  const fbPer = mode === 'deep' ? 7 : 3;
  const facebook = checkFacebook ? count * fbPer : 0;

  const unitsEstimate = base + detail + facebook;
  return {
    keywords,
    units_min: Math.round(unitsEstimate * 0.87),
    units_max: Math.round(unitsEstimate * 1.31),
    units_estimate: unitsEstimate,
    base,
    detail,
    facebook,
  };
}

module.exports = { keywordVariants, estimateUnits };
