// Checks an app that build-inside.mjs made: node scripts/check-inside.mjs <Appliance.app>
// With the app from the disk image of the same version as a second path, and the
// team that has signed both, it also checks that macOS takes the two for the same app:
//   node scripts/check-inside.mjs <Appliance.app> <the other Appliance.app> <team>
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { accessSync, constants, readFileSync, readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import { isMachO } from './macos-signing.mjs';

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

/** The programs of the app from the inside out: who they say they are, and all entitlements that they have. */
export const PROGRAMS = [
  // Without this right Bun can't compile while it runs, and packaging a project takes two to four times as long.
  { path: 'Contents/MacOS/appliance', id: 'appliance', rights: ['com.apple.security.cs.allow-jit'] },
  { path: 'Contents/MacOS/appliance-credhelper', id: 'appliance-credhelper', rights: [] },
  {
    path: 'Contents/Resources/vm-bin/appliance-vm',
    id: 'appliance-vm',
    rights: ['com.apple.security.virtualization'],
  },
  // The app, which is signed together with its main program.
  { path: '', id: 'sh.appliance.desktop', rights: [] },
];
/** In the ordinary app Tauri signs the command, without that right. */
const ORDINARY = PROGRAMS.map((program) => (program.id === 'appliance' ? { ...program, rights: [] } : program));
const MAIN = 'Contents/MacOS/appliance-desktop';

/** What a program says. codesign says some of it as if it were an error. */
const read = (command, ...options) => {
  const { status, stdout, stderr } = spawnSync(command, options, { encoding: 'utf8' });
  assert.equal(status, 0, `${command} ${options.join(' ')}: ${stderr}`);
  return options[0] === '-dv' ? stderr : stdout;
};
const infoOf = (app) => JSON.parse(read('plutil', '-convert', 'json', '-o', '-', join(app, 'Contents/Info.plist')));

const requirementOf = (id, team) =>
  new RegExp(`^designated => identifier "?${id}"? and anchor apple generic and .* = "?${team}"?\\s*$`);

/** What codesign says of a program with these rights, in the newer and the older form. */
const entitlementsOf = (rights) =>
  rights.length
    ? [
        ['[Dict]', ...rights.flatMap((right) => [`[Key] ${right}`, '[Value]', '[Bool] true']), ''].join('\n'),
        `<plist version="1.0"><dict>${rights.map((right) => `<key>${right}</key><true/>`).join('')}</dict></plist>`,
      ]
    : ['', ''];
/** Without what is only for the eye. White space in a name or a value stays. */
const plainLines = (text) => text.replace(/^[\t ]+/gm, '');
const plainXml = (text) =>
  text
    .replace(/>\s+</g, '><')
    .trim()
    .replace(/^<\?xml[^>]*><!DOCTYPE[^>]*>/, '');

/**
 * Each program has its name, the hardened runtime, and exactly its entitlements.
 * `codesign` also succeeds when it has nothing to say, so each answer is compared
 * with what is known.
 */
export function checkPrograms(app, ask = read, programs = PROGRAMS) {
  for (const { path, id, rights } of programs) {
    const program = join(app, path);
    const say = (what) => `${program}: ${what}`;
    const signature = ask('codesign', '-dv', program);
    assert.equal(/^Identifier=(.*)$/m.exec(signature)?.[1], id, say('another identifier'));
    assert.match(signature, /flags=0x\w+\([^)]*\bruntime\b/, say('no hardened runtime'));
    // The whole answers count, not only the names in them: a right may also be there as false.
    const entitlements = (...form) => ask('codesign', '-d', '--entitlements', '-', ...form, program);
    const [newer, older] = entitlementsOf(rights);
    assert.equal(plainLines(entitlements()), newer, say('entitlements'));
    // A program may have only the newer form.
    const xml = entitlements('--xml');
    if (xml) assert.equal(plainXml(xml), older, say('entitlements in the older form'));
  }
}

/** Another program would be one that nobody signed or looked at. Returns where the known ones are. */
export function checkNoOthers(app) {
  const files = readdirSync(app, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => join(entry.parentPath, entry.name));
  const programs = PROGRAMS.map(({ path }) => join(app, path || MAIN)).sort();
  assert.deepEqual(files.filter(isMachO).sort(), programs, 'other programs than the known ones');
  return programs;
}

/** What saved keys and permissions depend on is the same as in the ordinary app. */
export function checkLike(app, ordinary, team, ask = read) {
  assert.match(team ?? '', /^[A-Z0-9]{10}$/, 'name the team that signed both');
  const info = (one) => JSON.parse(ask('plutil', '-convert', 'json', '-o', '-', join(one, 'Contents/Info.plist')));
  assert.deepEqual(differences(info(app), info(ordinary)), DIFFERENT);
  checkPrograms(app, ask);
  checkPrograms(ordinary, ask, ORDINARY);
  for (const { path, id } of PROGRAMS) {
    const requirements = [app, ordinary].map((one) => {
      const requirement = ask('codesign', '-d', '-r-', join(one, path));
      assert.match(requirement, requirementOf(id.replaceAll('.', '\\.'), team), `${join(one, path)}: requirement`);
      return requirement;
    });
    assert.equal(...requirements);
  }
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
  const programs = checkNoOthers(app);
  for (const program of programs) accessSync(program, constants.X_OK);

  const scripts = readdirSync(pages).filter((file) => file.endsWith('.js'));
  assert.ok(scripts.length, `no page in ${pages}`);
  for (const file of [join(app, MAIN), ...scripts.map((name) => join(pages, name))])
    assert.deepEqual(tracesIn(readFileSync(file)), [], `an updater is in ${file}`);
  const program = readFileSync(join(app, MAIN));
  assert.ok(program.includes(ONLY_INSIDE), 'the app also starts by itself');
  checkPrograms(app);
  execFileSync('codesign', ['--verify', '--deep', '--strict', app], { stdio: 'inherit' });
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  checkInside(process.argv[2]);
  if (process.argv[3]) checkLike(process.argv[2], process.argv[3], process.argv[4]);
  console.log('No updater, and all that the package needs.');
}
