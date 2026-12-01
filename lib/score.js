'use strict';
/**
 * lib/score.js — Quality score, shared by the demo + YouTube engines.
 * Input: { posts14d, postsPerWeek, subs, growth30d, avgViews,
 *          lastVideoAgeDays, likesRate }
 * Returns { consistency, velocity, engagement, freshness, total } (integers, 0–100).
 */
function scoreChannel(input) {
  const posts14d = Number(input.posts14d) || 0;
  const postsPerWeek = Number(input.postsPerWeek) || 0;
  const subs = Math.max(Number(input.subs) || 0, 1);
  const growth30d = Number(input.growth30d) || 0;
  const avgViews = Number(input.avgViews) || 0;
  const lastVideoAgeDays = Number(input.lastVideoAgeDays);
  const likesRate = Number(input.likesRate) || 0;

  // Consistency (max 30): posting cadence over the last 14 days.
  let consistency = Math.min(30, (posts14d / 10) * 30);
  if (postsPerWeek > 35) consistency = Math.min(consistency, 15); // spam guard

  // Velocity (max 30): 30-day subscriber growth relative to size.
  const growthRate = growth30d / subs;
  const velocity = Math.min(30, (growthRate / 0.20) * 30);

  // Engagement (max 25): typical views relative to subs, + likes bonus.
  const ratio = avgViews / subs;
  let engagement = Math.min(25, (ratio / 1.0) * 25);
  if (likesRate >= 0.05) engagement = Math.min(25, engagement + 2);

  // Freshness (max 15): how recently the newest video went up.
  let freshness = 0;
  if (!Number.isNaN(lastVideoAgeDays)) {
    if (lastVideoAgeDays <= 3) freshness = 15;
    else if (lastVideoAgeDays <= 7) freshness = 8;
    else if (lastVideoAgeDays <= 14) freshness = 3;
  }

  const total = Math.round(consistency + velocity + engagement + freshness);
  return {
    consistency: Math.round(consistency),
    velocity: Math.round(velocity),
    engagement: Math.round(engagement),
    freshness,
    total: Math.max(0, Math.min(100, total)),
  };
}

module.exports = { scoreChannel };
