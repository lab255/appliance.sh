// Starts real VMs on a throwaway Mac in CI, and uses them as people do. All
// other tests of the Mac backend have a stand-in for the VM. Each part is a step
// of its own in the workflow. `app` opens what `project` packaged.
//
//   node mac-lifecycle.mjs <engine> <cli> <vm|project|app|evidence>
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import {
  appendFileSync,
  closeSync,
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { get } from 'node:http';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';

const { GITHUB_ACTIONS, RUNNER_ENVIRONMENT, RUNNER_TEMP } = process.env;
const isThrowaway = GITHUB_ACTIONS === 'true' && RUNNER_ENVIRONMENT === 'github-hosted' && RUNNER_TEMP;
if (process.platform !== 'darwin' || !isThrowaway) {
  console.error("This uses the home folder and the Keychain of whoever runs it, so it runs only on GitHub's own Macs.");
  process.exit(2);
}

// The VMs of each part, and the seconds it has. The step in the workflow has 30 more.
const PARTS = {
  vm: { run: oneVm, names: ['ci-vm'], seconds: 270 },
  project: { run: project, names: ['ci-project'], seconds: 570 },
  app: { run: openApp, names: ['appliance-runtime'], seconds: 270 },
};
const [engine, cli] = process.argv.slice(2, 4).map((path) => resolve(path));
const part = process.argv[4];
if (part !== 'evidence' && !Object.hasOwn(PARTS, part)) throw new Error(`no such part: ${part}`);
const work = join(RUNNER_TEMP, 'mac-lifecycle');
const bundle = join(work, 'journal.appliance.zip');
const vms = join(homedir(), '.appliance', 'vm');
mkdirSync(work, { recursive: true });
let calls = 0;

// Output goes to files: `up` leaves the VM's host process behind, and that
// would keep a pipe open.
function run(program, args, { code = 0, seconds = 60 } = {}) {
  const base = join(work, `${part}-${++calls}`);
  const stdio = ['ignore', openSync(`${base}.out`, 'w'), openSync(`${base}.err`, 'w')];
  const env = { ...process.env, APPLIANCE_VM: engine, NO_COLOR: '1' };
  const started = Date.now();
  const result = spawnSync(program, args, { stdio, env, timeout: seconds * 1000 });
  stdio.slice(1).forEach(closeSync);
  const [out, err] = ['out', 'err'].map((end) => readFileSync(`${base}.${end}`, 'utf8'));
  const what = `${args.join(' ')}\nstdout: ${out}\nstderr: ${err}`;
  assert.equal(result.error, undefined, `${result.error?.message}: ${what}`);
  assert.equal(result.status, code, `exit code of ${what}`);
  console.log(
    `${((Date.now() - started) / 1000).toFixed(1).padStart(6)} s  ${args.slice(0, 4).join(' ').slice(0, 90)}`
  );
  return { out, err };
}
const vm = (args, options) => run(engine, args, options);
const app = (args, options) => run(cli, args, options);
// It answers as a terminal does: with \r\n, and an empty line at the end.
const plain = ({ out }) => out.replaceAll('\r', '').trim();
const shell = (name, script, options) => plain(vm(['shell', name, '--', script], options));
const rootShell = (name, script, options) => plain(vm(['shell', name, '--root', '--', script], options));
// A start takes 50 to 60 seconds on a hosted Mac.
const up = (name, ...flags) => vm(['up', name, '--timeout', '200', ...flags], { seconds: 220 });

const isRunning = (name) => {
  const { running } = JSON.parse(vm(['status', name]).out);
  assert.equal(typeof running, 'boolean', `status of ${name}`);
  return running;
};

async function stop(name) {
  assert.ok(isRunning(name), `${name} runs before it is stopped`);
  vm(['stop', name]);
  for (const end = Date.now() + 40_000; isRunning(name); await sleep(500)) {
    assert.ok(Date.now() < end, `${name} still runs 40 s after it was told to stop`);
  }
}

/**
 * What an address on this Mac shows. The name of a VM is found by browsers, but
 * not by Node, so this asks 127.0.0.1. Any other name, or https, is a wrong address.
 */
async function page(address, name) {
  console.log(`          page ${address}`);
  const { protocol, hostname, host, port, pathname, search } = new URL(address);
  assert.equal(protocol, 'http:', `the kind of address of ${address}`);
  const expected = ['localhost', '127.0.0.1', name && `${name}.appliance.localhost`];
  assert.ok(expected.includes(hostname), `the name in ${address}`);
  const options = { host: '127.0.0.1', port: port || 80, path: pathname + search, headers: { host }, timeout: 5000 };
  const request = get(options).on('timeout', () => request.destroy(new Error('no answer in 5 s')));
  const [response] = await once(request, 'response');
  const text = (await response.toArray()).join('');
  assert.equal(response.statusCode, 200, `${address}: ${text.slice(0, 200)}`);
  return text;
}

/**
 * Ends the VMs of this part when its time is over, before the step's own limit, so
 * that their logs still get printed. It first writes down that it does this. That,
 * or the time itself, fails the part: what is stopped by force must not pass. It
 * does not help when the whole Mac freezes. Only GitHub can end that.
 */
function limit({ names, seconds }) {
  const started = performance.now();
  const late = join(work, `${part}.late`);
  rmSync(late, { force: true });
  const hosts = `^${engine.replace(/[^\w/-]/g, '\\$&')} run (${names.join('|')})$`;
  const script = 'sleep "$1"; date > "$2"; while :; do pkill -9 -f "$3"; sleep 5; done';
  const child = spawn('sh', ['-c', script, 'limit', String(seconds), late, hosts], { detached: true, stdio: 'ignore' });
  child.unref();
  return async () => {
    child.ref();
    const ended = once(child, 'exit');
    process.kill(-child.pid, 'SIGKILL');
    await ended;
    const isOver = existsSync(late) || performance.now() - started >= seconds * 1000;
    assert.ok(!isOver, `${part} took more than ${seconds} s, and was ended`);
  };
}

/** A text file without what looks like a secret, by the rules of `scrubLogText` in the CLI, and without keys. */
const scrub = (text) =>
  text
    .replace(/-----BEGIN [\s\S]*?(-----END [^\n]*|$)/g, '<scrubbed block>')
    .replace(/[A-Za-z0-9_.-]+/g, (word) =>
      /^(sk[_-])?[0-9a-f]{32,}$/i.test(word) || /^eyJ(?=.*\.).{17,}$/.test(word) ? `<scrubbed:${word.length}ch>` : word
    );

// These do not follow links.
const lstat = (path) => lstatSync(path, { throwIfNoEntry: false });
const hasFolder = (name) => Boolean(lstat(join(vms, name))?.isDirectory());

/** A file of a VM, or nothing if it has none. */
function vmFile(name, file) {
  const path = join(vms, name, file);
  try {
    if (hasFolder(name) && lstat(path)?.isFile()) return scrub(readFileSync(path, 'utf8'));
  } catch (error) {
    return `not readable: ${error.code}`;
  }
}

/**
 * After a part failed: what the engine and macOS know of the VMs, for the workflow
 * to upload. Anyone can download it, so it is a list of what may be in it: no keys,
 * certificates, sign-ins or disks.
 *
 * It was reviewed for a job that has nothing worth stealing. Have it reviewed
 * again before the job gets a secret, an `id-token`, a sign-in to an account or
 * a registry, a part that starts a cluster, or the trigger `pull_request_target`.
 */
function keepEvidence() {
  // The workflow uploads only this new folder, and nothing if there is none.
  const folder = mkdtempSync(join(work, 'evidence-'));
  appendFileSync(process.env.GITHUB_OUTPUT, `folder=${folder}\n`);
  const keep = (file, text) => writeFileSync(join(folder, file), text);
  const names = Object.values(PARTS)
    .flatMap((each) => each.names)
    .filter(hasFolder);
  const files = [
    'host.log',
    'console.log',
    'bringup.json',
    'bringup-history.jsonl',
    'vm.json',
    'guest-ip',
    'ports.json',
  ];
  for (const name of names) {
    for (const file of files) {
      const text = vmFile(name, file);
      if (text !== undefined) keep(`${name}-${file}`, text);
    }
  }
  const ask = (file, program, ...args) => {
    const options = { encoding: 'utf8', timeout: 30_000, killSignal: 'SIGKILL', maxBuffer: 2 ** 27 };
    const { stdout, stderr, error } = spawnSync(program, args, options);
    keep(file, scrub(`${stdout}${stderr}${error ?? ''}`));
  };
  // Whether the VM got any time of the processor, and an address from macOS. Only
  // `comm`, the path of a program: arguments and the environment can have secrets.
  ask('processes.txt', 'ps', '-axro', 'pid,etime,time,%cpu,rss,state,comm');
  ask('memory.txt', 'vm_stat');
  ask('addresses.txt', 'cat', '/var/db/dhcpd_leases');
  for (const name of names) ask(`${name}-status.json`, engine, 'status', name);
  const about = 'process CONTAINS "Virtualization" OR process == "appliance-vm"';
  ask('macos.log', 'log', 'show', '--last', '15m', '--style', 'compact', '--predicate', about);
}

async function oneVm() {
  const name = 'ci-vm';
  up(name);
  // The first command after "ready" is tried once: a failure here means `up`
  // said ready too early.
  assert.equal(shell(name, 'id -un'), 'appliance');
  const script = String.raw`X=kept; P=a/b; printf '%s\n' "$X" "${'$'}{P%/*}" 'cost $5' "it's \"quoted\"" 'back\slash' "$(echo sub)"`;
  const expected = String.raw`kept|a|cost $5|it's "quoted"|back\slash|sub`.replaceAll('|', '\n');
  assert.equal(shell(name, script), expected);
  // In a shell of its own: on a Mac, a bare `exit` ends the one that reports the code.
  shell(name, '(exit 7)', { code: 7 });
  shell(name, 'wget -q -O /dev/null https://dl-cdn.alpinelinux.org/alpine/MIRRORS.txt');
  rootShell(name, 'echo kept > /persist/ci-kept');
  await stop(name);

  const folder = join(work, 'shared');
  mkdirSync(folder);
  writeFileSync(join(folder, 'from-mac'), 'hello\n');
  up(name, '--mount', folder);
  assert.equal(rootShell(name, 'cat /persist/ci-kept'), 'kept');
  assert.equal(shell(name, 'cat ~/from-mac; echo hi > ~/from-linux'), 'hello');
  assert.equal(readFileSync(join(folder, 'from-linux'), 'utf8'), 'hi\n');
  // Again while it runs: `up` leaves the VM alone.
  shell(name, 'touch /tmp/same-boot');
  up(name);
  shell(name, 'test -e /tmp/same-boot');
  await stop(name);
  vm(['delete', name]);
  assert.ok(!existsSync(join(vms, name)), 'the folder of the deleted VM');
}

/**
 * A project, and again after its VM stopped. One VM at a time: twice, a hosted Mac
 * froze in a part that had two. docs/release.md has the try with two, by hand.
 */
async function project() {
  const PORT = 5173;
  const name = 'ci-project';
  const word = randomBytes(8).toString('hex');
  const recipe = join(work, `${name}.json`);
  // It shows a word of this run, and when it was started.
  const serve = `const at = Date.now(); require('http').createServer((_, r) => r.end('${word} ' + at)).listen(${PORT}, '127.0.0.1')`;
  const run = { app: `sleep 3; node -e "${serve}"` };
  writeFileSync(recipe, JSON.stringify({ setup: [], run, open: `http://localhost:${PORT}` }));

  // Asked once, right after "ready", at the address that it gives: the app starts
  // late, so "ready" too early shows.
  const open = async () => {
    const args = ['workspace', 'open', 'octocat/Hello-World', '--vm', name, '--recipe', recipe];
    const { out } = app([...args, '--cpus', '1', '--memory', '2048'], { seconds: 200 });
    assert.match(out, /hello-world is ready/);
    const [, address] = /^ +Open +(http\S+)$/m.exec(out) ?? assert.fail(`no address: ${out}`);
    const text = await page(address, name);
    assert.match(text, new RegExp(`^${word} \\d+$`), `the page at ${address}`);
    assert.equal(await page(`http://localhost:${PORT}`), text);
    return text;
  };

  const first = await open();
  // There is a page at this port, so only the address is wrong in these.
  await assert.rejects(page(`https://localhost:${PORT}`), /the kind of address/);
  await assert.rejects(page(`http://ci-other.appliance.localhost:${PORT}`, name), /the name in/);
  await stop(name);
  await assert.rejects(page(`http://localhost:${PORT}`), 'its page after the stop');
  assert.notEqual(await open(), first, 'a page from before the stop');

  pack(name);
  await stop(name);
  vm(['delete', name]);
}

/** The example app, for the kind of processor that this Mac has. */
function pack(name) {
  const folder = join(work, 'journal');
  const arch = process.arch === 'arm64' ? 'arm64' : 'amd64';
  cpSync(resolve('examples/runtime/journal'), folder, { recursive: true });
  const manifest = join(folder, 'appliance.json');
  writeFileSync(manifest, readFileSync(manifest, 'utf8').replaceAll('amd64', arch));
  // Each start installs Docker anew, and goes on with that after "ready": on a hosted Mac for more
  // than a minute. As root, because a shell from before that cannot use it.
  const wait = '(for i in $(seq 75); do docker version && exit; sleep 2; done; exit 1) >/dev/null 2>&1';
  rootShell(name, wait, { seconds: 200 });
  const args = ['package', '-d', folder, '--build', `linux/${arch}=${folder}`, '--vm', name, '--out', bundle];
  const { out } = app(args, { seconds: 180 });
  writeFileSync(`${bundle}.digest`, /^Digest: (sha256:[0-9a-f]{64})$/m.exec(out)[1]);
}

async function openApp() {
  const digest = readFileSync(`${bundle}.digest`, 'utf8');
  const install = ['runtime', 'install', bundle, '--accept-unknown-publisher', '--grant-all', '--expect-digest'];
  const refused = app([...install, `sha256:${'0'.repeat(64)}`, '--json'], { code: 1 });
  assert.equal(JSON.parse(refused.out).error.code, 'changed');
  assert.doesNotMatch(app(['runtime', 'list']).out, /journal/, 'installed with the wrong digest');
  app([...install, digest]);
  const open = async () => {
    const args = ['runtime', 'open', 'journal', '--accept-unknown-publisher', '--print'];
    const { out } = app(args, { seconds: 240 });
    assert.match(await page(out.trim()), /journal runtime proof/);
    return out.trim();
  };
  const state = () => JSON.parse(app(['runtime', 'ps', '--json']).out).find(({ appId }) => appId === 'journal')?.state;
  await open();
  await stop('appliance-runtime');
  const address = await open();
  assert.equal(state(), 'running');
  app(['runtime', 'stop', 'journal']);
  assert.notEqual(state(), 'running');
  await assert.rejects(page(address), 'its page after the stop');
  await stop('appliance-runtime');
}

if (part === 'evidence') {
  keepEvidence();
  process.exit();
}
const { run: runPart, names } = PARTS[part];
const isThere = (name) => existsSync(join(vms, name));
assert.deepEqual(names.filter(isThere), [], 'VMs that were here before this');
const started = Date.now();
const inTime = limit(PARTS[part]);
try {
  try {
    await runPart();
  } finally {
    await inTime();
  }
  console.log(`${part} passed in ${((Date.now() - started) / 1000).toFixed(1)} s`);
} catch (error) {
  console.error(error.message);
  for (const name of names) {
    for (const file of ['host.log', 'console.log']) {
      const text = vmFile(name, file);
      if (text !== undefined) console.error(`--- end of ${file} of ${name}\n${text.slice(-5000)}`);
    }
  }
  process.exitCode = 1;
} finally {
  rmSync(join(work, 'shared'), { recursive: true, force: true });
}
