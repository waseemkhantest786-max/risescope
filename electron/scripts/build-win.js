'use strict';
/**
 * Build the Windows (win32 x64) RiseScope package.
 *
 * electron-packager only packages the directory it is pointed at, so this
 * script first stages a self-contained app directory:
 *
 *   build-tmp/
 *     main.js, package.json, assets/      <- this electron/ wrapper
 *     server.js, lib/, routes/, engine/,  <- the backend (project root)
 *     public/, node_modules/              <- (node_modules only if it exists)
 *
 * Then it runs electron-packager on build-tmp. In the packaged app,
 * main.js detects app.isPackaged and requires ./server.js in-process,
 * because a packaged app ships no standalone `node` binary.
 *
 * Icon note: setting a Windows .ico from Linux needs Wine (electron-packager
 * uses rcedit under the hood). If the icon step fails, the build retries
 * without an icon and prints a warning instead of failing.
 *
 * Usage: npm run dist   (from electron/)
 */
const fs = require('node:fs');
const path = require('node:path');
const packager = require('electron-packager');

const ELECTRON_DIR = __dirname ? path.join(__dirname, '..') : process.cwd();
const ROOT_DIR = path.join(ELECTRON_DIR, '..');
const STAGE_DIR = path.join(ELECTRON_DIR, 'build-tmp');
const OUT_DIR = path.join(ELECTRON_DIR, 'dist');
const ICON = path.join(ELECTRON_DIR, 'assets', 'icon.ico');

function copyFile(src, dest) {
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  fs.copyFileSync(src, dest);
}

function copyDir(src, dest) {
  if (!fs.existsSync(src)) return;
  fs.cpSync(src, dest, { recursive: true });
}

function stage() {
  fs.rmSync(STAGE_DIR, { recursive: true, force: true });
  fs.rmSync(OUT_DIR, { recursive: true, force: true });

  // Wrapper files.
  copyFile(path.join(ELECTRON_DIR, 'main.js'), path.join(STAGE_DIR, 'main.js'));
  // Staged package.json: only the fields the packaged app needs. In
  // particular, strip devDependencies (electron, electron-packager):
  // electron-packager's version inference tries to resolve the `electron`
  // module from the staged dir, and there is no node_modules there.
  // ALSO strip version + description: on Linux without Wine,
  // electron-packager fails the whole Windows build if it derives
  // appVersion/appCopyright (rcedit) from them. The packaged app still
  // runs; version is shown in the app's About page instead.
  const pkg = JSON.parse(fs.readFileSync(path.join(ELECTRON_DIR, 'package.json'), 'utf8'));
  delete pkg.devDependencies;
  delete pkg.scripts;
  delete pkg.version;
  delete pkg.description;
  fs.mkdirSync(STAGE_DIR, { recursive: true });
  fs.writeFileSync(
    path.join(STAGE_DIR, 'package.json'),
    JSON.stringify(pkg, null, 2) + '\n'
  );
  copyDir(path.join(ELECTRON_DIR, 'assets'), path.join(STAGE_DIR, 'assets'));

  // Backend files (project root).
  const serverEntry = path.join(ROOT_DIR, 'server.js');
  if (!fs.existsSync(serverEntry)) {
    throw new Error(
      `Backend not found: ${serverEntry} does not exist yet. ` +
        'Build the backend first, then run npm run dist.'
    );
  }
  copyFile(serverEntry, path.join(STAGE_DIR, 'server.js'));
  for (const dir of ['lib', 'routes', 'engine', 'public']) {
    copyDir(path.join(ROOT_DIR, dir), path.join(STAGE_DIR, dir));
  }
  // Runtime deps (express etc.). Skip silently if the backend was never
  // npm-installed; the packaged app will then fail to start and say so.
  if (fs.existsSync(path.join(ROOT_DIR, 'node_modules'))) {
    copyDir(path.join(ROOT_DIR, 'node_modules'), path.join(STAGE_DIR, 'node_modules'));
  } else {
    console.warn('[build-win] warning: ../node_modules not found — run `npm install` in the project root first.');
  }
  // Never ship local state.
  fs.rmSync(path.join(STAGE_DIR, 'data'), { recursive: true, force: true });
}

async function pack(withIcon) {
  // electron-packager resolves the Electron version from the staged dir's
  // node_modules, which we deliberately do NOT stage (devDeps only). Pass
  // the version explicitly from this project's own install instead.
  let electronVersion;
  try {
    electronVersion = require(path.join(
      ELECTRON_DIR, 'node_modules', 'electron', 'package.json'
    )).version;
  } catch {
    throw new Error(
      'Electron is not installed in electron/node_modules — run `npm install` in electron/ first.'
    );
  }
  const opts = {
    dir: STAGE_DIR,
    name: 'RiseScope',
    platform: 'win32',
    arch: 'x64',
    out: OUT_DIR,
    overwrite: true,
    electronVersion,
  };
  if (withIcon && fs.existsSync(ICON)) opts.icon = ICON;
  const paths = await packager(opts);
  return paths;
}

(async () => {
  try {
    stage();
    console.log('[build-win] staged app in build-tmp/');
    let paths;
    try {
      paths = await pack('with-icon');
    } catch (err) {
      console.warn(`[build-win] packaging with icon failed (${err.message}); retrying without icon...`);
      paths = await pack('without-icon');
      console.warn('[build-win] built WITHOUT the app icon (Windows icons need Wine when built on Linux).');
    }
    console.log('[build-win] done:');
    for (const p of paths) console.log(`  ${p}`);
  } catch (err) {
    console.error(`[build-win] FAILED: ${err.message}`);
    process.exit(1);
  }
})();
