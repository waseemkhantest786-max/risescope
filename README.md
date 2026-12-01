# RiseScope

Find rising small YouTube creators in a niche. One Node.js + Express backend
with SQLite serves the web frontend and the Electron desktop app.

## Run

```bash
npm install
npm start          # PORT env, default 3000
```

## Demo licence (seeded on first run — no admin needed to try the app)

```
DEMO-2026-RISE-SCOPE
```

Plan: Pro, 100,000 units/month, 2 devices, never expires. Activate it via
`POST /api/auth/activate` with `{ "key": "DEMO-2026-RISE-SCOPE", "device_id": "…", "device_label": "…" }`.

## Engines

- **demo** (default): deterministic fake data, same topic → same channels.
- **youtube**: set `YOUTUBE_API_KEY` before starting the server; the real
  YouTube Data API v3 engine is used instead. `GET /api/status` reports which
  engine is active.

## Admin

First admin is created once via `POST /api/admin/setup {username, password}` —
it only works while zero admin users exist. No admin account is seeded.
