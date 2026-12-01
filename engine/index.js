'use strict';
/**
 * engine/index.js — Picks the engine. YouTube engine ONLY when the stored
 * connector credential (custom.youtube-data-api) answers the probe; otherwise
 * the deterministic demo engine. The YouTube key is never in an env var —
 * engine/youtube.js calls the vault-surrogate helper per request.
 */
const demo = require('./demo');
const youtube = require('./youtube');

const useYoutube = youtube.probe();
const name = useYoutube ? 'youtube' : 'demo';
const engine = useYoutube ? youtube : demo;

module.exports = { name, engine, run: engine.run };
