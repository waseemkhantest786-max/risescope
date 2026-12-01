'use strict';
/**
 * RiseScope — Electron desktop wrapper.
 *
 * Thin shell around the SAME web app that `npm start` runs from the project
 * root: on launch it starts the backend on a free local port (starting at
 * 3000), waits for /api/status to answer, then opens a window at that local
 * URL. Same backend, same login/licence — no separate auth, no auto-updater,
 * no extra features.
 *
 * How the backend runs:
 * - Dev (`npm start` in electron/): spawns `node ../server.js` as a child
 *   process (cwd = project root), so the server behaves exactly like
 *   `npm start` from the root.
 * - Packaged app (app.isPackaged): requires `./server.js` in-process,
 *   because a packaged app ships no standalone `node` binary. The Windows
 *   package (built by scripts/build-win.js) stages server.js + lib/ +
 *   routes/ + engine/ + public/ + node_modules/ next to main.js.
 *
 * No secrets, API keys or passwords anywhere in this file.
 */

const { app, BrowserWindow, dialog, Menu } = require('electron');
const { spawn } = require('node:child_process');
const http = require('node:http');
const net = require('node:net');
const path = require('node:path');
const fs = require('node:fs');

const APP_DIR = path.join(__dirname, '..'); // project root: ~/workspace/risescope/
const WINDOW_TITLE = 'RiseScope — Find rising creators';
const START_PORT = 3000;
const MAX_PORT = 3100;
const STATUS_TIMEOUT_MS = 30_000;
const STATUS_POLL_MS = 250;

let mainWindow = null;
let serverChild = null; // child process in dev mode; null in packaged mode
let serverInProcess = false; // true when the backend runs inside this process
let serverPort = null;
let shuttingDown = false;

// Single instance: a second launch focuses the existing window.
const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (mainWindow) {
      if (mainWindow.isMinimized()) mainWindow.restore();
      mainWindow.focus();
    }
  });
}

function serverEntryPath() {
  // Packaged: server.js sits next to main.js inside resources/app.
  // Dev: server.js is one level up, at the project root.
  return app.isPackaged
    ? path.join(__dirname, 'server.js')
    : path.join(APP_DIR, 'server.js');
}

function serverCwd() {
  return app.isPackaged ? __dirname : APP_DIR;
}

function findFreePort(start, max) {
  return new Promise((resolve, reject) => {
    let port = start;
    const tryPort = () => {
      if (port > max) {
        reject(new Error(`No free port found between ${start} and ${max}`));
        return;
      }
      const probe = net.createServer();
      probe.once('error', (err) => {
        if (err.code === 'EADDRINUSE') {
          port += 1;
          tryPort();
        } else {
          reject(err);
        }
      });
      probe.once('listening', () => {
        probe.close(() => resolve(port));
      });
      probe.listen(port, '127.0.0.1');
    };
    tryPort();
  });
}

function startServer(port) {
  const entry = serverEntryPath();
  if (!fs.existsSync(entry)) {
    return Promise.reject(
      new Error(`Backend not found: ${entry} does not exist yet.`)
    );
  }

  if (app.isPackaged) {
    // No standalone node binary ships in the package: run in-process.
    try {
      process.env.PORT = String(port);
      require(entry);
      serverInProcess = true;
      console.log('[risescope] backend running in-process');
      return Promise.resolve();
    } catch (err) {
      return Promise.reject(new Error(`Failed to start backend: ${err.message}`));
    }
  }

  return new Promise((resolve, reject) => {
    const child = spawn('node', [entry], {
      cwd: serverCwd(),
      env: { ...process.env, PORT: String(port) },
      stdio: 'inherit',
    });
    serverChild = child;
    child.once('error', (err) => {
      serverChild = null;
      reject(new Error(`Failed to start backend: ${err.message}`));
    });
    child.once('exit', (code, signal) => {
      serverChild = null;
      if (!shuttingDown) {
        console.error(`[risescope] backend exited unexpectedly (code ${code ?? '?'}, signal ${signal ?? 'none'})`);
        dialog.showErrorBox(
          'RiseScope backend stopped',
          `The RiseScope server exited unexpectedly (code ${code ?? '?'}` +
            `${signal ? `, signal ${signal}` : ''}).\n\nPlease restart RiseScope.`
        );
        app.quit();
      }
    });
    resolve(child);
  });
}

function waitForStatus(port) {
  const deadline = Date.now() + STATUS_TIMEOUT_MS;
  return new Promise((resolve, reject) => {
    const poll = () => {
      const req = http.get(
        { host: '127.0.0.1', port, path: '/api/status', timeout: 2000 },
        (res) => {
          res.resume();
          if (res.statusCode >= 200 && res.statusCode < 500) {
            resolve();
          } else if (Date.now() < deadline) {
            setTimeout(poll, STATUS_POLL_MS);
          } else {
            reject(new Error(`/api/status never answered OK (last status ${res.statusCode})`));
          }
        }
      );
      req.on('timeout', () => req.destroy(new Error('status request timed out')));
      req.on('error', () => {
        // In dev mode the backend is a child process: if it died, stop polling.
        if (!app.isPackaged && serverChild === null && !serverInProcess) {
          reject(new Error('Backend exited before it became ready.'));
        } else if (Date.now() < deadline) {
          setTimeout(poll, STATUS_POLL_MS);
        } else {
          reject(new Error(`/api/status did not answer within ${STATUS_TIMEOUT_MS / 1000}s`));
        }
      });
    };
    poll();
  });
}

function stopServer() {
  shuttingDown = true;
  if (serverChild) {
    const child = serverChild;
    serverChild = null;
    try {
      if (process.platform === 'win32') {
        child.kill();
      } else {
        child.kill('SIGTERM');
        // Hard kill if it ignores SIGTERM.
        setTimeout(() => {
          try { child.kill('SIGKILL'); } catch { /* already gone */ }
        }, 3000).unref();
      }
    } catch { /* already gone */ }
  }
  // In-process backend (packaged mode) dies with this process; nothing to kill.
}

function createWindow(port) {
  const iconPath = path.join(__dirname, 'assets', 'icon.png');
  mainWindow = new BrowserWindow({
    width: 1280,
    height: 860,
    minWidth: 1024,
    minHeight: 700,
    title: WINDOW_TITLE,
    icon: fs.existsSync(iconPath) ? iconPath : undefined,
    show: false,
    webPreferences: {
      nodeIntegration: false,
      contextIsolation: true,
    },
  });

  mainWindow.once('ready-to-show', () => mainWindow.show());
  mainWindow.webContents.on('did-finish-load', () => {
    console.log(`[risescope] window loaded: http://127.0.0.1:${port}/`);
  });

  mainWindow.on('closed', () => {
    mainWindow = null;
    stopServer();
    app.quit();
  });

  mainWindow.loadURL(`http://127.0.0.1:${port}/`);
}

app.on('before-quit', () => {
  stopServer();
});

app.on('window-all-closed', () => {
  // Quit on every platform once the only window is gone (server is local-only).
  stopServer();
  if (process.platform !== 'darwin') app.quit();
});

app.whenReady().then(async () => {
  // Second instance: quit without starting anything (the lock check above
  // already called app.quit(); this guard closes the race where whenReady
  // fires before the quit takes effect).
  if (!gotLock) return;

  // No menu bar clutter.
  Menu.setApplicationMenu(null);

  try {
    serverPort = await findFreePort(START_PORT, MAX_PORT);
    console.log(`[risescope] using local port ${serverPort}`);
    await startServer(serverPort);
    await waitForStatus(serverPort);
    console.log('[risescope] backend ready, opening window');
    createWindow(serverPort);
  } catch (err) {
    console.error(`[risescope] startup failed: ${err.message}`);
    stopServer();
    dialog.showErrorBox('RiseScope failed to start', err.message);
    app.quit();
  }
});
