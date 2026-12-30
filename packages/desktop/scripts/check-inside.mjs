// Checks an app that build-inside.mjs made: node scripts/check-inside.mjs <Appliance.app>
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { accessSync, constants, readFileSync, readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const page = join(dirname(fileURLToPath(import.meta.url)), '../dist/assets');

/** What only an app with an updater has in its program, or in its page. */
export const TRACES = ['tauri-plugin-updater', 'tauri_plugin_updater', 'plugin:updater', 'latest.json'];
/** What the app says when it is not in its package: see src-tauri/src/start.rs. */
export const ONLY_INSIDE = 'This app starts only as part of its package';
export const tracesIn = (bytes) => TRACES.filter((trace) => bytes.includes(trace));

/** The page is packed inside the program, so it is looked at where it was built. */
export function checkInside(app, version, pages = page) {
  const plist = JSON.parse(
    execFileSync('plutil', ['-convert', 'json', '-o', '-', join(app, 'Contents/Info.plist')], { encoding: 'utf8' })
  );
  assert.equal(plist.ApplianceInside, true, 'ApplianceInside is not in Info.plist');
  assert.equal(plist.CFBundleIdentifier, 'sh.appliance.desktop');
  assert.equal(plist.CFBundleExecutable, 'appliance-desktop');
  if (version) assert.equal(plist.CFBundleShortVersionString, version);
  assert.equal(plist.LSMinimumSystemVersion, '11.0');
  assert.ok(plist.NSAppTransportSecurity, 'the exception for appliance.localhost is not in Info.plist');
  // The package uses these from inside this app.
  for (const program of ['MacOS/appliance-desktop', 'MacOS/appliance', 'MacOS/appliance-credhelper'])
    accessSync(join(app, 'Contents', program), constants.X_OK);
  accessSync(join(app, 'Contents/Resources/vm-bin/appliance-vm'), constants.X_OK);

  const scripts = readdirSync(pages).filter((file) => file.endsWith('.js'));
  assert.ok(scripts.length, `no page in ${pages}`);
  for (const file of [join(app, 'Contents/MacOS/appliance-desktop'), ...scripts.map((name) => join(pages, name))])
    assert.deepEqual(tracesIn(readFileSync(file)), [], `an updater is in ${file}`);
  const program = readFileSync(join(app, 'Contents/MacOS/appliance-desktop'));
  assert.ok(program.includes(ONLY_INSIDE), 'the app also starts by itself');
  execFileSync('codesign', ['--verify', '--deep', '--strict', app], { stdio: 'inherit' });
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  checkInside(process.argv[2]);
  console.log('No updater, and all that the package needs.');
}
