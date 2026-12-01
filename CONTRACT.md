# RiseScope — Build Contract (read this before writing any code)

One system, two doors: a single Node.js + Express backend with SQLite serves a plain
HTML/CSS/JS frontend (no build step, no framework). The Electron desktop app wraps the
SAME web app. Never build a second product.

Project dir: `~/workspace/risescope/`. Server entry: `server.js`. Run: `npm start` (port
from `PORT` env, default 3000). DB file: `data/risescope.sqlite` (created on first run;
`data/` is git-ignored-style local state — never commit secrets into it).

## Dependencies (keep it minimal)
- `express` only for the server. No other runtime deps.
- SQLite via **Node built-in `node:sqlite`** (`require('node:sqlite')`, DatabaseSync).
  Verify it works on first run; if the import fails, implement the same interface on a
  JSON-file store in `lib/db.js` and say so in your report.
- Password hashing: `node:crypto` scrypt. Tokens: `node:crypto` random bytes.
- **No secrets in code, ever.** No API keys, no passwords, no hardcoded admin login.

## File ownership (do NOT write files owned by another piece)
- Backend: `server.js`, `package.json`, `lib/db.js`, `lib/auth.js`, `lib/score.js`,
  `lib/estimate.js`, `routes/research.js`, `routes/dashboard.js`, `engine/demo.js`,
  `engine/youtube.js`, `engine/index.js`.
- Licence/Admin: `lib/licences.js`, `routes/licences.js`, `routes/admin.js`,
  `public/admin.html`, `public/assets/admin.js`, `lib/seed.js` (plans seed only).
- Frontend: `public/index.html` (landing+pricing), `public/login.html`,
  `public/app.html` (dashboard shell), `public/research.html`, `public/jobs.html`,
  `public/results.html`, `public/licence.html`, `public/assets/app.js`,
  `public/assets/style.css`.
- Electron: everything under `electron/` only.

## Database schema (SQLite, create in `lib/db.js`, idempotent)
```sql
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
```
Seed plans on first run (only if `plans` is empty): starter (Starter, 1500 PKR,
30000 units/mo, max 10 channels, monthly), pro (Pro, 3000 PKR, 100000 units/mo,
max 30 channels, monthly), lifetime (Lifetime Pro, 15000 PKR, 100000 units/mo,
max 30 channels, lifetime). Seed ONE demo licence so the app can be exercised
end-to-end without admin: key `DEMO-2026-RISE-SCOPE`, plan pro, status active,
units_monthly 100000, device_limit 2, expires_at NULL (lifetime). Print the demo
key in the server startup log AND in README.md. Never seed a real admin account.

## Auth
- Buyer: `POST /api/auth/activate {key, device_id, device_label}` → sets HttpOnly
  cookie `rs_session` (token) and returns `{ok, licence:{plan, units_left, expires_at}}`.
  Activation enforces (in this order): key exists → status active (suspended/revoked
  give a clear message) → not expired → device count < device_limit for a NEW
  device_id (a known device_id re-activates freely). Errors are plain English,
  e.g. `LICENCE_SUSPENDED`, `LICENCE_EXPIRED`, `DEVICE_LIMIT_REACHED`.
- `GET /api/auth/me` → current licence summary or 401. `POST /api/auth/logout`.
- Admin: `POST /api/admin/setup {username, password}` — allowed ONLY when zero
  admin_users exist, then it stops working. `POST /api/admin/login` → cookie
  `rs_admin`. `POST /api/admin/logout`. `POST /api/admin/change-password`.
- Buyer middleware reads `rs_session`, loads licence, rejects suspended/revoked/
  expired with 403 + a plain message. Admin middleware reads `rs_admin`.

## API (all JSON unless noted; buyer routes need buyer auth, admin routes admin auth)
| Method & path | Who | Purpose |
|---|---|---|
| GET /api/plans | public | Active plans (id, name, price_pkr, units_monthly, max_channels, billing) |
| POST /api/estimate | buyer | Body: `{topic, keywords[], count, mode, checkFacebook}` → `{keywords, units_min, units_max, units_estimate, units_left}` — see Estimate rule below |
| POST /api/research | buyer | Body: full form (see Research form below). Validates balance ≥ units_max else 402 `{error:'INSUFFICIENT_UNITS', units_left, units_needed}`. Creates job, runs engine async, deducts units only when job finishes OK. Returns `{job_id}` |
| GET /api/jobs | buyer | Own jobs, newest first (id, topic, status, progress, channels_found, units_cost, created_at) |
| GET /api/jobs/:id | buyer | Job + its params |
| GET /api/jobs/:id/results | buyer | Results rows sorted by score desc |
| GET /api/jobs/:id/export | buyer | CSV download of the job's results |
| GET /api/dashboard | buyer | `{totals:{channels_researched, fb_found, fb_not_found}, usage:{units_used, units_monthly, units_left}, best:[{name, handle, subs, posts_per_week, score}], recent_jobs:[...]}` — buyer-scoped |
| GET /api/me/usage | buyer | Usage history (usage_log rows, newest first, limit 50) |
| GET /api/admin/licences | admin | All licences + plan name |
| POST /api/admin/licences | admin | Body `{buyer_name, buyer_contact, plan_id, device_limit?, expires_in?}` where expires_in is `30d|90d|160d|lifetime` (owner's exact durations, 27 Nov 2026). Generates a key `XXXX-XXXX-XXXX-XXXX` (A–Z, 2–9, no confusing 0/O/1/I). Returns the new licence incl. the key (shown ONCE) |
| PATCH /api/admin/licences/:key | admin | `{status?, expires_at?, units_monthly?, device_limit?, note?}` |
| GET /api/admin/stats | admin | `{licences_total, licences_active, units_used_this_month, jobs_total, revenue_pkr}` — revenue = sum of plan prices of non-revoked licences (labelled as an estimate) |
| GET /api/admin/plans | admin | All plans. POST /api/admin/plans — create/update a plan |

## Research form fields (frontend must send all of these)
topic (string, required), extraKeywords (string, comma-separated, optional),
minSubs (number, ≥300, default 1000), maxSubs (number, default 50000),
postedDays (number, default 30), country (string, default "" = any country),
keepNoCountry (boolean, default false), language (string, default "" = any),
count (5|10|15|20|25|30, default 10; 20/25/30 are Fast-only),
videoType (any|shorts|long, default any), mode (deep|fast, default deep),
checkFacebook (boolean, default true).

## Keyword variants (used by estimate + engine)
If extraKeywords is empty, auto-generate exactly 5 variants from the topic:
`[topic, topic+" ideas", topic+" tutorial", "easy "+topic, "diy "+topic]`
(lower-cased, trimmed). If extraKeywords is given, use those (max 5) plus the topic
itself as the first keyword.

## Estimate rule (must match Crestfy's demo numbers)
- keywords = number of keyword variants (usually 5)
- base = keywords × 100
- per-channel detail: deep 8, fast 4 → count × that
- facebook: if checkFacebook, count × (deep 7, fast 3)
- units_estimate = base + detail + facebook
- units_min = round(units_estimate × 0.87), units_max = round(units_estimate × 1.31)
- Check: topic "camping", 5 keywords, count 5, deep, FB on → 500+40+35 = 575
  (min 500, max 753) — Crestfy showed ≈578, range 500–755. Close enough; do not
  tune further.

## Quality score (lib/score.js — shared by demo + YouTube engines)
Input: `{posts14d, postsPerWeek, subs, growth30d, avgViews, subsGrowthRate?, lastVideoAgeDays, likesRate}`.
- Consistency (max 30): `min(30, posts14d / 10 × 30)`; if postsPerWeek > 35, cap at 15
  (spam guard — the Crestfy bug where 43 posts/week scored 100).
- Velocity (max 30): growthRate = growth30d / max(subs,1); `min(30, growthRate / 0.20 × 30)`.
- Engagement (max 25): ratio = avgViews / max(subs,1); `min(25, ratio / 1.0 × 25)`,
  then + up to 2 bonus if likesRate ≥ 0.05, capped at 25 total.
- Freshness (max 15): age ≤3d → 15; ≤7d → 8; ≤14d → 3; else 0.
- total = round(consistency + velocity + engagement + freshness), 0–100.
Return `{consistency, velocity, engagement, freshness, total}` (integers).

## Daily-creator gate (engine must apply it)
Keep a channel only if: posts14d ≥ 10, lastVideoAgeDays ≤ 3, typical new video
(avgViews) ≥ 500, subs within [minSubs, maxSubs], country matches (or keepNoCountry
and country is empty), videoType matches (shorts-heavy vs long).

## Demo engine (engine/demo.js) — the ONLY engine active without an API key
- Deterministic: seed a PRNG from the topic string so the same topic always gives
  the same channels.
- Generate a pool of ~40 candidate channels with realistic names/handles per topic
  (e.g. topic "camping" → "Campfire Tales", "Wild Camp Co"...), subs spread across
  the requested range, posts_14d 0–50, avgViews, growth30d, lastVideoAgeDays,
  country from a list incl. Pakistan/US/India/UK, language en/ur/..., shorts-heavy flag.
- Apply the gate + filters, score each survivor, sort by score desc, keep top `count`.
- FB status: if checkFacebook is false → "Not checked" for all. If true, assign
  plausibly: ~5% "Same page found", ~3% "Copy page found", ~25% "Possible match",
  ~45% "Not on FB", rest "Not checked". Never "Linked by the creator" in demo.
- Simulate a real job: progress steps with small delays (search 0–20%, filter
  20–45%, gate 45–65%, score 65–85%, facebook 85–100% if enabled else jump),
  total ~6–10s, updating the job row's progress + status, then insert results.
- Mark every demo result clearly: results rows get `source: 'demo'` in the API
  response (extra field, not a DB column) and the Results page shows a "Demo data"
  badge until the YouTube engine is live.

## YouTube engine (engine/youtube.js) — SEPARATE module, inactive without a key
- Activated ONLY when `process.env.YOUTUBE_API_KEY` is set (non-empty). `engine/index.js`
  picks youtube engine if key present, else demo engine. Log which engine is active
  at server startup.
- Real implementation against YouTube Data API v3: search.list (100 units per
  keyword) → channels.list → playlistItems/videos.list for recent videos → apply
  the same gate + the same lib/score.js → same result shape as demo.
- Quota accounting: count real API units spent per job and store in jobs.units_cost.
- No key anywhere in code or files. If the key is invalid, the job fails with a
  plain error, never a crash.

## Frontend rules
- Dark theme like Crestfy: near-black background (#0f172a-ish), dark panels,
  green accent (#22c55e) for primary buttons, white text. Clean, one-column forms.
- Every page shows the RiseScope name + a "Demo data" badge while the demo engine
  is active (backend exposes GET /api/status → `{engine:'demo'|'youtube', version}`).
- Forms validate before submit (topic required; minSubs ≥ 300; minSubs ≤ maxSubs;
  count 20/25/30 forces mode=fast).
- Results table is sortable by clicking column headers; score cell expands to show
  the 4 components. Export button downloads the CSV.
- Admin panel: licence table (key, buyer, plan, status, units used/left, expiry,
  devices) + create-licence form + Block/Unblock buttons (Block = status suspended;
  Unblock = status active; both take effect immediately) + plans list + stats cards.
- No external CDNs, no frameworks. Vanilla JS + fetch. All pages must work when
  served by the Express static middleware from `public/`.

## Electron (separate piece, `electron/` only)
- `electron/package.json` + `main.js`: starts the backend (spawns `node ../server.js`
  with `PORT` set to a free local port, or requires it in-process) and opens a
  BrowserWindow (1280×860) at that local URL. Same login/licence — no separate auth.
- `npm start` in `electron/` runs it in dev. `npm run dist` builds a Windows
  (win32 x64) package with electron-packager if available; if packaging fails in
  this Linux environment, report it plainly with the exact error — do not fake it.

## Testing rule (every piece)
Start the server, exercise the real endpoints with curl (activate demo licence,
estimate, run a research, poll the job, fetch results, export CSV, create/revoke
a licence via admin), and open the pages. Never report something as working
unless you ran it. If a piece cannot be built properly, say so plainly.
