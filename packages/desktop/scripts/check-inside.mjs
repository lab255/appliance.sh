// Checks an app that build-inside.mjs made: node scripts/check-inside.mjs <Appliance.app>
// With the ordinary app of the same version, signed by the same team, as a second
// path, it also checks that macOS takes the two for the same app.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { accessSync, constants, readFileSync, readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual } from 'node:util';

const page = join(dirname(fileURLToPath(import.meta.url)), '../dist/assets');

/** What only an app with an updater has in its program, or in its page. */
export const TRACES = ['tauri-plugin-updater', 'tauri_plugin_updater', 'plugin:updater', 'latest.json'];
/** What the app says when it is not in its package: see src-tauri/src/start.rs. */
export const ONLY_INSIDE = 'This app starts only as part of its package';
export const tracesIn = (bytes) => TRACES.filter((trace) => bytes.includes(trace));

/** The only entries of Info.plist that differ from those of the ordinary app. */
export const DIFFERENT = ['ApplianceInside', 'CFBundleDisplayName', 'CFBundleName'];
export const differences = (one, other) =>
  [...new Set([...Object.keys(one), ...Object.keys(other)])]
    .filter((key) => !isDeepStrictEqual(one[key], other[key]))
    .sort();

/** The programs of the app, and who they say they are. The package uses all but the first from inside it. */
const PROGRAMS = {
  'MacOS/appliance-desktop': 'sh.appliance.desktop',
  'MacOS/appliance': 'appliance',
  'MacOS/appliance-credhelper': 'appliance-credhelper',
  'Resources/vm-bin/appliance-vm': 'appliance-vm',
};

const read = (...command) => execFileSync(command[0], command.slice(1), { encoding: 'utf8', stdio: 'pipe' });
const infoOf = (app) => JSON.parse(read('plutil', '-convert', 'json', '-o', '-', join(app, 'Contents/Info.plist')));

/**
 * What saved keys and permissions depend on is the same as in the ordinary app.
 * `codesign` also succeeds when it has nothing to say, so each answer must have
 * what it is known to have.
 */
export function checkLike(app, ordinary, ask = read) {
  const info = (one) => JSON.parse(ask('plutil', '-convert', 'json', '-o', '-', join(one, 'Contents/Info.plist')));
  assert.deepEqual(differences(info(app), info(ordinary)), DIFFERENT);
  const teams = new Set();
  for (const [program, id] of [['', 'sh.appliance.desktop'], ...Object.entries(PROGRAMS)]) {
    const same = (...what) => {
      const [one, other] = [app, ordinary].map((path) =>
        ask('codesign', '-d', ...what, program ? join(path, 'Contents', program) : path)
      );
      assert.equal(one, other, `${program || 'the app'} differs: ${what.join(' ')}`);
      return one;
    };
    const requirement = same('-r-');
    const known = /^designated => identifier "?([\w.-]+)"? and .*certificate leaf\[subject\.OU\] = "?(\w{10})"?$/m;
    const [, name, team] = known.exec(requirement) ?? [];
    assert.equal(name, id, `no such requirement for ${program || 'the app'}: ${requirement}`);
    teams.add(team);
    const entitlements = [same('--entitlements', '-'), same('--entitlements', '-', '--xml')];
    // The only program that needs one. The others have none.
    if (id === 'appliance-vm') assert.match(entitlements[0], /com\.apple\.security\.virtualization/);
    else assert.deepEqual(entitlements, ['', ''], `${program || 'the app'} has entitlements`);
  }
  assert.equal(teams.size, 1, 'more than one team');
}

/** The page is packed inside the program, so it is looked at where it was built. */
export function checkInside(app, version, pages = page) {
  const plist = infoOf(app);
  assert.equal(plist.ApplianceInside, true, 'ApplianceInside is not in Info.plist');
  assert.equal(plist.CFBundleIdentifier, 'sh.appliance.desktop');
  assert.equal(plist.CFBundleName, 'Appliance Classic');
  assert.equal(plist.CFBundleDisplayName, 'Appliance Classic');
  assert.equal(plist.CFBundleExecutable, 'appliance-desktop');
  if (version) assert.equal(plist.CFBundleShortVersionString, version);
  assert.equal(plist.LSMinimumSystemVersion, '11.0');
  assert.ok(plist.NSAppTransportSecurity, 'the exception for appliance.localhost is not in Info.plist');
  for (const program of Object.keys(PROGRAMS)) accessSync(join(app, 'Contents', program), constants.X_OK);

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
  if (process.argv[3]) checkLike(process.argv[2], process.argv[3]);
  console.log('No updater, and all that the package needs.');
}
