// Starts real VMs on a throwaway Windows CI machine. The unit tests cannot
// show what wsl.exe does with a command line; this does.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { closeSync, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, writeFileSync } from 'node:fs';
import { get } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';

if (process.platform !== 'win32' || !process.env.GITHUB_ACTIONS) {
  console.error('This stops every WSL distro on the machine, so it runs only in Windows CI.');
  process.exit(2);
}

const ROUNDS = 5;
const engine = resolve(process.argv[2]);
const cli = resolve(process.argv[3]);
const server = resolve(process.argv[4]);
const work = mkdtempSync(join(process.env.RUNNER_TEMP ?? tmpdir(), 'windows-lifecycle-'));
const home = join(work, 'home');
mkdirSync(home);
let calls = 0;

// Output goes to files: `up` leaves the VM's host process behind, and that
// would keep a pipe open.
function run(program, args, { input = '', code = 0, seconds = 60, env = {}, cwd } = {}) {
  const base = join(work, String(++calls));
  writeFileSync(`${base}.in`, input);
  const stdio = [openSync(`${base}.in`, 'r'), openSync(`${base}.out`, 'w'), openSync(`${base}.err`, 'w')];
  const result = spawnSync(program, args, {
    stdio,
    cwd,
    timeout: seconds * 1000,
    env: { ...process.env, HOME: home, ...env },
  });
  stdio.forEach(closeSync);
  const [out, err] = ['out', 'err'].map((end) => readFileSync(`${base}.${end}`, 'utf8').replaceAll('\0', ''));
  const what = `${args.join(' ')}\nstdout: ${out}\nstderr: ${err}`;
  assert.equal(result.error, undefined, `${result.error?.message}: ${what}`);
  assert.equal(result.status, code, `exit code of ${what}`);
  return { out, err };
}
const vm = (args, options) => run(engine, args, options);
const shell = (name, script, options) => vm(['shell', name, '--', script], options).out;
const rootShell = (name, script) => vm(['shell', name, '--root', '--', script]).out;
const up = (name, ...flags) => vm(['up', name, '--timeout', '150', ...flags], { seconds: 170 });
// All that `appliance-vm capabilities` may call available: this script tries each.
const SHOWN = ['start', 'stop', 'run-command', 'terminal', 'sessions', 'shared-folders'];
const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');

function lifecycle(name) {
  run('wsl.exe', ['--shutdown']);
  up(name);
  // The first command after "ready" is tried once: a failure here means `up`
  // said ready too early.
  assert.equal(shell(name, 'id -un; echo "from $HOME" > ~/kept; cat ~/kept'), 'appliance\nfrom /persist/workspace\n');

  const script = String.raw`X=kept; P=a/b; printf '%s\n' "$X" "${'$'}{P%/*}" 'cost $5' "it's \"quoted\"" 'back\slash' "$(echo sub)"`;
  const expected = String.raw`kept|a|cost $5|it's "quoted"|back\slash|sub|`.replaceAll('|', '\n');
  assert.equal(shell(name, script), expected);
  assert.equal(rootShell(name, script), expected);
  shell(name, 'exit 7', { code: 7 });
  const session = vm(['shell', name], { input: 'X=typed; echo "$X"\nexit 3\n', code: 3 });
  assert.equal(session.out, 'typed\n');

  vm(['stop', name]);
  up(name);
  assert.equal(shell(name, 'cat ~/kept'), 'from /persist/workspace\n');
  // Again while it runs: `up` looks at the login and leaves the VM alone.
  shell(name, 'touch /tmp/same-boot');
  up(name);
  shell(name, 'test -e /tmp/same-boot');
}

// A session goes on by itself, and can be found and ended from outside.
function sessions(name) {
  shell(name, 'tmux -L appliance -f /etc/appliance/tmux.conf new-session -d -s appliance-ci-session');
  const list = () => JSON.parse(vm(['sessions', 'list', name]).out).map(({ id }) => id);
  assert.deepEqual(list(), ['ci-session']);
  vm(['sessions', 'kill', 'ci-session', '--name', name]);
  assert.deepEqual(list(), []);
}

// `terminal` and `sessions` in a real console: a prompt, a new size, and a
// session that is left and opened again (examples/windows-console.rs).
function consoleWindow(name) {
  const program = join(dirname(engine), 'examples', 'windows-console.exe');
  process.stdout.write(run(program, [engine, name], { seconds: 100 }).out);
}

// The user and home of the last boot still exist, so only the wait for this
// boot's own setup keeps the first command out of the home under the mount.
function sharedFolder(name) {
  const folder = join(work, 'shared');
  mkdirSync(folder);
  writeFileSync(join(folder, 'from-windows'), 'hello\n');
  vm(['stop', name]);
  up(name, '--mount', folder);
  assert.equal(shell(name, 'cat ~/from-windows; echo hi > ~/from-linux'), 'hello\n');
  assert.equal(readFileSync(join(folder, 'from-linux'), 'utf8'), 'hi\n');
}

// The control-plane update sends six files the way a cluster gets its own.
// This VM has no cluster, so the guest's updater refuses before it touches
// them, and what arrived can be compared.
function transfer(name) {
  const stage = join(work, 'stage');
  mkdirSync(stage);
  const everyByte = Buffer.from(Array.from({ length: 256 }, (_, byte) => byte));
  const files = [
    ['appliance-api-server', 'binary', Buffer.concat([everyByte, randomBytes(16 << 20)])],
    ['appliance-console.tar.gz', 'console.tar.gz', randomBytes(100_000)],
    ['appliance-api-server.sha256', 'appliance-api-server.sha256', randomBytes(100)],
    ['control-plane-release.properties', 'control-plane-release.properties', randomBytes(100)],
    ['control-plane-release.json', 'control-plane-release.json', randomBytes(100)],
    ['control-plane-release.sig.json', 'control-plane-release.sig.json', randomBytes(100)],
  ];
  for (const [file, , bytes] of files) writeFileSync(join(stage, file), bytes);
  const [binary, web] = files.map(([, , bytes]) => bytes);
  const update = vm(
    [
      ...['control-plane-update', name, '--stage', stage],
      ...['--binary-sha256', sha256(binary), '--binary-size', String(binary.length)],
      ...['--console-sha256', sha256(web), '--console-size', String(web.length)],
    ],
    { code: 1 }
  );
  assert.match(update.err, /launcher capability missing/);
  const arrived = rootShell(name, 'cd /var/lib/appliance-control-plane/incoming && sha256sum *');
  assert.deepEqual(
    arrived.trim().split('\n').sort(),
    files.map(([, slot, bytes]) => `${sha256(bytes)}  ${slot}`).sort()
  );
}

// `appliance workspace open` with a VM that does not exist yet. The engine
// opens no ports here, so the page answers only through WSL's own forwarding.
// It starts late, so "ready" too early would show.
async function workspace(name) {
  const recipe = join(work, 'recipe.json');
  const word = randomBytes(8).toString('hex');
  const page = `require('http').createServer((_, r) => r.end('${word}')).listen(5173, '127.0.0.1')`;
  const open = 'http://localhost:5173';
  writeFileSync(recipe, JSON.stringify({ setup: [], run: { app: `sleep 5; node -e "${page}"` }, open }));
  run('wsl.exe', ['--shutdown']);
  const { out } = run(
    cli,
    ['workspace', 'open', 'octocat/Hello-World', '--vm', name, '--recipe', recipe, '--memory', '4096'],
    // Less than its own five minutes, so that the job has time left to say why.
    { seconds: 200, env: { USERPROFILE: home, APPLIANCE_VM: engine } }
  );
  console.log(out);
  assert.match(out, /The VM's size was not set\. WSL has one size/);
  assert.match(out, /hello-world is ready\n +Open +http:\/\/localhost:5173\/\n/);
  const response = await fetch(open, { signal: AbortSignal.timeout(3000) });
  assert.equal(await response.text(), word);
  // Nothing about ports is kept for the VM that the engine could not do.
  const spec = JSON.parse(readFileSync(join(home, '.appliance', 'vm', name, 'vm.json'), 'utf8'));
  assert.deepEqual([spec.forwardPorts, spec.webPort], [false, null]);
}

// Docker in a new VM decides how an image is saved. Each command checks its own
// result as an app is checked when it is installed: from a folder here, from a
// published image, and from the project in the VM.
function packageApp(name) {
  const cwd = join(work, 'packaged-app');
  mkdirSync(cwd);
  const manifest = {
    ...{ manifest: 'v2', kind: 'runnable', type: 'container', name: 'packaged-app', version: '1.0.0' },
    ...{ license: 'MIT', publisher: { name: 'CI' } },
    payload: { images: { 'linux/amd64': { path: 'payload/image.oci.tar' } } },
  };
  const dockerfile = 'FROM alpine:3.23\nCMD ["true"]\n';
  writeFileSync(join(cwd, 'appliance.json'), JSON.stringify(manifest));
  writeFileSync(join(cwd, 'Dockerfile'), dockerfile);
  shell(name, `echo ${Buffer.from(dockerfile).toString('base64')} | base64 -d > ~/hello-world/Dockerfile`);
  for (const args of [
    ['builder', 'package'],
    ['builder', 'package', '--image', 'linux/amd64=alpine:3.23'],
    ['workspace', 'package', 'hello-world', '--manifest', 'appliance.json'],
  ]) {
    const env = { USERPROFILE: home, APPLIANCE_VM: engine };
    const { out } = run(cli, [...args, '--vm', name, '--out', 'app.zip'], { cwd, seconds: 90, env });
    assert.match(out, /Packaged:? /);
  }
}

const clusterEnv = { USERPROFILE: home, APPLIANCE_VM: engine, APPLIANCE_API_SERVER_BINARY: server };

// A sample app on a new cluster, with the server built from this checkout. The
// cluster decides here whether it accepts the pods we write.
async function deploy(name) {
  run('wsl.exe', ['--shutdown']);
  const env = clusterEnv;
  run(cli, ['vm', 'up', '--cluster', '--allow-unsigned', '--name', name], { seconds: 180, env });
  const cwd = resolve('examples', 'demo-node-container');
  run(cli, ['deploy', 'sample', 'ci', '--profile', `microvm-${name}`, '--yes'], { seconds: 180, env, cwd });
  const { hostPort } = JSON.parse(readFileSync(join(home, '.appliance', 'vm', name, 'vm.json'), 'utf8'));
  const headers = { host: 'sample-ci.appliance.localhost' };
  const status = await new Promise((done, failed) => {
    get({ host: '127.0.0.1', port: hostPort, headers, timeout: 5000 }, (response) => done(response.statusCode))
      .on('timeout', () => failed(new Error('the deployed app does not answer')))
      .on('error', failed);
  });
  assert.equal(status, 200, 'the deployed app');
}

// A new cluster under the name of a deleted one gets a new key. The old one,
// kept by Windows, must not be in its way.
function recreate(name) {
  const options = { env: clusterEnv, seconds: 180 };
  vm(['stop', name]);
  run(cli, ['vm', 'delete', '--name', name], options);
  run(cli, ['vm', 'up', '--cluster', '--allow-unsigned', '--name', name], options);
  const { out } = run(cli, ['whoami', '--profile', `microvm-${name}`], options);
  assert.match(out, /Server reachable/, 'the key of the new cluster');
}

// A VM that an older Appliance made stays on its Alpine release, 3.21, and gets
// its packages from there. The distro is imported as that Appliance did it.
async function madeOn321(name, flags, test) {
  const rootfs = join(work, 'alpine-3.21.3.tar.gz');
  if (!existsSync(rootfs)) {
    const url = 'https://dl-cdn.alpinelinux.org/alpine/v3.21/releases/x86_64/alpine-minirootfs-3.21.3-x86_64.tar.gz';
    const bytes = Buffer.from(await (await fetch(url, { signal: AbortSignal.timeout(60_000) })).arrayBuffer());
    assert.equal(sha256(bytes), '1a694899e406ce55d32334c47ac0b2efb6c06d7e878102d1840892ad44cd5239');
    writeFileSync(rootfs, bytes);
  }
  vm(['create', name, ...flags]);
  const folder = join(home, '.appliance', 'vm', name);
  const file = join(folder, 'vm.json');
  const spec = readFileSync(file, 'utf8');
  const saved = spec
    .replace(/"((?:appliance-runtime-)?alpine)-[\d.]+"/, '"$1-3.21.3"')
    .replace(/v3\.\d+\/main/, 'v3.21/main');
  assert.notEqual(saved, spec, 'a new VM is not on 3.21');
  writeFileSync(file, saved);
  mkdirSync(join(folder, 'wsl'), { recursive: true });
  run('wsl.exe', ['--import', `appliance-vm-${name}`, join(folder, 'wsl'), rootfs, '--version', '2']);
  // Twice: the second start finds what the first one installed.
  for (const start of [1, 2]) {
    up(name, ...flags);
    assert.match(rootShell(name, 'cat /etc/alpine-release'), /^3\.21\./, `the release after start ${start}`);
    test(start);
    vm(['stop', name]);
  }
  assert.equal(readFileSync(file, 'utf8'), saved, 'the settings of the VM');
  vm(['delete', name]);
}

function packagesOf321(name, start) {
  const sources = rootShell(name, 'cat /etc/apk/repositories').trim().split('\n');
  assert.deepEqual(
    sources,
    ['main', 'community'].map((part) => `https://dl-cdn.alpinelinux.org/alpine/v3.21/${part}`)
  );
  if (start === 1) rootShell(name, 'apk add --no-progress jq && echo kept > /persist/kept');
  assert.equal(rootShell(name, 'echo "[1]" | jq ".[0]"; cat /persist/kept'), '1\nkept\n');
}

function appsOn321(name) {
  assert.match(rootShell(name, 'apk info -e -v containerd; ctr version'), /^containerd-2\.0\.0-r5\n[^]*Server:/);
}

let name;
try {
  const { capabilities } = JSON.parse(vm(['capabilities', '--json']).out);
  const available = capabilities.filter(({ status }) => status === 'available').map((entry) => entry.name);
  assert.deepEqual(available, SHOWN, 'the engine says other things work than this script tries');
  for (let round = 1; round <= ROUNDS; round++) {
    const started = Date.now();
    name = `ci-${round}`;
    lifecycle(name);
    if (round === ROUNDS) {
      sessions(name);
      consoleWindow(name);
      transfer(name);
      sharedFolder(name);
    }
    vm(['stop', name]);
    vm(['delete', name]);
    // Exits non-zero when no distro is left, which is also right.
    const left = spawnSync('wsl.exe', ['--list', '--quiet'], { encoding: 'utf16le', timeout: 60_000 });
    assert.ok(!left.stdout.includes(`appliance-vm-${name}`), 'the distro is still registered');
    console.log(`round ${round} of ${ROUNDS} passed in ${((Date.now() - started) / 1000).toFixed(1)}s`);
  }
  const older = Date.now();
  name = 'ci-older';
  await madeOn321(name, [], (start) => packagesOf321(name, start));
  name = 'ci-older-apps';
  await madeOn321(name, ['--runtime'], () => appsOn321(name));
  console.log(`two VMs made on Alpine 3.21 started and stayed on it in ${((Date.now() - older) / 1000).toFixed(1)}s`);
  name = 'ci-workspace';
  await workspace(name);
  packageApp(name);
  vm(['stop', name]);
  vm(['delete', name]);
  const started = Date.now();
  name = 'ci-cluster';
  await deploy(name);
  console.log(`the sample was deployed in ${((Date.now() - started) / 1000).toFixed(1)}s`);
  recreate(name);
  vm(['stop', name]);
  vm(['delete', name]);
  console.log(`and the cluster made again after ${((Date.now() - started) / 1000).toFixed(1)}s`);
  console.log('all rounds, the sessions, the file transfer, the shared folder, the workspace and the packaging passed');
} catch (error) {
  console.error(error.message);
  for (const file of ['host.log', 'console.log']) {
    const path = join(home, '.appliance', 'vm', name ?? '', file);
    if (existsSync(path)) console.error(`--- end of ${file}\n${readFileSync(path, 'utf8').slice(-6000)}`);
  }
  process.exitCode = 1;
} finally {
  // Already gone, unless something above failed.
  for (const command of name ? ['stop', 'delete'] : []) {
    spawnSync(engine, [command, name], { stdio: 'ignore', timeout: 60_000, env: { ...process.env, HOME: home } });
  }
}
