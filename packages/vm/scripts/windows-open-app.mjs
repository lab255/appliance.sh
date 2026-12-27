// Opens, updates and stops an app in a real VM on Windows. All other tests of
// this have a stand-in for the VM.
//
//   node packages/vm/scripts/windows-open-app.mjs <engine> <folder>
//
// <folder> is what windows-open-app/build.mjs made, for one run. The VM, its
// distro and the saved keys have names that only this run has, and the home is
// a temporary folder. It never shuts WSL down. It makes nothing before it knows
// what is there, and at the end it deletes what it made and nothing else.
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import {
  closeSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  renameSync,
  rmdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { namesOf } from './windows-open-app/names.mjs';
import { others } from './windows-open-app/others.mjs';

if (process.platform !== 'win32') {
  console.error('This needs Windows with WSL.');
  process.exit(2);
}

function refuse(reason) {
  console.error(`Nothing was made. ${reason}`);
  process.exit(2);
}

const APP = 'ci-page';
/** Of version 4, which is no program. */
const BROKEN = '4.0.0';
const engine = resolve(process.argv[2]);
const folder = resolve(process.argv[3]);
const cli = join(folder, 'appliance.exe');
const helper = join(folder, 'appliance-credhelper.exe');
const idFile = join(folder, 'id');
if (!existsSync(idFile)) refuse(`${folder} was used by another run already, or was not built.`);
const { vm: VM, distro: DISTRO, service: SERVICE, profiles: PROFILES } = namesOf(readFileSync(idFile, 'utf8'));

/** What a person has under other names, before and after. */
let before;
try {
  before = others();
} catch (error) {
  refuse(error.message);
}
if (before.distros.includes(DISTRO) || before.keys.some((line) => line.includes(SERVICE))) {
  refuse(`There is a distro ${DISTRO} already, or keys with ${SERVICE}.`);
}
renameSync(idFile, `${idFile}-used`);
console.log(`the distro of this run is ${DISTRO}, and its keys have ${SERVICE}`);

/** Whether this run got to where each is made. Only then is it deleted. */
const made = { vm: false, keys: false };
const work = mkdtempSync(join(process.env.RUNNER_TEMP ?? tmpdir(), 'windows-open-app-'));
const home = join(work, 'home');
const vmFolder = join(home, '.appliance', 'vm', VM);
const registry = join(home, '.appliance', 'runtime', 'registry.json');
const env = { ...process.env, HOME: home, USERPROFILE: home, APPLIANCE_VM: engine, NO_COLOR: '1' };
const running = new Set();
let calls = 0;

// Output goes to files: the VM's host process stays behind, and would keep a
// pipe open.
function start(program, args) {
  const base = join(work, String(++calls));
  const stdio = ['ignore', openSync(`${base}.out`, 'w'), openSync(`${base}.err`, 'w')];
  const child = spawn(program, args, { stdio, cwd: work, env });
  stdio.slice(1).forEach(closeSync);
  running.add(child);
  const read = (end) => readFileSync(`${base}.${end}`, 'utf8').replaceAll('\0', '');
  const ended = new Promise((done, failed) => {
    child.once('error', failed);
    child.once('exit', (code) => {
      running.delete(child);
      done({ code, out: read('out'), err: read('err') });
    });
  });
  return { child, ended, said: () => read('err') };
}

async function run(program, args, { code = 0, seconds = 60 } = {}) {
  const { child, ended } = start(program, args);
  const timer = setTimeout(() => child.kill(), seconds * 1000);
  const result = await ended.finally(() => clearTimeout(timer));
  const what = `${args.join(' ')}\nstdout: ${result.out}\nstderr: ${result.err}`;
  if (code === 'any') assert.notEqual(result.code, null, `stopped after ${seconds} s: ${what}`);
  else assert.equal(result.code, code, `exit code of ${what}`);
  return result;
}

const vm = (...args) => run(engine, args);
const app = (...args) => run(cli, ['runtime', ...args]);
const OPEN = ['runtime', 'open', APP, '--target', 'local', '--accept-unknown-publisher', '--print'];
const FIRST_START = 300;

async function until(what, seconds, check) {
  for (const end = Date.now() + seconds * 1000; ; await sleep(250)) {
    const found = await check();
    if (found) return found;
    if (Date.now() > end) throw new Error(`not within ${seconds} s: ${what}`);
  }
}

async function ask(url, path = '') {
  const response = await fetch(new URL(path, url), { signal: AbortSignal.timeout(5000) });
  const [version, started, line] = (await response.text()).split(' ');
  return { version, started, line };
}

/** Opens it as a person does, once. The page has to answer at the first try. */
async function open(version) {
  const started = Date.now();
  made.vm = true;
  const { out } = await run(cli, OPEN, { seconds: FIRST_START });
  const seconds = ((Date.now() - started) / 1000).toFixed(1);
  const url = out.trim();
  const page = await ask(url);
  assert.equal(page.version, version, 'the version that the page shows');
  assert.deepEqual(await versionsInVm(), [version], 'what runs in the VM');
  return { ...page, url, seconds };
}

/** Asked in the VM, as the list could be wrong about it. */
async function versionsInVm() {
  const script = `for f in /proc/[0-9]*/cmdline; do tr '\\0' ' ' < $f; echo; done 2>/dev/null | grep '^/page ' || true`;
  const { out } = await vm('shell', VM, '--root', '--', script);
  // The answer can end with an empty line. One that says no version is shown as it is.
  const lines = out.split('\n').map((line) => line.trim());
  return lines.filter(Boolean).map((line) => /^\/page (\S+)$/.exec(line)?.[1] ?? line);
}

/** Without a word to the app or to the engine, as when the computer is switched off. */
async function cutOff() {
  const { status, error } = spawnSync('wsl.exe', ['--terminate', DISTRO], { stdio: 'ignore', timeout: 60_000 });
  assert.equal(status, 0, `the end of ${DISTRO}: ${error?.message ?? status}`);
  const isOff = async () => !JSON.parse((await vm('status', VM)).out).running;
  await until('the engine sees that the VM is off', 60, isOff);
}

/** With the real tools of the VM: it waits for the lock, and what runs stays. */
async function cleanUpInVm() {
  const script =
    'cd /run/appliance && rm runtime-ready || exit 1; { flock 9 && sleep 3; } 9>clean-up.lock & sleep 1; ' +
    'read FROM _ </proc/uptime; /usr/local/bin/appliance-runtime-clean-up && [ -f runtime-ready ] || exit 1; ' +
    'read TO _ </proc/uptime; echo "from $FROM to $TO"; timeout 1 sleep 9 && exit 1; exit 0';
  const { out } = await vm('shell', VM, '--root', '--', script);
  const [, from, to] = /from ([\d.]+) to ([\d.]+)/.exec(out) ?? assert.fail(`the clean-up did not work: ${out}`);
  assert.ok(to - from > 1 && to - from < 20, `the clean-up took ${to - from}s, with the lock taken for 2`);
}

const list = async () => JSON.parse((await app('ps', '--json')).out);

function bundle(version) {
  const source = join(work, version);
  const program = join(source, 'payload', 'app', 'page');
  mkdirSync(dirname(program), { recursive: true });
  if (version === BROKEN) writeFileSync(program, 'This is no program.\n');
  else copyFileSync(join(folder, 'page'), program);
  const manifest = {
    manifest: 'v2',
    kind: 'runnable',
    type: 'binary',
    name: APP,
    version,
    license: 'MIT',
    publisher: { name: 'CI' },
    ui: { type: 'web', port: 'web' },
    ports: [{ name: 'web', guest: 8080, protocol: 'tcp', expose: 'host', primary: true }],
    mounts: [{ name: 'data', source: 'volume', guest: '/data', readOnly: false }],
    payload: { targets: { 'linux/amd64': { root: 'payload/app', entrypoint: 'page', args: [version] } } },
  };
  writeFileSync(join(source, 'appliance.json'), JSON.stringify(manifest));
  return source;
}

async function install(version) {
  const file = join(work, `${version}.appliance.zip`);
  if (!existsSync(file)) await run(cli, ['builder', 'package', '--directory', bundle(version), '--out', file]);
  made.keys = true;
  await app('install', file, '--target', 'local', '--accept-unknown-publisher', '--grant-all');
}

// 1. It opens at the first try, whatever is there already.
async function openCold() {
  await install('1.0.0');
  const first = await open('1.0.0');
  assert.equal((await ask(first.url, '/write/first')).line, 'first');
  await vm('stop', VM);
  const second = await open('1.0.0');
  await cutOff();
  const third = await open('1.0.0');
  assert.deepEqual([second.line, third.line], ['first', 'first'], 'its data');
  await app('stop', APP);
  assert.deepEqual(await versionsInVm(), []);
  const fourth = await open('1.0.0');
  assert.equal(new Set([first, second, third, fourth].map(({ started }) => started)).size, 4);
  console.log(
    `opened with no VM in ${first.seconds}s, a stopped VM in ${second.seconds}s, ` +
      `one that was cut off in ${third.seconds}s, a running VM in ${fourth.seconds}s`
  );
}

// 2. It opens again without a new start.
async function openWarm() {
  const first = await open('1.0.0');
  const again = await open('1.0.0');
  assert.deepEqual([again.url, again.started], [first.url, first.started], 'the address and the start');
  await cleanUpInVm();
  assert.equal((await open('1.0.0')).started, first.started, 'the start, after another clean-up');
  console.log(`opened while it runs in ${again.seconds}s`);
}

// 3. What is opened after an update is the update, and it has the old data.
async function update() {
  const { url } = await open('1.0.0');
  assert.equal((await ask(url, '/write/kept')).line, 'kept');
  await install('2.0.0');
  const { line, seconds } = await open('2.0.0');
  assert.equal(line, 'kept');
  console.log(`opened after an update in ${seconds}s`);

  // Version 1.68 does not note how an app was started. This is a stand-in for
  // it: it had no names of its own to run it with.
  const records = JSON.parse(readFileSync(registry, 'utf8'));
  const changed = JSON.stringify(records, (key, value) => (key === 'startedFrom' ? undefined : value));
  assert.notEqual(changed, JSON.stringify(records), 'the note of how it was started');
  writeFileSync(registry, changed);
  await install('3.0.0');
  assert.equal((await open('3.0.0')).line, 'kept');

  await install(BROKEN);
  const { err } = await run(cli, OPEN, { code: 1 });
  console.log(`version ${BROKEN} does not start, and it says: ${err.trim().split('\n').at(-1)}`);
  assert.deepEqual(await versionsInVm(), []);
  const [record, ...others] = await list();
  assert.deepEqual([record.appId, record.version, others], [APP, BROKEN, []]);
  assert.ok(['exited', 'failed', 'stopped'].includes(record.state), `the state ${record.state}`);
  assert.ok(record.exitCode || record.reason, 'the list says why');
}

/** Opens it with no VM there, and returns while that is still starting. */
async function openFirst() {
  await vm('stop', VM);
  await vm('delete', VM);
  const opening = start(cli, OPEN);
  const isStarting = async () => {
    if (opening.child.exitCode !== null) throw new Error(`it ended already: ${JSON.stringify(await opening.ended)}`);
    return existsSync(join(vmFolder, 'host.log'));
  };
  await until('the first start of the VM', 60, isStarting);
  return opening;
}

async function stopWhileStarting() {
  const stopping = start(cli, ['runtime', 'stop', APP]);
  const waits = /'ci-page' is still starting; it will be stopped after that\. Ctrl\+C stops the waiting/;
  await until('the stop says what it waits for', 30, () => waits.test(stopping.said()));
  return stopping;
}

// 4. The VM starts for the first time, and something comes in between.
async function interrupt() {
  await install('5.0.0');

  const opening = await openFirst();
  const stopping = await stopWhileStarting();
  const stopped = await stopping.ended;
  assert.equal(stopped.code, 0, stopped.err);
  // It either opened just before that, or says that it was stopped.
  const opened = await opening.ended;
  if (opened.code !== 0) assert.match(opened.err, /was stopped or replaced, or has ended, while it was being opened/);
  assert.deepEqual(await versionsInVm(), []);
  assert.deepEqual(await list(), []);
  console.log('stopped during the first start');

  // Windows has no Ctrl+C for a program without a window of its own. This ends
  // it at once, so it has even less time to put anything in order.
  const kept = await openFirst();
  (await stopWhileStarting()).child.kill();
  const { code, err, out } = await kept.ended;
  assert.equal(code, 0, err);
  assert.equal((await ask(out.trim())).version, '5.0.0');
  assert.deepEqual(await versionsInVm(), ['5.0.0']);
  console.log('a stop that is ended while it waits changes nothing');

  const ended = await openFirst();
  ended.child.kill();
  await ended.ended;
  const { seconds } = await open('5.0.0');
  console.log(`opened after a command that was ended during the first start in ${seconds}s`);
}

/** Why the app does not run, which `open` cannot say. It only reads. */
function tellAboutApp() {
  const state = `/persist/runtime/apps/${APP}`;
  const inVm = [
    `echo "it ended with: $(cat ${state}/exit-code 2>&1)"`,
    `tail -c 4000 ${state}/current.log`,
    `ls -la ${state}`,
    'cat /sys/fs/cgroup/cgroup.controllers',
    'ip -4 -o addr',
  ].join('; ');
  for (const args of [
    ['runtime', 'status', VM, APP],
    ['shell', VM, '--root', '--', inVm],
  ]) {
    const { stdout, stderr, status, error } = spawnSync(engine, args, { encoding: 'utf8', timeout: 30_000, env });
    const said = `${stdout ?? ''}${stderr ?? ''}`.replaceAll('\0', '').trim();
    console.error(`--- ${args[0]} of ${APP} (${error?.message ?? status})\n${said}`);
  }
}

// The helper has its lock in the real home, and makes this folder for it.
const lockFolder = join(homedir(), '.appliance');
const hadLockFolder = existsSync(lockFolder);
mkdirSync(home);

try {
  for (const part of [openCold, openWarm, update, interrupt]) await part();
  console.log('the app was opened, updated and stopped as it should be');
} catch (error) {
  console.error(error.stack);
  if (made.vm) tellAboutApp();
  for (const file of ['host.log', 'console.log']) {
    const path = join(vmFolder, file);
    if (!existsSync(path)) continue;
    // The console has every command of the start, and most of them wait.
    const lines = readFileSync(path, 'utf8').split('\n');
    const said = lines.filter((line) => !/^\+ (sleep|'\[')/.test(line)).join('\n');
    console.error(`--- end of ${file}\n${said.slice(-6000)}`);
  }
  process.exitCode = 1;
}

for (const child of running) child.kill();
for (const command of made.vm ? ['stop', 'delete'] : []) {
  spawnSync(engine, [command, VM], { stdio: 'ignore', timeout: 60_000, env });
}
for (const profile of made.keys ? PROFILES : []) {
  spawnSync(helper, ['cluster', 'delete', '--profile', profile], { stdio: 'ignore', timeout: 10_000 });
}
try {
  if (made.keys && !hadLockFolder && existsSync(lockFolder)) rmdirSync(lockFolder);
  assert.deepEqual(others(), before, 'the distros and saved keys');
  rmSync(work, { recursive: true, force: true, maxRetries: 20, retryDelay: 500 });
} catch (error) {
  console.error(`Not everything was cleaned up. ${error.message}`);
  process.exitCode = 1;
}
