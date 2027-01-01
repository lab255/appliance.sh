#!/usr/bin/env node
// Makes a Mac app of this package that needs nothing else installed:
//
//   node scripts/package.mjs [--build app/preview.json] [--app <Appliance.app>]
//                            [--identity <Developer ID>] [--dmg] [--or-older]
//   node scripts/package.mjs --build app/appliance.json --inside <Appliance.app>
//                            [--identity <Developer ID>] [--dmg] [--or-older]
//                            [--release <folder>]
//
// `--build`     its name, identifier, icon and update address, and whether
//               people can change Appliance itself in it
// `--app`       the released app of this version, whose `appliance`,
//               `appliance-credhelper` and `appliance-vm` go in as they are.
//               Without it, it is downloaded
// `--inside`    the earlier desktop, made to be in this app: without an updater.
//               It goes in whole, and its three programs are used from there.
//               With an identity it has to be signed by Appliance's team
// `--identity`  what to sign with. Without it the app runs on this computer
//               only. It is never looked up, so no key is used by accident
// `--release`   has Apple check the app, and leaves what people download in this
//               new or empty folder: a disk image and the archive for updates.
//               It needs an identity, and APPLE_ID, APPLE_PASSWORD and APPLE_TEAM_ID
// `--or-older`  for tests only: right after a release its app is not there yet,
//               and the newest one that is there goes in instead. With
//               `--inside`, that one may be of another version
//
// The app is left in .package/. See docs/shell-app.md.

import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { here, ready, REV, root as aluminium } from './aluminium.mjs';
import { checkOldest } from './oldest.mjs';
import { checkRights, readSignature, rightsIn } from './rights.mjs';

/** The Node that goes in: that of .nvmrc, and the checksum nodejs.org gives for it. */
const NODE = {
  version: '24.24.0',
  sha256: 'a729e07b7a04780eaf657544ab0a6d6c25a64a06f835cbc4caf50d9fe4126e14',
  // The oldest macOS it runs on.
  macos: '13.5',
};
/** Whose Developer ID the released programs carry. It can be read in each of them. */
const TEAM = 'CPSYSMAZTA';
const RELEASED =
  `anchor apple generic and certificate 1[field.1.2.840.113635.100.6.2.6] exists and ` +
  `certificate leaf[field.1.2.840.113635.100.6.1.13] exists and certificate leaf[subject.OU] = "${TEAM}"`;
/** Of the released app, which this must never be taken for. */
const TAKEN = ['sh.appliance.desktop'];
/** The licence of Aluminium at REV. */
const ALUMINIUM_LICENSE = 'e4298983195a9d433cf879cece6fedb026893a265dfa4743af48a99620d0220d';
const RELEASES = 'https://github.com/lab255/appliance.sh/releases';
/** The programs of the released app that are used, with the rights that each has there. */
const RIGHTS = {
  'MacOS/appliance': ['com.apple.security.cs.allow-jit'],
  'MacOS/appliance-credhelper': [],
  'Resources/vm-bin/appliance-vm': ['com.apple.security.virtualization'],
};
const PROGRAMS = Object.keys(RIGHTS);
const EARLIER_RIGHTS = { ...RIGHTS, 'MacOS/appliance-desktop': [] };

const fail = (why) => {
  console.error(`package: ${why}`);
  process.exit(1);
};
const run = (command, ...args) =>
  execFileSync(command, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'] });
const json = (value) => `${JSON.stringify(value, null, 2)}\n`;
const megabytes = (bytes) => `${(bytes / 1e6).toFixed(1)} MB`;

const { values: options } = parseArgs({
  options: {
    build: { type: 'string', default: join(here, 'app/preview.json') },
    app: { type: 'string' },
    inside: { type: 'string' },
    identity: { type: 'string' },
    dmg: { type: 'boolean', default: false },
    release: { type: 'string' },
    'or-older': { type: 'boolean', default: false },
  },
});
// What is checked is then also what is used: `missing/../folder` is there for some calls and not for others.
for (const each of ['app', 'inside', 'release']) if (options[each]) options[each] = resolve(options[each]);
const { version } = JSON.parse(readFileSync(join(here, 'package.json'), 'utf8'));
const build = JSON.parse(readFileSync(options.build, 'utf8'));
const { name, identifier, icon, updates, changeable, both = false } = build;
// The updater of the app before starts the program that it was itself.
const LAUNCHER = both ? 'appliance-desktop' : 'appliance-app';
/** Where the released programs are in this one. */
const RELEASED_AT = both ? 'Helpers/Appliance.app/Contents' : '';

if (process.platform !== 'darwin' || process.arch !== 'arm64') fail('this makes an app for Apple silicon, on one');
if (!['source', 'native', 'web'].every(ready)) fail('Aluminium is not here. Run: pnpm run setup');
if (!existsSync(join(here, 'node_modules/ws'))) fail('its dependencies are not here. Run: pnpm install');
if (readFileSync(join(here, '../../.nvmrc'), 'utf8').trim() !== NODE.version) fail('NODE is not the version of .nvmrc');
if (!/^[A-Za-z0-9][A-Za-z0-9 ]*$/.test(name)) fail(`“${name}” is not a name for it`);
if (!/^[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(identifier)) fail(`“${identifier}” is not an identifier`);
if (TAKEN.includes(identifier)) fail(`${identifier} is the released app’s`);
// An empty variable, for example. It is neither a real identity nor none.
if (options.identity !== undefined && !options.identity.trim()) fail('--identity is empty');
if (options['or-older'] && (options.identity || options.dmg))
  fail('--or-older is for tests: not with --identity or --dmg');
const { APPLE_ID, APPLE_PASSWORD, APPLE_TEAM_ID } = process.env;
// None of the programs started from here gets them on its own.
delete process.env.APPLE_ID;
delete process.env.APPLE_PASSWORD;
if (options.release !== undefined) {
  if (!options.release) fail('--release needs a folder');
  if (!both || changeable) fail('only the app with both desktops is released, and people can’t change that itself');
  if (!options.identity) fail('--release needs --identity');
  if (!APPLE_ID || !APPLE_PASSWORD || !APPLE_TEAM_ID)
    fail('--release needs APPLE_ID, APPLE_PASSWORD and APPLE_TEAM_ID');
  if (APPLE_TEAM_ID !== TEAM) fail('APPLE_TEAM_ID is not Appliance’s');
}
if (both !== !!options.inside) fail(both ? 'the earlier desktop goes in this one: --inside' : '--inside is for both');
if (both && options.app) fail('--app is not for both: its programs come with --inside');
if (updates) fail('it has no updater yet, so there is nothing to give an address');

const place = join(here, '.package');
const cache = join(place, 'cache');
const bundle = join(place, `${name}.app`);
const inside = (...path) => join(bundle, 'Contents', ...path);
// Before anything is made or got. Whatever goes in stays as it is: it may neither
// be deleted with the app of the last time, nor have this folder in it.
for (const from of [options.app, options.inside].filter(Boolean))
  if (isIn(place, from) || [bundle, join(place, 'dmg'), join(place, 'unpacked')].some((each) => isIn(from, each)))
    fail(`${from} is where this app is made, so that would change it`);
mkdirSync(cache, { recursive: true });
// What people download is written last, and all that is in the folder is published.
if (options.release !== undefined) {
  const folder = options.release;
  if ([place, options.inside].some((each) => isIn(folder, each)))
    fail(`${folder} is where this app or what goes into it is, so that would change it`);
  const its = lstatSync(folder, { throwIfNoEntry: false });
  if (its && (!its.isDirectory() || readdirSync(folder).length)) fail(`${folder} is not a new or an empty folder`);
}

/** Into the cache. With `optional`, nothing if it is not there. */
async function download(url, file, { sha256, optional = false } = {}) {
  const path = join(cache, file);
  const checksum = (of) => createHash('sha256').update(readFileSync(of)).digest('hex');
  // One that is damaged is got again.
  if (existsSync(path) && (!sha256 || checksum(path) === sha256)) return path;
  console.log(`Getting ${url}`);
  let answer = await fetch(url);
  // The server's own trouble is often over soon.
  for (let more = 3; answer.status >= 500 && more > 0; more--) {
    await new Promise((resolve) => setTimeout(resolve, 5000));
    answer = await fetch(url);
  }
  if (optional && answer.status === 404) return undefined;
  if (!answer.ok) fail(`${url}: ${answer.status}`);
  const part = `${path}.part`;
  writeFileSync(part, Buffer.from(await answer.arrayBuffer()));
  const is = checksum(part);
  if (sha256 && is !== sha256) fail(`${url} has the checksum ${is}, not ${sha256}`);
  renameSync(part, path);
  return path;
}

/** The last releases before this version, the newest first. */
async function olderReleases() {
  const answer = await fetch(`${RELEASES}.atom`);
  if (!answer.ok) fail(`${RELEASES}.atom: ${answer.status}`);
  const order = (a, b) => a.localeCompare(b, 'en', { numeric: true });
  const found = [...(await answer.text()).matchAll(/\/releases\/tag\/v(\d+\.\d+\.\d+)"/g)].map((match) => match[1]);
  return found.filter((each) => order(each, version) < 0).sort((a, b) => order(b, a));
}

/** The released app of this version, once it is known to be that, and its version. */
async function released() {
  let wanted = version;
  let app = options.app;
  let archive;
  // One that is no good is got again the next time.
  const refuse = (why) => {
    if (archive) rmSync(archive, { force: true });
    fail(why);
  };
  if (!app) {
    const file = 'Appliance_aarch64.app.tar.gz';
    const get = (of, optional) => download(`${RELEASES}/download/v${of}/${file}`, `v${of}-${file}`, { optional });
    archive = await get(version, options['or-older']);
    if (!archive) {
      for (wanted of await olderReleases()) if ((archive = await get(wanted, true))) break;
      if (!archive) fail(`neither ${version} nor a release before it has a Mac app`);
      console.log(`FOR TESTS ONLY: ${version} has no Mac app yet, so the programs of ${wanted} go in.`);
    }
    const folder = join(cache, `v${wanted}`);
    rmSync(folder, { recursive: true, force: true });
    mkdirSync(folder);
    if (spawnSync('tar', ['-xzf', archive, '-C', folder]).status !== 0) refuse(`${archive} can’t be unpacked`);
    app = join(folder, 'Appliance.app');
  }
  // One with both desktops has the earlier one in it, with the programs.
  const itsEarlier = join(app, 'Contents/Helpers/Appliance.app');
  if (existsSync(itsEarlier)) {
    try {
      run('codesign', '--verify', '--deep', '--strict', `-R=identifier "sh.appliance.app" and ${RELEASED}`, app);
    } catch {
      refuse(`${app} is not a released Appliance`);
    }
    app = itsEarlier;
  }
  try {
    run('codesign', '--verify', '--deep', '--strict', `-R=identifier "${TAKEN[0]}" and ${RELEASED}`, app);
  } catch {
    refuse(`${app} is not a released Appliance`);
  }
  const is = run('plutil', '-extract', 'CFBundleShortVersionString', 'raw', join(app, 'Contents/Info.plist')).trim();
  if (is !== wanted) refuse(`${app} is version ${is}, not ${wanted}`);
  // There is one for Intel too, of the same version and signed in the same way.
  for (const program of PROGRAMS) {
    const { status } = spawnSync('lipo', [join(app, 'Contents', program), '-verify_arch', 'arm64']);
    if (status !== 0) refuse(`${program} in ${app} is not for Apple silicon`);
  }
  return { app, programs: wanted };
}

/**
 * Whether this is that folder or in it, or would be once it is there. By what is
 * there, as its name can be written in several ways.
 */
function isIn(path, folder) {
  if (!existsSync(folder)) return false;
  const its = statSync(folder);
  let is = resolve(path);
  while (!existsSync(is)) is = dirname(is);
  for (let at = realpathSync(is); ; at = dirname(at)) {
    const { dev, ino } = statSync(at);
    if (dev === its.dev && ino === its.ino) return true;
    if (at === dirname(at)) return false;
  }
}

const hasExactly = (folder, rights) => {
  try {
    checkRights(folder, rights);
  } catch (error) {
    fail(error.message);
  }
};

/** The earlier desktop for this app, once it is known to be that, and its version. */
function earlier() {
  const app = options.inside;
  const info = JSON.parse(run('plutil', '-convert', 'json', '-o', '-', join(app, 'Contents/Info.plist')));
  // The released one would replace itself in here, and so break the signature of the whole.
  if (info.ApplianceInside !== true) fail(`${app} is not made to be in another app`);
  if (info.CFBundleIdentifier !== TAKEN[0]) fail(`${app} is not the earlier desktop`);
  if (info.CFBundleURLTypes || info.CFBundleDocumentTypes) fail(`${app} takes links or files, which only one may`);
  const is = info.CFBundleShortVersionString;
  if (is !== version) {
    if (!options['or-older']) fail(`${app} is version ${is}, not ${version}`);
    console.log(`FOR TESTS ONLY: the earlier desktop in it is ${is}, not ${version}.`);
  }
  for (const program of Object.keys(EARLIER_RIGHTS)) {
    if (spawnSync('lipo', [join(app, 'Contents', program), '-verify_arch', 'arm64']).status !== 0)
      fail(`${program} in ${app} is not for Apple silicon`);
  }
  const { status } = spawnSync('codesign', ['--verify', '--deep', '--strict', `-R=${RELEASED}`, app]);
  if (status !== 0) {
    if (options.identity) fail(`${app} is not signed by Appliance`);
    console.log('FOR TESTS ONLY: the earlier desktop in it is not signed by Appliance.');
    run('codesign', '--verify', '--deep', '--strict', app);
  }
  // It keeps its signature in here, and so the rights that it came with.
  hasExactly(join(app, 'Contents'), EARLIER_RIGHTS);
  return { app, programs: is };
}

async function node() {
  const file = `node-v${NODE.version}-darwin-arm64`;
  const archive = await download(`https://nodejs.org/dist/v${NODE.version}/${file}.tar.gz`, `${file}.tar.gz`, {
    sha256: NODE.sha256,
  });
  run('tar', '-xzf', archive, '-C', cache, `${file}/bin/node`, `${file}/LICENSE`);
  return join(cache, file);
}

/** On this computer only, or for other people's too, which Apple then has to check. */
const sign = (path, id, entitlements = []) => {
  const rights = join(place, 'entitlements.plist');
  const args = ['--force', '--options', 'runtime', '--sign', options.identity ?? '-', '--identifier', id];
  args.push(options.identity ? '--timestamp' : '--timestamp=none');
  if (entitlements.length) {
    plist(rights, Object.fromEntries(entitlements.map((right) => [`com.apple.security.cs.${right}`, true])));
    args.push('--entitlements', rights);
  }
  run('codesign', ...args, path);
  rmSync(rights, { force: true });
};
const plist = (path, value) => {
  writeFileSync(path, json(value));
  run('plutil', '-convert', 'xml1', path);
};

const { app: from, programs } = both ? earlier() : await released();
const runtime = await node();
// Not from .aluminium: what CI keeps of that is only what is needed to run it.
const license = await download(
  `https://raw.githubusercontent.com/lab255/aluminium/${REV}/LICENSE`,
  `aluminium-${REV.slice(0, 12)}-LICENSE`,
  { sha256: ALUMINIUM_LICENSE }
);
rmSync(bundle, { recursive: true, force: true });
for (const folder of ['MacOS', 'Resources/licenses', both ? 'Helpers' : 'Resources/vm-bin'])
  mkdirSync(inside(folder), { recursive: true });

if (both) {
  // Whole, with its signature and the programs in it.
  run('cp', '-Rc', from, inside('Helpers/Appliance.app'));
} else {
  // The programs of the released app, with their signatures.
  for (const program of PROGRAMS) {
    cpSync(join(from, 'Contents', program), inside(program));
    run('codesign', '--verify', '--strict', `-R=${RELEASED}`, inside(program));
  }
}

// Its own code. A module is looked for in each folder further up, and those
// are not all ours: what is imported by name lies next to what imports it.
const shell = inside('Resources/shell');
const host = join(shell, '.aluminium/packages/aluminium-node');
const only = (ending) => (path) => statSync(path).isDirectory() || path.endsWith(ending);
cpSync(join(here, 'bin'), join(shell, 'bin'), { recursive: true, filter: only('.mjs') });
cpSync(join(here, 'src'), join(shell, 'src'), { recursive: true, filter: only('.ts') });
writeFileSync(
  join(shell, 'package.json'),
  json({ name: '@appliance.sh/shell', version, private: true, type: 'module' })
);
writeFileSync(
  join(shell, 'build.json'),
  json({ name, identifier, version, updates, changeable: changeable === true, both })
);
const files = (folder, to, names) => {
  for (const file of names) cpSync(join(aluminium, 'packages', folder, file), join(to, file));
};
files('aluminium-node', host, [
  'package.json',
  'index.js',
  'host.js',
  'native.js',
  'main-native.js',
  'worker-native.js',
]);
const modules = join(host, 'node_modules');
files('aluminium-ts', join(modules, 'aluminium'), [
  'package.json',
  ...['index.js', 'reactive.js', 'schema.js', 'rows.js', 'cells.js', 'shell.js', 'ui.js'],
  ...['host/runner.js', 'host/worker.js', 'host/platform.js'],
]);
const native = join(modules, '@aluminium/node-darwin-arm64');
files('aluminium-node/npm/darwin-arm64', native, ['package.json']);
// For the project that changes Appliance itself, to check its source against: see src/desktop-self.ts.
const types = readdirSync(join(aluminium, 'packages/aluminium-ts')).filter((file) => file.endsWith('.d.ts'));
files('aluminium-ts', join(shell, '.aluminium/packages/aluminium-ts'), types);
cpSync(join(aluminium, 'target/release/libaluminium_node.dylib'), join(native, 'aluminium.node'));
// For browsers: the page, and what its server needs. It is told not to look for the two modules that this could use.
run(process.execPath, join(here, 'scripts/web-files.mjs'), join(shell, 'dist/desktop'));
const ws = join(here, 'node_modules/ws');
for (const file of ['package.json', 'index.js', 'wrapper.mjs'])
  cpSync(join(ws, file), join(shell, 'node_modules/ws', file));
cpSync(join(ws, 'lib'), join(shell, 'node_modules/ws/lib'), { recursive: true, dereference: true });

// Node is called what the app is: macOS names a window's app after its program.
// Not where that is the name of another program here, in capitals or not.
const taken = [LAUNCHER, ...(both ? [] : PROGRAMS.map((program) => program.split('/').at(-1)))];
const nodeName = taken.includes(name.toLowerCase()) ? `${name} Desktop` : name;
cpSync(join(runtime, 'bin/node'), inside('MacOS', nodeName));
run('strip', '-x', inside('MacOS', nodeName));
// The earlier desktop runs on an older macOS than Node does, so with that in it
// this opens there too, and the launcher opens the earlier one.
const macos = both ? '11.0' : NODE.macos;
run(
  'swiftc',
  '-O',
  '-target',
  `arm64-apple-macos${macos}`,
  ...['main', 'choice', 'engine', 'start'].map((file) => join(here, `app/launcher/${file}.swift`)),
  '-o',
  inside('MacOS', LAUNCHER)
);

cpSync(join(runtime, 'LICENSE'), inside('Resources/licenses/Node.js.txt'));
cpSync(license, inside('Resources/licenses/Aluminium.txt'));
cpSync(join(ws, 'LICENSE'), inside('Resources/licenses/ws.txt'));
cpSync(join(here, '../../LICENSE'), inside('Resources/licenses/Appliance.txt'));
cpSync(join(dirname(options.build), icon), inside('Resources/icon.icns'));
plist(inside('Info.plist'), {
  CFBundleDevelopmentRegion: 'en',
  CFBundleDisplayName: name,
  CFBundleExecutable: LAUNCHER,
  CFBundleIconFile: 'icon.icns',
  CFBundleIdentifier: identifier,
  CFBundleInfoDictionaryVersion: '6.0',
  CFBundleName: name,
  CFBundlePackageType: 'APPL',
  CFBundleShortVersionString: version,
  CFBundleVersion: version,
  LSApplicationCategoryType: 'public.app-category.developer-tools',
  LSMinimumSystemVersion: macos,
  // The launcher has no icon in the Dock. A window's own process gives itself one.
  LSUIElement: true,
  // Installed apps are reached as http://<name>.appliance.localhost.
  NSAppTransportSecurity: {
    NSExceptionDomains: {
      'appliance.localhost': { NSExceptionAllowsInsecureHTTPLoads: true, NSIncludesSubdomains: true },
    },
  },
  // macOS shows this when it asks about the local network. The ports of a VM do not go through it.
  NSLocalNetworkUsageDescription:
    'Appliance needs this only when you, a project or an app connects to a server on your network.',
  NSHighResolutionCapable: true,
  NSHumanReadableCopyright: 'Copyright © Appliance',
  ApplianceNode: nodeName,
});

// From the inside out: each seals what is in it. Node compiles JavaScript as it
// runs. Signed for this computer only, nothing shows that it and Aluminium are
// from the same people, so the check that they are has to be left out.
// Node runs whatever it is given, so it is not signed as the app: a script that
// someone else starts with it is not to be taken for the app by macOS.
sign(join(native, 'aluminium.node'), `${identifier}.aluminium`);
const nodeRights = ['allow-jit', ...(options.identity ? [] : ['disable-library-validation'])];
sign(inside('MacOS', nodeName), `${identifier}.node`, nodeRights);
sign(bundle, identifier);
run('codesign', '--verify', '--deep', '--strict', bundle);
/** The command of a release up to 1.80.0 has no rights. */
const releasedRights = () => {
  const { 'MacOS/appliance': its, ...others } = RIGHTS;
  return { 'MacOS/appliance': rightsIn(readSignature(inside('MacOS/appliance'))).length ? its : [], ...others };
};
const inHelpers = (rights) =>
  Object.fromEntries(Object.entries(rights).map((each) => [`Helpers/Appliance.app/Contents/${each[0]}`, each[1]]));
const all = {
  [`MacOS/${LAUNCHER}`]: [],
  [`MacOS/${nodeName}`]: nodeRights.map((right) => `com.apple.security.cs.${right}`),
  [relative(inside(), join(native, 'aluminium.node'))]: [],
  ...(both ? inHelpers(EARLIER_RIGHTS) : releasedRights()),
};
hasExactly(inside(), all);
// Where only the earlier desktop runs, these two have to start: the launcher opens it.
const older = both ? [`MacOS/${LAUNCHER}`, 'Helpers/Appliance.app/Contents/MacOS/appliance-desktop'] : [];
try {
  checkOldest(inside(), (program) => (older.includes(program) ? macos : NODE.macos));
} catch (error) {
  fail(error.message);
}

// It builds its first window, with sample data and nothing on screen.
const home = mkdtempSync(join(tmpdir(), 'appliance-package-'));
const check = spawnSync(
  inside('MacOS', nodeName),
  [join(shell, 'bin/window.mjs'), join(shell, 'src/desktop.ts'), '--check'],
  {
    cwd: home,
    env: { HOME: home, PATH: '/usr/bin:/bin', APPLIANCE_SHELL_DEMO: '1' },
    stdio: 'inherit',
    timeout: 60_000,
  }
);
rmSync(home, { recursive: true, force: true });
// For app/package.test.mjs and app/both.test.mjs.
writeFileSync(join(place, both ? 'both.json' : 'programs.json'), json({ version: programs }));
if (check.status !== 0) fail('its first window can’t be built');

const size = (path) =>
  statSync(path).isDirectory()
    ? readdirSync(path).reduce((sum, file) => sum + size(join(path, file)), 0)
    : statSync(path).size;
const programsSize = PROGRAMS.reduce((sum, program) => sum + size(inside(RELEASED_AT, program)), 0);
const parts = {
  Node: size(inside('MacOS', nodeName)),
  ...Object.fromEntries(PROGRAMS.map((program) => [program.split('/').at(-1), size(inside(RELEASED_AT, program))])),
  ...(both ? { 'The earlier desktop without these': size(inside('Helpers')) - programsSize } : {}),
  Aluminium: size(host),
  'For browsers': size(join(shell, 'dist')) + size(join(shell, 'node_modules')),
  'Appliance itself': size(join(shell, 'src')) + size(join(shell, 'bin')),
};
for (const [part, bytes] of Object.entries(parts)) console.log(`  ${part}: ${megabytes(bytes)}`);
console.log(`${bundle}\n  in all: ${megabytes(size(bundle))}`);

/** Has Apple check it, and puts the answer on it, so that it opens without a network too. */
function notarize(path) {
  let sent = path;
  if (path.endsWith('.app')) {
    sent = join(place, 'to-check.zip');
    run('ditto', '-c', '-k', '--keepParent', path, sent);
  }
  const who = ['--apple-id', APPLE_ID, '--password', APPLE_PASSWORD, '--team-id', APPLE_TEAM_ID];
  const notary = (...args) => {
    // Never the arguments in an error: the password is one of them.
    const { status, stdout } = spawnSync('xcrun', ['notarytool', ...args, ...who], { encoding: 'utf8' });
    return { status, stdout };
  };
  const { stdout } = notary('submit', sent, '--wait', '--timeout', '30m', '--output-format', 'json');
  let answer = {};
  try {
    answer = JSON.parse(stdout);
  } catch {
    // It says why below.
  }
  if (answer.status !== 'Accepted') {
    if (answer.id) console.error(notary('log', answer.id).stdout);
    fail(`Apple did not accept ${path}: ${answer.status ?? 'no answer'}`);
  }
  if (sent !== path) rmSync(sent);
  run('xcrun', 'stapler', 'staple', '-q', path);
  run('xcrun', 'stapler', 'validate', '-q', path);
}

if (options.release !== undefined) {
  const team = (path) => run('codesign', '--verify', '--deep', '--strict', `-R=${RELEASED}`, path);
  [inside('Helpers/Appliance.app'), bundle].forEach(team);
  notarize(bundle);
  // As macOS looks at what was downloaded.
  run('spctl', '--assess', '--type', 'execute', bundle);
}

if (options.dmg || options.release !== undefined) {
  const image = join(place, `${name.replaceAll(' ', '-')}_${version}_aarch64.dmg`);
  const contents = join(place, 'dmg');
  rmSync(contents, { recursive: true, force: true });
  mkdirSync(contents);
  run('cp', '-Rc', bundle, contents);
  run('ln', '-s', '/Applications', join(contents, 'Applications'));
  run('hdiutil', 'create', '-quiet', '-ov', '-format', 'ULMO', '-volname', name, '-srcfolder', contents, image);
  rmSync(contents, { recursive: true, force: true });
  if (options.identity) run('codesign', '--sign', options.identity, '--timestamp', image);
  console.log(`${image}\n  to download: ${megabytes(size(image))}`);
  if (options.release !== undefined) {
    notarize(image);
    const folder = options.release;
    mkdirSync(folder, { recursive: true });
    // The download page and the updater of the app before know them by these names.
    cpSync(image, join(folder, 'Appliance_aarch64.dmg'));
    const archive = join(folder, 'Appliance_aarch64.app.tar.gz');
    // Without the files that macOS makes for what other systems can't keep.
    execFileSync('tar', ['--no-mac-metadata', '--no-xattrs', '-czf', archive, '-C', place, `${name}.app`], {
      env: { ...process.env, COPYFILE_DISABLE: '1' },
    });
    // As that updater unpacks it, it is still whole.
    const unpacked = join(place, 'unpacked');
    rmSync(unpacked, { recursive: true, force: true });
    mkdirSync(unpacked);
    run('tar', '-xzf', archive, '-C', unpacked);
    const again = join(unpacked, `${name}.app`);
    run('codesign', '--verify', '--deep', '--strict', `-R=${RELEASED}`, again);
    run('xcrun', 'stapler', 'validate', '-q', again);
    hasExactly(join(again, 'Contents'), all);
    rmSync(unpacked, { recursive: true });
    console.log(`${folder}\n  what people download`);
  }
}
