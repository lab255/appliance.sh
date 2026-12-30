// Upgrades real VMs that Appliance 1.70.0 made, on a throwaway Windows CI
// machine, and compares what is in them before and after.
//
//   node windows-upgrade.mjs <cluster|apps|cuts|lost|disk> <folder of 1.70.0> <engine> <cli> <server> <folder of build.mjs>
import assert from 'node:assert/strict';
import { execFile, spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  appendFileSync,
  closeSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { get } from 'node:http';
import { join, resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { LOG, logIn, startReleased, wait } from './windows-upgrade-docker.mjs';

if (process.platform !== 'win32' || !process.env.GITHUB_ACTIONS) {
  console.error('This ends WSL as a whole and deletes distros, so it runs only on a throwaway machine.');
  process.exit(2);
}

const [scenario, oldFolder, newEngine, cli, server, appFolder] = process.argv
  .slice(2)
  .map((arg, n) => (n ? resolve(arg) : arg));
const OLD = readdirSync(oldFolder, { recursive: true })
  .map((file) => join(oldFolder, String(file)))
  .find((file) => /[\\/]appliance-vm\.exe$/.test(file));
const NEW = newEngine;
assert.ok(OLD, 'the engine of 1.70.0');
const work = mkdtempSync(join(process.env.RUNNER_TEMP, 'upgrade-'));
/** `disk` has the VM on a drive of its own, which it can fill. */
const home = scenario === 'disk' ? smallDrive() : join(work, 'home');
mkdirSync(home, { recursive: true });
const env = {
  ...process.env,
  HOME: home,
  USERPROFILE: home,
  WSL_UTF8: '1',
  NO_COLOR: '1',
  APPLIANCE_API_SERVER_BINARY: server,
};
const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');
const begin = Date.now();
const say = (what, value = '') =>
  console.log(`[${((Date.now() - begin) / 1000).toFixed(0).padStart(4)}s] ${what}${value === '' ? '' : `: ${value}`}`);
let calls = 0;
// Output goes to files: the VM's host process stays behind, and would keep a pipe open.
function run(program, args, { input = '', code = 0, seconds = 120, engine = NEW, cwd = work } = {}) {
  const base = join(work, String(++calls));
  writeFileSync(`${base}.in`, input);
  const stdio = [openSync(`${base}.in`, 'r'), openSync(`${base}.out`, 'w'), openSync(`${base}.err`, 'w')];
  const started = Date.now();
  const result = spawnSync(program, args, {
    stdio,
    cwd,
    timeout: seconds * 1000,
    env: { ...env, APPLIANCE_VM: engine },
  });
  stdio.forEach(closeSync);
  const read = (end) => readFileSync(`${base}.${end}`, 'utf8').replaceAll('\0', '').replaceAll('\r', '');
  const answer = { code: result.status, out: read('out'), err: read('err'), took: (Date.now() - started) / 1000 };
  const what = `${args.join(' ')} -> ${result.error?.message ?? result.status}\nstdout: ${answer.out.slice(-5000)}\nstderr: ${answer.err.slice(-3000)}`;
  if (code !== 'any') assert.equal(result.status, code, what);
  return answer;
}
const wsl = (args, options) => run('wsl.exe', args, options);
/** As root, in a distro of which nothing else has been started. */
const inside = (distro, script, options) =>
  wsl(['-d', distro, '--user', 'root', '--exec', '/bin/sh', '-s'], { input: script, ...options });
const distroOf = (name) => `appliance-vm-${name}`;
const distros = () =>
  wsl(['--list', '--quiet'], { code: 'any' })
    .out.split('\n')
    .map((line) => line.trim())
    .filter(Boolean);
const folderOf = (name) => join(home, '.appliance', 'vm', name);
const up = (engine, name, ...flags) => run(engine, ['up', name, '--timeout', '300', ...flags], { seconds: 320 });
const stop = (engine, name) => {
  run(engine, ['stop', name], { code: 'any' });
  wsl(['--terminate', distroOf(name)], { code: 'any' });
};
const megabytes = (file) => `${(statSync(file).size / 1e6).toFixed(0)} MB`;
const systemOf = (name) => `appliance-system-${name}-3.23`;
function compare(what, before, after) {
  assert.deepEqual(after, before, what);
  say(what, `all ${Object.keys(before).length} facts are the same`);
}
const factsIn = (out) =>
  Object.fromEntries([...out.matchAll(/^FACT ([^=]+)=(.*)$/gm)].map(([, name, value]) => [name, value.trim()]));

/** Files of all kinds, with owners, rights and content. */
const FILES = `
fact() { echo "FACT $1=$(eval "$2" 2>&1 | tr '\\n' ' ' | cut -c1-300)"; }
cd /persist/trial 2>/dev/null && {
fact 'file names, owners and rights' 'find . | LC_ALL=C sort | while read -r f; do stat -c "%n %a %u %g %F %h" "$f"; done | sha256sum | cut -c1-16'
fact 'file content' 'find . -type f | LC_ALL=C sort | while read -r f; do sha256sum "$f"; done | sha256sum | cut -c1-16'
fact 'links' 'readlink "a b/link"; ls -i blob hard | cut -d" " -f1 | uniq | wc -l'
fact 'file count' 'find . | wc -l'
}
`;
const MAKE_FILES = `set -e
mkdir -p "/persist/trial/a b/ü"; cd /persist/trial
head -c 40000000 /dev/urandom > blob; ln blob hard; echo secret > "a b/ü/file"; chmod 600 "a b/ü/file"; chown 1234:4321 "a b/ü/file"
ln -s ../blob "a b/link"; mkfifo pipe; chmod 4755 "a b"; : > empty
i=0; while [ $i -lt 2000 ]; do echo $i > "a b/$i"; i=$((i+1)); done; sync
`;

const DOCKERFILE = `FROM alpine:3.23
RUN apk add -q --no-cache libcap && cp /bin/busybox /bb && setcap cap_net_raw+ep /bb
RUN mkdir /d && touch /d/a
RUN rm -rf /d && mkdir /d && touch /d/b
`;
const MAKE_DOCKER = `set -e
mkdir -p /tmp/c; echo ${Buffer.from(DOCKERFILE).toString('base64')} | base64 -d > /tmp/c/Dockerfile
docker build -q -t own:1 /tmp/c
docker volume create keep; docker run --rm -v keep:/v own:1 sh -c 'echo in-volume > /v/note'
docker run -d --name web --restart always -v keep:/v own:1 sleep 1000000
`;
const DOCKER = `
for i in $(seq 120); do docker info >/dev/null 2>&1 && [ "$(docker inspect -f '{{.State.Running}}' web 2>/dev/null)" = true ] && break; sleep 1; done
fact 'docker images' "docker images --format '{{.Repository}}:{{.Tag}} {{.ID}}' | sort"
fact 'an emptied folder in an image' "docker run --rm own:1 ls /d"
fact 'a file right in an image' "docker run --rm own:1 getcap /bb"
fact 'docker volume' "docker run --rm -v keep:/v own:1 cat /v/note"
fact 'container that starts by itself' "docker inspect -f '{{.State.Running}}' web"
fact 'network of a container' "docker run --rm own:1 sh -c 'wget -qO- -T8 http://example.com | head -c 15'"
fact 'node' "node -e 'console.log(1)'"
fact 'login user' "su appliance -c 'id -un; docker ps -q | wc -l'"
`;
const release = (distro) => inside(distro, 'cat /etc/alpine-release').out.trim();
const encoded = (script) => `echo ${Buffer.from(script).toString('base64')} | base64 -d | sh`;
/** Runs a script that uses Docker, and shows Docker's log when it does not answer after that. */
function withDocker(engine, name, script) {
  const shell = (text, options) => run(engine, ['shell', name, '--root', '--', encoded(text)], options);
  try {
    return shell(script, { seconds: 300 }).out;
  } finally {
    // A call of its own: the script may hang, or end early.
    const { code, out, err } = shell(LOG, { seconds: 60, code: 'any' });
    if (code !== 0 || logIn(out)) quote(logIn(out) ?? `The VM did not say how Docker is (${code}): ${out}${err}`);
  }
}
const factsOf = (engine, name) => factsIn(withDocker(engine, name, FILES + DOCKER));
/** For every VM with Docker that 1.70.0 starts. */
const startOld = (name, start = () => up(OLD, name)) =>
  startReleased({
    start,
    stop: () => stop(OLD, name),
    ask() {
      const { out, err } = run(OLD, ['shell', name, '--root', '--', encoded(wait())], { seconds: 300, code: 'any' });
      return out || err;
    },
    show: quote,
    note(text) {
      say(name, text);
      appendFileSync(process.env.GITHUB_STEP_SUMMARY, `- ${scenario}: ${text}\n`);
    },
  });

/** A VM with Docker, files of all kinds and a container that starts by itself. */
function madeByOld(name) {
  run(OLD, ['create', name, '--dev', '--docker']);
  startOld(name);
  fill(name);
}
function fill(name) {
  assert.match(release(distroOf(name)), /^3\.21\./);
  inside(distroOf(name), MAKE_FILES);
  withDocker(OLD, name, MAKE_DOCKER);
}
const upgrade = (name, args = [], options = {}) =>
  run(cli, ['vm', 'upgrade', '--name', name, ...args], { seconds: 900, ...options });
const status = (name) => JSON.parse(run(NEW, ['status', name]).out);
/** Only the VM's own ones: the machine can have others. */
const systems = (name) => distros().filter((distro) => [distroOf(name), systemOf(name)].includes(distro));
const quote = (text) => console.log(text.trim().replace(/^/gm, '        | '));
const isUpgrading = /being upgraded or deleted, so nothing was done/;
const choiceOf = (name) => join(folderOf(name), 'wsl-system');
const diskOf = (name, folder) => join(folderOf(name), folder, 'ext4.vhdx');
/** Ends the Linux of WSL, so that Windows lets go of all disk files. */
const endWsl = () => wsl(['--shutdown']);

/** These commands are refused while the VM is upgraded. All at once: each waits for some seconds. */
async function refused(commands) {
  await Promise.all(
    commands.map(
      (args) =>
        new Promise((done, failed) =>
          execFile(NEW, args, { env, encoding: 'utf8', timeout: 60_000 }, (error, out, err) => {
            const what = `${args.join(' ')} -> ${error?.code ?? 0}: ${out}${err}`;
            if (error?.code === 1 && isUpgrading.test(err)) done();
            else failed(new Error(`not refused: ${what}`));
          })
        )
    )
  );
  say('refused during the upgrade', commands.map(([first]) => first).join(', '));
}
/** Until the VM of the trial start can be seen by others. */
async function untilItRuns(name, before) {
  const pidfile = join(folderOf(name), 'vm.pid');
  for (const end = Date.now() + 120_000; ; await sleep(20)) {
    if (existsSync(pidfile) && readFileSync(pidfile, 'utf8') !== before) return;
    assert.ok(Date.now() < end, 'the trial start did not begin');
  }
}
const pidOf = (name) => {
  const pidfile = join(folderOf(name), 'vm.pid');
  return existsSync(pidfile) ? readFileSync(pidfile, 'utf8') : '';
};

const samplePage = (name) =>
  new Promise((done) => {
    const { hostPort } = JSON.parse(readFileSync(join(folderOf(name), 'vm.json'), 'utf8'));
    const headers = { host: 'sample-ci.appliance.localhost' };
    get({ host: '127.0.0.1', port: hostPort, headers, timeout: 5000 }, (response) => {
      response.resume();
      done(String(response.statusCode));
    })
      .on('error', (error) => done(error.code ?? error.message))
      .on('timeout', function () {
        this.destroy(new Error('no answer'));
      });
  });

async function cluster() {
  const name = 'upgrade-cluster';
  const flags = ['vm', 'up', '--cluster', '--allow-unsigned', '--name', name];
  const start = (engine) => run(cli, flags, { seconds: 400, engine });
  const facts = async (engine) => {
    const found = factsOf(engine, name);
    let page = '';
    for (const end = Date.now() + 240_000; Date.now() < end; await sleep(3000))
      if ((page = await samplePage(name)) === '200') break;
    found['deployed app answers'] = page;
    found['key of the cluster'] = String(
      /Server reachable/.test(run(cli, ['whoami', '--profile', `microvm-${name}`], { engine, code: 'any' }).out)
    );
    const objects =
      "k3s kubectl get deploy,svc,ingress,secret,pvc -A -o name 2>/dev/null | grep -v 'helm\\|node-password' | sort | sha256sum";
    found['kubernetes objects'] = run(engine, ['shell', name, '--root', '--', objects], { code: 'any' }).out.trim();
    return found;
  };
  const deploy = (engine) =>
    run(cli, ['deploy', 'sample', 'ci', '--profile', `microvm-${name}`, '--yes'], {
      seconds: 300,
      engine,
      cwd: resolve('examples', 'demo-node-container'),
    });
  run(OLD, ['create', name, '--dev', '--docker']);
  startOld(name, () => start(OLD));
  fill(name);
  deploy(OLD);
  const before = await facts(OLD);
  console.log(before);
  assert.equal(before['deployed app answers'], '200');

  assert.match(upgrade(name, ['--yes'], { code: 1 }).err, /is running\. Stop it first/);
  stop(OLD, name);
  // What only the old system has: files, a package, one with a fixed version, one without a name in Alpine.
  const { out } = inside(
    distroOf(name),
    `set -e
mkdir -p /home/me; echo mine > /home/me/note; echo mine > /etc/mine.conf
apk add -q --no-progress tree fish; apk add -q --no-progress -t .mine file
fish=$(apk list -I fish 2>/dev/null | sed 's/^fish-\\([^ ]*\\) .*/\\1/'); apk add -q --no-progress "fish=$fish"
grep -e '^fish=' -e '^[.]mine' /etc/apk/world`
  );
  const gone = out.trim().split(/\s+/);
  say('packages that 3.23 does not have', gone.join(' '));
  assert.equal(gone.length, 2);

  const missing = upgrade(name, ['--yes'], { code: 1 }).err;
  quote(missing);
  for (const each of gone) assert.ok(missing.includes(`--without '${each}'`), each);
  assert.ok(!missing.includes('tree'));
  const without = gone.flatMap((each) => ['--without', each]);
  const asked = upgrade(name, without, { code: 1 }).err;
  quote(asked);
  assert.match(asked, /nobody can be asked/);
  assert.match(asked, /installed again: tree\n/);
  assert.match(asked, /gets no security fixes/);
  assert.deepEqual(systems(name), [distroOf(name)]);

  const done = upgrade(name, ['--yes', ...without]);
  quote(done.err.slice(-1500));
  say('upgraded', `${done.took.toFixed(0)}s, old ${megabytes(join(folderOf(name), 'wsl', 'ext4.vhdx'))}`);
  assert.deepEqual(systems(name).sort(), [systemOf(name), distroOf(name)].sort());
  start(NEW);
  assert.match(release(systemOf(name)), /^3\.23\./);
  compare('after the upgrade', before, await facts(NEW));
  assert.match(run(NEW, ['shell', name, '--', 'tree --version']).out, /tree v/);
  deploy(NEW);
  assert.equal(await samplePage(name), '200');
  const both = status(name).systems;
  assert.deepEqual(
    both.map((each) => [each.name, each.inUse, Boolean(each.dataFrom)]),
    [
      [distroOf(name), false, true],
      [systemOf(name), true, false],
    ]
  );
  quote(run(cli, ['vm', 'status', '--name', name]).out);
  stop(NEW, name);

  // An older Appliance knows only the old system, which is as it was.
  startOld(name, () => start(OLD));
  assert.match(release(distroOf(name)), /^3\.21\./);
  compare('1.70.0 after the upgrade', before, await facts(OLD));
  stop(OLD, name);

  assert.match(upgrade(name, ['--back'], { code: 1 }).err, /nobody can be asked/);
  quote(upgrade(name, ['--back', '--yes']).err);
  up(NEW, name);
  assert.match(run(NEW, ['shell', name, '--', 'cat /etc/alpine-release']).out, /^3\.21\./);
  stop(NEW, name);
  quote(upgrade(name, ['--yes']).err);
  up(NEW, name);
  assert.match(run(NEW, ['shell', name, '--', 'cat /etc/alpine-release']).out, /^3\.23\./);
  stop(NEW, name);
  say('back and forward again');

  // A file that names anything else: nothing starts, and nothing is made.
  const choice = join(folderOf(name), 'wsl-system');
  const good = readFileSync(choice);
  for (const wrong of ['', 'Ubuntu\n', `${systemOf(name)}\n\n`]) {
    writeFileSync(choice, wrong);
    assert.match(run(NEW, ['up', name], { code: 1 }).err, /does not name a system of the VM/);
    assert.match(status(name).message, /does not name a system/);
  }
  writeFileSync(choice, good);
  // Its system is gone. No empty one takes its place, and the old one waits for the word of a person.
  wsl(['--unregister', systemOf(name)]);
  const lost = run(NEW, ['up', name, '--timeout', '60'], { code: 1 }).err;
  quote(lost.slice(-900));
  assert.match(lost, /so nothing was started or made/);
  assert.match(status(name).message, /--back/);
  assert.deepEqual(systems(name), [distroOf(name)]);
  upgrade(name, ['--back', '--yes']);
  start(NEW);
  compare('back after the new system was lost', before, await facts(NEW));
  stop(NEW, name);
  run(cli, ['vm', 'delete', '--name', name]);
  assert.deepEqual(systems(name), []);
  assert.ok(!existsSync(folderOf(name)));
  // Exactly the files of the person: none of ours is called theirs. The last is from `docker build`.
  assert.match(asked, /no package brought are in: \/etc \(1\), \/home\/me \(1\), \/root\/\.docker \(\d+\)\.\n/);
}

/** An app of one program, and the same program as a container. */
function packageOf(app, boxed) {
  const source = join(work, app);
  mkdirSync(join(source, 'payload', 'app'), { recursive: true });
  const page = join(appFolder, 'page');
  const common = {
    manifest: 'v2',
    kind: 'runnable',
    name: app,
    version: '1.0.0',
    license: 'MIT',
    publisher: { name: 'CI' },
  };
  const rest = {
    ui: { type: 'web', port: 'web' },
    ports: [{ name: 'web', guest: 8080, protocol: 'tcp', expose: 'host', primary: true }],
    mounts: [{ name: 'data', source: 'volume', guest: '/data', readOnly: false }],
  };
  let manifest;
  if (boxed) {
    const image = join(source, 'image');
    const blobs = join(image, 'blobs', 'sha256');
    mkdirSync(blobs, { recursive: true });
    const put = (bytes) => (
      writeFileSync(join(blobs, sha256(bytes)), bytes), { digest: `sha256:${sha256(bytes)}`, size: bytes.length }
    );
    const json = (value) => Buffer.from(JSON.stringify(value));
    const layerTar = join(work, 'layer.tar');
    run('tar.exe', ['-cf', layerTar, '--format', 'ustar', '-C', appFolder, 'page']);
    // Windows has no right to run a file. The header gets it, and a new sum.
    const bytes = readFileSync(layerTar);
    bytes.write('0000755\0', 100);
    bytes.write('        ', 148);
    bytes.write(
      `${bytes
        .subarray(0, 512)
        .reduce((sum, byte) => sum + byte, 0)
        .toString(8)
        .padStart(6, '0')}\0 `,
      148
    );
    const layer = put(bytes);
    const config = put(
      json({
        os: 'linux',
        architecture: 'amd64',
        config: { Entrypoint: ['/page', '1.0.0'] },
        rootfs: { type: 'layers', diff_ids: [layer.digest] },
      })
    );
    const type = 'application/vnd.oci.image';
    const manifestBlob = put(
      json({
        schemaVersion: 2,
        mediaType: `${type}.manifest.v1+json`,
        config: { mediaType: `${type}.config.v1+json`, ...config },
        layers: [{ mediaType: `${type}.layer.v1.tar`, ...layer }],
      })
    );
    writeFileSync(join(image, 'oci-layout'), '{"imageLayoutVersion":"1.0.0"}');
    writeFileSync(
      join(image, 'index.json'),
      JSON.stringify({
        schemaVersion: 2,
        manifests: [
          {
            mediaType: `${type}.manifest.v1+json`,
            ...manifestBlob,
            annotations: { 'org.opencontainers.image.ref.name': 'latest' },
          },
        ],
      })
    );
    run('tar.exe', [
      '-cf',
      join(source, 'image.tar'),
      '--format',
      'ustar',
      '-C',
      image,
      'oci-layout',
      'index.json',
      'blobs',
    ]);
    manifest = {
      ...common,
      type: 'container',
      ...rest,
      payload: { images: { 'linux/amd64': { path: 'payload/image.oci.tar' } } },
    };
  } else {
    copyFileSync(page, join(source, 'payload', 'app', 'page'));
    manifest = {
      ...common,
      type: 'binary',
      ...rest,
      payload: { targets: { 'linux/amd64': { root: 'payload/app', entrypoint: 'page', args: ['1.0.0'] } } },
    };
  }
  writeFileSync(join(source, 'appliance.json'), JSON.stringify(manifest));
  const file = join(work, `${app}.appliance.zip`);
  run(
    join(appFolder, 'appliance.exe'),
    [
      'builder',
      'package',
      '--directory',
      source,
      '--out',
      file,
      ...(boxed ? ['--image', 'linux/amd64=./image.tar'] : []),
    ],
    { cwd: source }
  );
  return file;
}

async function apps() {
  const own = join(appFolder, 'appliance.exe');
  const name = `ci-apps-${readFileSync(join(appFolder, 'id'), 'utf8')}`;
  const all = ['cipage', 'ciboxed'];
  const open = async (engine, app, path = '') => {
    const { out, err, code } = run(
      own,
      ['runtime', 'open', app, '--target', 'local', '--accept-unknown-publisher', '--print'],
      { seconds: 400, engine, code: 'any' }
    );
    if (code !== 0) return `does not open: ${err.trim().split('\n').at(-1)}`;
    try {
      const text = await (await fetch(new URL(path, out.trim()), { signal: AbortSignal.timeout(8000) })).text();
      return `${text.split(' ')[0]} ${text.split(' ')[2]}`;
    } catch (error) {
      return `no answer: ${error.message}`;
    }
  };
  const facts = async (engine) => {
    const found = {};
    for (const app of all) found[app] = await open(engine, app);
    found.volumes = run(
      engine,
      [
        'shell',
        name,
        '--root',
        '--',
        'cd /persist/runtime && find . -name line | sort | while read -r f; do stat -c "%a %u %g" "$f"; cat "$f"; done | tr "\\n" " "',
      ],
      { code: 'any' }
    ).out.trim();
    Object.assign(found, factsIn(run(engine, ['shell', name, '--root', '--', encoded(FILES)]).out));
    found['no way out for apps'] = String(
      /drop/.test(run(engine, ['shell', name, '--root', '--', 'nft list ruleset'], { code: 'any' }).out)
    );
    return found;
  };
  for (const app of all)
    run(
      own,
      [
        'runtime',
        'install',
        packageOf(app, app === 'ciboxed'),
        '--target',
        'local',
        '--accept-unknown-publisher',
        '--grant-all',
      ],
      { engine: OLD }
    );
  for (const app of all) say(app, await open(OLD, app, `/write/kept-${app}`));
  assert.match(release(distroOf(name)), /^3\.21\./);
  inside(distroOf(name), MAKE_FILES);
  const before = await facts(OLD);
  console.log(before);
  for (const app of all) assert.equal(before[app], `1.0.0 kept-${app}`);
  stop(OLD, name);
  const done = run(own, ['vm', 'upgrade', '--name', name, '--yes'], { seconds: 600 });
  quote(done.err);
  say('upgraded', `${done.took.toFixed(0)}s`);
  assert.doesNotMatch(done.err, /no package brought/);
  compare('after the upgrade', before, await facts(NEW));
  assert.match(release(systemOf(name)), /^3\.23\./);
  stop(NEW, name);
  wsl(['--terminate', systemOf(name)], { code: 'any' });
  compare('and after another start', before, await facts(NEW));
  stop(NEW, name);
}

/** Ends the Linux of WSL as a power cut would: nothing gets written any more. */
function powerCut() {
  const list = spawnSync('hcsdiag.exe', ['list'], { encoding: 'utf8' });
  const ids = [...(list.stdout ?? '').matchAll(/^([0-9a-f-]{36})[^]*?(?=^[0-9a-f-]{36}|$(?![^]))/gim)]
    .filter(([text]) => /WSL/i.test(text))
    .map(([, id]) => id);
  const killed = ids.map((id) => spawnSync('hcsdiag.exe', ['kill', id], { encoding: 'utf8' }).status);
  assert.ok(ids.length && killed.every((status) => status === 0), `no power cut: ${list.error ?? list.stdout}`);
}

/** Starts an upgrade, and calls `act` some time after it has said `phase`. Gives its exit code and words. */
function during(name, phase, wait, act) {
  return new Promise((done, failed) => {
    const child = spawn(NEW, ['upgrade', name, '--yes'], { env, stdio: ['ignore', 'ignore', 'pipe'] });
    let text = '';
    let acted;
    child.stderr.on('data', (chunk) => {
      text += chunk;
      if (acted || !text.includes(phase)) return;
      acted = sleep(wait).then(() => {
        assert.equal(child.exitCode, null, `the upgrade ended before the cut (${phase}): ${text}`);
        return act(child);
      });
      acted.catch(failed);
    });
    child.once('exit', async (code) => {
      await acted?.catch(() => {});
      done({ code, text, acted: Boolean(acted) });
    });
  });
}
/** Nothing of the engine runs any more, and WSL shares no folder of an upgrade. */
async function allQuiet(name) {
  for (const end = Date.now() + 90_000; status(name).running; await sleep(1000))
    assert.ok(Date.now() < end, 'the VM of the upgrade still runs');
  assert.equal(inside(distroOf(name), 'ls /mnt/wsl | grep appliance- || true').out, '');
}

async function cuts() {
  const name = 'upgrade-cuts';
  madeByOld(name);
  inside(distroOf(name), 'apk add -q --no-progress tree');
  const before = factsOf(OLD, name);
  console.log(before);
  stop(OLD, name);
  const end = (child) => child.kill('SIGKILL');
  const stopAtOnce = async () => {
    await untilItRuns(name, pidOf(name));
    run(NEW, ['stop', name]);
  };
  for (const [phase, wait, act, what] of [
    ['Making the new system', 300, end, 'the program ends'],
    ['Making the new system', 300, powerCut, 'power cut'],
    ['Copying your data', 3000, end, 'the program ends'],
    ['Copying your data', 3000, powerCut, 'power cut'],
    ['Installing the packages', 100, end, 'the program ends'],
    ['Starting the new system', 8000, end, 'the program ends'],
    ['Starting the new system', 8000, powerCut, 'power cut'],
    // As soon as it can be stopped, long before its start has ended.
    ['Starting the new system', 0, stopAtOnce, 'stopped by a person'],
  ]) {
    const { code, text, acted } = await during(name, phase, wait, act);
    assert.ok(acted, text);
    assert.notEqual(code, 0);
    say(`${what}: ${phase}`, text.trim().split('\n').at(-1));
    await allQuiet(name);
    assert.ok(!existsSync(join(folderOf(name), 'wsl-system')));
    if (phase.startsWith('Making')) up(NEW, name);
    else startOld(name);
    assert.match(release(distroOf(name)), /^3\.21\./);
    compare('the VM after that', before, factsOf(NEW, name));
    stop(NEW, name);
  }

  run(NEW, ['delete', name]);
  assert.deepEqual(systems(name), []);
}

/** Files that are lost or cannot be read, and others that use the VM meanwhile. */
async function lost() {
  const name = 'upgrade-lost';
  madeByOld(name);
  inside(distroOf(name), 'apk add -q --no-progress tree');
  const before = factsOf(OLD, name);
  console.log(before);
  stop(OLD, name);
  unreadable(name, before);

  // The others say that the VM is upgraded, and change nothing: first while it
  // is copied, then while its new system is tried, when it looks as if it ran.
  const settings = () =>
    ['vm.json', 'egress-policy.json', 'release-key-id'].map((file) => {
      const path = join(folderOf(name), file);
      return existsSync(path) ? readFileSync(path, 'utf8') : 'none';
    });
  run(NEW, ['egress', 'allow', 'before.example', '--name', name]);
  const saved = settings();
  const writers = [
    ['up', name, '--cluster', '--release-key-id', `ed25519:sha256:${'b'.repeat(64)}`],
    ['start', name],
    ['run', name],
    ['create', name],
    ['upgrade', name, '--yes'],
    ['delete', name],
    ['ports', name, '--web', '3000'],
    ['egress', 'wsl-mode', 'cooperative', '--name', name],
    ['egress', 'allow', 'other.example', '--name', name],
    ['creds', 'add', 'other.example', '--capture', '--name', name],
  ];
  const { code, text, acted } = await during(name, 'Copying your data', 0, async (child) => {
    const pid = pidOf(name);
    await refused(writers);
    await untilItRuns(name, pid);
    await refused([...writers.filter(([first]) => first !== 'delete'), ['shell', name, '--', 'true']]);
    assert.equal(child.exitCode, null, 'the upgrade ended too early for this test');
    assert.deepEqual(settings(), saved);
  });
  quote(text);
  assert.ok(acted, text);
  assert.equal(code, 0, text);
  assert.deepEqual(settings(), saved);
  up(NEW, name);
  compare('upgraded after all that', before, factsOf(NEW, name));
  assert.match(release(systemOf(name)), /^3\.23\./);
  stop(NEW, name);
  lostFiles(name);
  assert.match(upgrade(name, ['--delete-old'], { code: 1 }).err, /nobody can be asked/);
  assert.equal(systems(name).length, 2);
  quote(upgrade(name, ['--delete-old', '--yes']).err);
  assert.deepEqual(systems(name), [systemOf(name)]);
  up(NEW, name);
  compare('without the old system', before, factsOf(NEW, name));
  stop(NEW, name);
  assert.match(upgrade(name, ['--yes']).err, /Nothing to do/);
  run(NEW, ['delete', name]);
  assert.deepEqual(systems(name), []);
}

/** A file that the disk cannot give any more: it says that its content is far outside of the disk. */
function unreadable(name, before) {
  const distro = distroOf(name);
  const file = '/persist/trial/secret-name';
  const device = `$(awk '$2 == "/" { print $1 }' /proc/mounts | tail -n 1)`;
  inside(distro, `set -e; apk add -q --no-progress e2fsprogs-extra; head -c 100000 /dev/urandom > ${file}; sync`);
  const inode = inside(distro, `stat -c %i ${file}`).out.trim();
  const start = /^\(0-\d+\):(\d+)-/m.exec(inside(distro, `debugfs -R "stat <${inode}>" ${device} 2>/dev/null`).out)[1];
  // After a new start, so that Linux does not know the file yet and does not write it again.
  const change = (to) => {
    endWsl();
    inside(distro, `debugfs -w -R "set_inode_field <${inode}> block[5] ${to}" ${device} && sync`);
    endWsl();
  };
  change('0x7ffffff0');
  assert.notEqual(inside(distro, `cat ${file} | wc -c`).out.trim(), '100000');
  endWsl();
  const { err } = upgrade(name, ['--yes'], { code: 1 });
  quote(err.slice(-600));
  assert.match(err, /the data could not be copied/);
  assert.match(err, /was not upgraded, and is as it was before/);
  assert.doesNotMatch(err, /secret-name/);
  assert.deepEqual(systems(name), [distroOf(name)]);
  assert.ok(!existsSync(choiceOf(name)));
  change(start);
  inside(distro, `set -e; [ "$(cat ${file} | wc -c)" = 100000 ]; rm ${file}; apk del -q --no-progress e2fsprogs-extra`);
  up(NEW, name);
  compare('the VM after a file that could not be read', before, factsOf(NEW, name));
  stop(NEW, name);
}

/** The VM uses its new system. Files of it go, and the last copy is never deleted. */
function lostFiles(name) {
  const both = [systemOf(name), distroOf(name)].sort();
  const refuses = (args, text) => {
    const { err } = run(NEW, args, { code: 1 });
    quote(err.slice(-700));
    assert.match(err, text);
    assert.deepEqual(systems(name).sort(), both);
    assert.ok(statSync(diskOf(name, 'wsl')).size > 1e8);
  };
  const deleteOld = ['upgrade', name, '--delete-old', '--yes'];

  // WSL lists both systems, but the disk file of the one in use is gone.
  const disk = diskOf(name, 'wsl-3_23');
  endWsl();
  renameSync(disk, `${disk}.away`);
  assert.match(status(name).message, /The disk file of the system .* is missing.*--back$/);
  refuses(deleteOld, /nothing was deleted: The disk file of the system/);
  refuses(['upgrade', name, '--yes'], /The disk file of the system/);
  refuses(['up', name, '--timeout', '60'], /is missing, so nothing was started or made/);
  endWsl();
  assert.ok(!existsSync(disk));
  renameSync(`${disk}.away`, disk);

  // The same after going back: the newer system is still there, and can be used again.
  run(NEW, ['upgrade', name, '--back', '--yes']);
  const oldDisk = diskOf(name, 'wsl');
  endWsl();
  renameSync(oldDisk, `${oldDisk}.away`);
  assert.match(status(name).message, new RegExp(`is missing.*appliance vm upgrade --name ${name}$`));
  run(NEW, ['upgrade', name, '--yes']);
  assert.equal(readFileSync(choiceOf(name), 'utf8').trim(), systemOf(name));
  assert.ok(!existsSync(oldDisk));
  endWsl();
  renameSync(`${oldDisk}.away`, oldDisk);

  // The file that names the system in use is gone.
  const choice = choiceOf(name);
  const good = readFileSync(choice, 'utf8');
  rmSync(choice);
  const unknown = /the file that says which one it uses is missing/;
  assert.match(status(name).message, unknown);
  assert.match(run(cli, ['vm', 'status', '--name', name]).out, unknown);
  refuses(deleteOld, unknown);
  refuses(['up', name, '--timeout', '60'], unknown);
  run(NEW, ['upgrade', name, '--back', '--yes']);
  assert.equal(readFileSync(choice, 'utf8').trim(), distroOf(name));
  rmSync(choice);
  run(NEW, ['upgrade', name, '--yes']);
  assert.equal(readFileSync(choice, 'utf8'), good);
  assert.ok(!status(name).message);

  // As if the change was an hour ago, and somebody used the old system since then.
  assert.ok(!status(name).systems.some((each) => each.usedSince));
  const now = new Date();
  utimesSync(choice, now, new Date(now.getTime() - 3_600_000));
  inside(distroOf(name), 'echo later > /persist/later; sync');
  endWsl();
  assert.match(run(cli, ['vm', 'status', '--name', name]).out, /was used after the VM had changed.*--back/);
  assert.match(up(NEW, name).err, /Note: 'appliance-vm-.*was used after/);
  stop(NEW, name);
  refuses(deleteOld, /This is asked also with --yes/);
  inside(distroOf(name), 'rm /persist/later');
  endWsl();
  utimesSync(choice, now, new Date());
  say('nothing was deleted when files were missing');
}

function smallDrive() {
  const file = join(work, 'drive.vhdx');
  const script = join(work, 'diskpart.txt');
  writeFileSync(
    script,
    `create vdisk file="${file}" maximum=14000 type=expandable\nattach vdisk\ncreate partition primary\nformat fs=ntfs quick\nassign letter=V\n`
  );
  const { status: code, stdout } = spawnSync('diskpart.exe', ['/s', script], { encoding: 'utf8' });
  assert.equal(code, 0, stdout);
  return 'V:\\home';
}
async function disk() {
  const name = 'upgrade-disk';
  const filler = 'V:\\filler';
  const free = () => Number(run('powershell.exe', ['-NoProfile', '-Command', '(Get-PSDrive V).Free']).out);
  const leave = (bytes) => run('fsutil.exe', ['file', 'createnew', filler, String(free() - bytes)]);
  madeByOld(name);
  const before = factsOf(OLD, name);
  stop(OLD, name);
  const size = statSync(join(folderOf(name), 'wsl', 'ext4.vhdx')).size;
  leave(size + 1.8e9);
  const { err } = upgrade(name, ['--yes'], { code: 1 });
  quote(err);
  assert.match(err, /there is not enough free space for a second system/);
  assert.deepEqual(systems(name), [distroOf(name)]);
  rmSync(filler);
  say('free, and size of the VM', `${free()} ${size}`);
  const { code, text, acted } = await during(name, 'Copying your data', 500, () => leave(100e6));
  quote(text);
  assert.ok(acted, text);
  assert.notEqual(code, 0);
  rmSync(filler);
  await allQuiet(name);
  assert.deepEqual(systems(name), [distroOf(name)]);
  startOld(name);
  compare('the VM after a disk that was full', before, factsOf(OLD, name));
  stop(OLD, name);
  upgrade(name, ['--yes']);
  up(NEW, name);
  compare('upgraded with enough space', before, factsOf(NEW, name));
  stop(NEW, name);

  // Nobody is asked here, so it says what goes and does it.
  const says = status(name).alsoDeleted;
  assert.match(
    says,
    new RegExp(`^This also deletes the kept old system '${distroOf(name)}' \\([0-9.]+ GB\\) and the data in it`)
  );
  const engine = (args, code = 0) => run(NEW, ['delete', name, ...args], { code });
  // Also when the definition of the VM is damaged, and `status` fails.
  const definition = join(folderOf(name), 'vm.json');
  const good = readFileSync(definition);
  writeFileSync(definition, '{');
  run(NEW, ['status', name], { code: 1 });
  assert.equal(engine(['--what']).out.trim(), says);
  writeFileSync(definition, good);
  // One who was asked before the upgrade had ended has not agreed to this.
  const { err: refusal } = engine(['--told='], 1);
  quote(refusal);
  assert.ok(refusal.includes('nothing was deleted') && refusal.includes(says), refusal);
  assert.equal(systems(name).length, 2);
  assert.ok(run(cli, ['vm', 'delete', '--name', name]).err.includes(says));
  assert.deepEqual(systems(name), []);
  assert.ok(!existsSync(folderOf(name)));
}

try {
  say('the engine of 1.70.0', run(OLD, ['--version']).out.trim());
  await { cluster, apps, cuts, lost, disk }[scenario]();
  say('passed');
} catch (error) {
  console.error(error.stack.slice(0, 8000));
  const vms = join(home, '.appliance', 'vm');
  for (const name of existsSync(vms) ? readdirSync(vms) : []) {
    for (const file of ['host.log', 'console.log']) {
      const path = join(vms, name, file);
      if (existsSync(path)) console.error(`--- end of ${file}\n${readFileSync(path, 'utf8').slice(-4000)}`);
    }
  }
  process.exitCode = 1;
}
spawnSync('wsl.exe', ['--shutdown'], { stdio: 'ignore', timeout: 60_000 });
