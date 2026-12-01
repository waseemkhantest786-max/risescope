# RiseScope — Desktop app (Electron wrapper)

Thin Electron wrapper around the **same** RiseScope web app that runs from the
project root. It does not contain its own backend, login, or licence logic:
on launch it starts the backend on a free local port (starting at 3000),
waits for `http://127.0.0.1:<port>/api/status` to answer, then opens a
1280×860 window at that local URL. Closing the window stops the server. A
second launch focuses the existing window instead of starting another copy.

## Run (development)

```bash
cd electron
npm install
npm start
```

Requires the backend to exist at `../server.js` (built by the backend piece).
In dev mode the wrapper spawns `node ../server.js` as a child process, so the
server behaves exactly like `npm start` from the project root. Log in with
the same licence key as the web app.

## Build a Windows package

```bash
cd electron
npm run dist
```

This runs `scripts/build-win.js`, which stages a self-contained app
directory (`electron/build-tmp/`: wrapper + `server.js`, `lib/`, `routes/`,
`engine/`, `public/`, `node_modules/` from the project root) and packages it
for `win32 x64` into `electron/dist/RiseScope-win32-x64/`. The packaged app
has no standalone `node` binary, so in packaged mode `main.js` requires
`./server.js` in-process instead of spawning it.

Notes:

- Run `npm install` in the **project root** first, so `node_modules/`
  (express, …) is staged into the package.
- Setting the Windows `.ico` from Linux needs Wine. If the icon step fails,
  the build retries without an icon and prints a warning instead of failing.
- If `npm run dist` fails in a Linux environment, report the exact error —
  the app itself still runs fine with `npm start` on any platform.

## Files

- `main.js` — app entry: free-port pick, backend start (spawn in dev,
  in-process when packaged), readiness wait, window, single-instance
  handling, shutdown.
- `scripts/build-win.js` — Windows packaging: stage + electron-packager.
- `package.json` — `start` / `dist` scripts; devDependencies `electron` and
  `electron-packager` only.
- `assets/icon.png` / `assets/icon.ico` — app icon (dark navy scope mark,
  green accent, matching the web app's dark theme).
