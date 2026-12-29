// A trial, not a part of the product: moves a Windows VM from Alpine 3.21 to
// 3.23 and says what is left of its data and apps, also after a cut.
//
//   node windows-alpine-upgrade-trial.mjs <cluster|apps|cuts|moves|packaging|update-cluster|update-apps> <folder of 1.70.0> <engine> <cli> <server> <folder of build.mjs>
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  closeSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { get } from 'node:http';
import { join, resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';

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
const work = mkdtempSync(join(process.env.RUNNER_TEMP, 'upgrade-trial-'));
const home = join(work, 'home');
mkdirSync(home);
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
const strange = [];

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
function compare(what, before, after) {
  const names = [...new Set([...Object.keys(before), ...Object.keys(after)])];
  const other = names.filter((name) => before[name] !== after[name]);
  say(
    what,
    other.length ? `${other.length} of ${names.length} facts are different` : `all ${names.length} facts are the same`
  );
  for (const name of other) console.log(`        ${name}: ${before[name]}  ->  ${after[name]}`);
  if (other.length) strange.push(`${what}: ${other.join(', ')}`);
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
for i in $(seq 120); do docker info >/dev/null 2>&1 && break; sleep 1; done
mkdir -p /tmp/c; echo ${Buffer.from(DOCKERFILE).toString('base64')} | base64 -d > /tmp/c/Dockerfile
docker build -q -t own:1 /tmp/c
docker volume create keep; docker run --rm -v keep:/v own:1 sh -c 'echo in-volume > /v/note'
docker run -d --name web --restart always -v keep:/v own:1 sleep 1000000
apk add --no-progress -q jq
`;
const DOCKER = `
for i in $(seq 120); do docker info >/dev/null 2>&1 && [ "$(docker inspect -f '{{.State.Running}}' web 2>/dev/null)" = true ] && break; sleep 1; done
fact 'docker images' "docker images --format '{{.Repository}}:{{.Tag}} {{.ID}}' | sort"
fact 'an emptied folder in an image' "docker run --rm own:1 ls /d"
fact 'a file right in an image' "docker run --rm own:1 getcap /bb"
fact 'docker volume' "docker run --rm -v keep:/v own:1 cat /v/note"
fact 'container that starts by itself' "docker inspect -f '{{.State.Running}}' web"
fact 'network of a container' "docker run --rm own:1 sh -c 'wget -qO- -T8 http://example.com | head -c 15'"
fact 'package a person added' "echo '[1]' | jq '.[0]'"
fact 'node' "node -e 'console.log(1)'"
fact 'login user' "su appliance -c 'id -un; docker ps -q | wc -l'"
`;
const VERSIONS =
  'cat /etc/alpine-release; apk --version | cut -d, -f1; for p in docker containerd runc nodejs openssl; do apk info -e -v $p 2>/dev/null; done';

const versions = (distro) => inside(distro, VERSIONS, { code: 'any' }).out.trim().split('\n').join(' ');

/** The way that the plan has: the packages of the VM, in place. */
const UPGRADE = `set -eu
echo "PHASE sources"
[ -f /etc/apk/world.before ] || cp /etc/apk/world /etc/apk/world.before
sed -i 's/=.*//' /etc/apk/world
for part in main community; do echo "https://dl-cdn.alpinelinux.org/alpine/v3.23/$part"; done > /etc/apk/repositories
echo "PHASE update"; apk update --no-progress
echo "PHASE apk itself"; apk add --no-progress --upgrade apk-tools
echo "PHASE all"; apk upgrade --no-progress --available
sync; grep -q "^3[.]23" /etc/alpine-release || { echo "error: it is still $(cat /etc/alpine-release)"; exit 9; }
echo "PHASE done"
`;
function upgrade(distro, what = 'upgrade in place') {
  const { out, err, took, code } = inside(distro, UPGRADE, { seconds: 600, code: 'any' });
  say(what, `exit ${code} in ${took.toFixed(1)}s, ${versions(distro)}`);
  const words = `${out}\n${err}`.split('\n').filter((line) => /error|warn|conflict|unable|fail/i.test(line));
  for (const line of words.slice(0, 12)) console.log(`        ${line}`);
  if (code !== 0) console.log(out.slice(-3000), err.slice(-2000));
  return code === 0;
}
const HEALTH = `
fact() { echo "FACT $1=$(eval "$2" 2>&1 | tr '\\n' ' ' | cut -c1-400)"; }
fact 'packages that need a repair' "apk fix --simulate 2>&1 | grep -c '^([0-9]'"
fact 'system files that differ from their package' "apk audit --system 2>/dev/null | wc -l"
fact 'left over files' "find / -xdev -name '.apk.*' -not -path '/proc/*' | wc -l"
fact 'settings that were kept beside new ones' "find /etc -name '*.apk-new' | tr '\\n' ' '"
fact 'programs without their library' "for f in /usr/bin/* /usr/sbin/* /bin/* /sbin/*; do [ -f \\$f ] && ldd \\$f 2>&1 | grep -q 'Error loading\\|not found' && echo \\$f; done | head -5"
`;
const health = (distro) => {
  for (const [name, value] of Object.entries(factsIn(inside(distro, HEALTH, { code: 'any', seconds: 200 }).out)))
    console.log(`        ${name}: ${value || 'none'}`);
};

/** A copy of the whole VM, and proof that it can be used. */
function copyOf(name, before) {
  const distro = distroOf(name);
  wsl(['--terminate', distro], { code: 'any' });
  const disk = join(folderOf(name), 'wsl', 'ext4.vhdx');
  say('disk file of the VM', existsSync(disk) ? megabytes(disk) : readdirSync(join(folderOf(name), 'wsl')).join(' '));
  const tar = join(work, `${name}.tar`);
  const one = wsl(['--export', distro, tar], { seconds: 900 });
  say('copy as tar', `${one.took.toFixed(1)}s, ${megabytes(tar)}`);
  const vhd = join(work, `${name}.vhdx`);
  // The disk file is still in use for a while after the VM has ended.
  let two;
  const waited = Date.now();
  do {
    two = wsl(['--export', distro, vhd, '--format', 'vhd'], { seconds: 900, code: 'any' });
    if (two.code !== 0) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 3000);
  } while (two.code !== 0 && Date.now() - waited < 90_000);
  say('the disk file was free after', `${((Date.now() - waited) / 1000 - two.took).toFixed(0)}s`);
  say(
    'copy as disk file',
    two.code === 0 ? `${two.took.toFixed(1)}s, ${megabytes(vhd)}` : `not possible: ${two.out}${two.err}`.trim()
  );
  if (before) {
    for (const [kind, file, extra] of [
      ['tar', tar, []],
      ['disk file', vhd, ['--vhd']],
    ]) {
      if (!existsSync(file)) continue;
      const temporary = `${distro}-check`;
      const { took } = wsl(['--import', temporary, join(work, `check-${kind[0]}`), file, '--version', '2', ...extra], {
        seconds: 900,
      });
      compare(`the copy as ${kind}, imported in ${took.toFixed(1)}s`, before, factsIn(inside(temporary, FILES).out));
      wsl(['--unregister', temporary]);
    }
  }
  return { tar, vhd };
}
function goBack(name, copy) {
  const distro = distroOf(name);
  wsl(['--terminate', distro], { code: 'any' });
  wsl(['--unregister', distro], { code: 'any' });
  const extra = copy.endsWith('.vhdx') ? ['--vhd'] : [];
  const { took } = wsl(['--import', distro, join(folderOf(name), 'wsl'), copy, '--version', '2', ...extra], {
    seconds: 900,
  });
  say('back to the copy', `${took.toFixed(1)}s, ${versions(distro)}`);
}

class Cut extends Error {}
const rename = (from, to) =>
  run('powershell.exe', [
    '-NoProfile',
    '-Command',
    `$k = Get-ChildItem HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Lxss | Where-Object { $_.GetValue('DistributionName') -eq '${from}' }; if (-not $k) { exit 3 }; Set-ItemProperty -Path $k.PSPath -Name DistributionName -Value '${to}'`,
  ]);

/** The other way: a new system beside the old one, and the data copied into it. */
async function move(name, cutAt = '') {
  const cutHere = (point, how) => {
    if (cutAt !== point) return;
    say('cut', how === 'power' ? powerCut() : 'the program ends');
    throw new Cut(point);
  };
  const distro = distroOf(name);
  const next = `${distro}-next`;
  const started = Date.now();
  const assets = join(home, '.appliance', 'vm', 'images', 'wsl-assets');
  let rootfs = existsSync(assets) && readdirSync(assets).find((file) => file.includes('-3.23.'));
  rootfs = rootfs ? join(assets, rootfs) : join(work, 'rootfs.tar.gz');
  if (!existsSync(rootfs)) {
    const url = 'https://dl-cdn.alpinelinux.org/alpine/v3.23/releases/x86_64/alpine-minirootfs-3.23.8-x86_64.tar.gz';
    writeFileSync(rootfs, Buffer.from(await (await fetch(url)).arrayBuffer()));
  }
  wsl(['--terminate', distro], { code: 'any' });
  // What an attempt before this one has left is of no use.
  if (distros().includes(next)) wsl(['--unregister', next], { code: 'any' });
  rmSync(join(folderOf(name), 'next'), { recursive: true, force: true });
  if (cutAt === 'import') {
    const importing = spawn('wsl.exe', ['--import', next, join(folderOf(name), 'next'), rootfs, '--version', '2'], {
      stdio: 'ignore',
      env,
    });
    await sleep(900);
    say('the import', importing.exitCode === null ? 'was still running' : 'was ready already');
    cutHere('import', 'power');
  }
  wsl(['--import', next, join(folderOf(name), 'next'), rootfs, '--version', '2'], { seconds: 300 });
  // All distros are in one Linux, and share this folder. The old one stays as it is.
  const holder = spawn(
    'wsl.exe',
    [
      '-d',
      distro,
      '--user',
      'root',
      '--exec',
      '/bin/sh',
      '-c',
      'mkdir -p /mnt/wsl/trial && mount --bind -o ro / /mnt/wsl/trial && sleep 900',
    ],
    { stdio: 'ignore', env }
  );
  const script = `set -e
for i in $(seq 30); do [ -d /mnt/wsl/trial/persist ] && break; sleep 1; done
apk add -q --no-progress coreutils
cd /mnt/wsl/trial
cp -a --reflink=auto persist /persist
[ ! -d var/lib/appliance-control-plane ] || cp -a var/lib/appliance-control-plane /var/lib/
rm -rf /persist/apk-cache
sync; du -sm /persist | cut -f1; cat etc/apk/world.before etc/apk/world 2>/dev/null | sort -u | tr '\\n' ' '`;
  if (cutAt === 'copy') {
    const copying = spawn('wsl.exe', ['-d', next, '--user', 'root', '--exec', '/bin/sh', '-s'], { env });
    copying.stdin.end(script);
    const size = () => Number(inside(next, 'du -sm /persist 2>/dev/null | cut -f1', { code: 'any' }).out) || 0;
    for (const end = Date.now() + 60_000; size() < 30 && copying.exitCode === null && Date.now() < end; );
    say('the copying', `${copying.exitCode === null ? 'was still running' : 'was ready already'}, ${size()} MB there`);
    holder.kill();
    cutHere('copy', 'power');
  }
  const { out } = inside(next, script, { seconds: 900 });
  say(
    'new system with the data copied',
    `${((Date.now() - started) / 1000).toFixed(1)}s, MB and packages of the old one: ${out.trim().split('\n').join(' | ')}`
  );
  inside(distro, 'umount /mnt/wsl/trial', { code: 'any' });
  holder.kill();
  for (const each of [distro, next]) wsl(['--terminate', each], { code: 'any' });
  // Two changes of a name: until the first, nothing has happened to the VM.
  cutHere('before the names');
  rename(distro, `${distro}-before`);
  cutHere('between the names', 'power');
  rename(next, distro);
  say('the names are changed', distros().join(' '));
  say('the VM now has', versions(distro));
}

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
  const name = 'trial-cluster';
  const flags = ['vm', 'up', '--cluster', '--allow-unsigned', '--name', name];
  const facts = async (engine) => {
    const found = factsIn(
      run(
        engine,
        ['shell', name, '--root', '--', `echo ${Buffer.from(FILES + DOCKER).toString('base64')} | base64 -d | sh`],
        { seconds: 300 }
      ).out
    );
    let page = '';
    for (const end = Date.now() + 240_000; Date.now() < end; await sleep(3000))
      if ((page = await samplePage(name)) === '200') break;
    found['deployed app answers'] = page;
    found['key of the cluster'] = String(
      /Server reachable/.test(run(cli, ['whoami', '--profile', `microvm-${name}`], { engine, code: 'any' }).out)
    );
    found['kubernetes objects'] = run(
      engine,
      [
        'shell',
        name,
        '--root',
        '--',
        "k3s kubectl get deploy,svc,ingress,secret,pvc -A -o name 2>/dev/null | grep -v 'helm\\|node-password' | sort | sha256sum | cut -c1-16",
      ],
      { seconds: 60, code: 'any' }
    ).out.trim();
    return found;
  };
  const deploy = (engine) =>
    run(cli, ['deploy', 'sample', 'ci', '--profile', `microvm-${name}`, '--yes'], {
      seconds: 300,
      engine,
      cwd: resolve('examples', 'demo-node-container'),
    });
  run(OLD, ['create', name, '--dev', '--docker']);
  run(cli, flags, { seconds: 400, engine: OLD });
  say('made by 1.70.0', versions(distroOf(name)));
  inside(distroOf(name), MAKE_FILES);
  run(OLD, ['shell', name, '--root', '--', `echo ${Buffer.from(MAKE_DOCKER).toString('base64')} | base64 -d | sh`], {
    seconds: 300,
  });
  deploy(OLD);
  const before = await facts(OLD);
  console.log(before);
  stop(OLD, name);
  if (scenario.startsWith('update')) {
    for (const what of ['first', 'second']) {
      const { took, out } = run(cli, flags, { seconds: 400 });
      say(`the ${what} start with this version`, `${took.toFixed(1)}s, ${versions(distroOf(name))}`);
      console.log(
        out
          .split('\n')
          .filter((line) => /ready|reachable|is up/.test(line))
          .join('\n')
      );
      compare(`after the ${what} start with this version`, before, await facts(NEW));
      deploy(NEW);
      say('deployed again', await samplePage(name));
      stop(NEW, name);
    }
    return;
  }
  const copy = copyOf(name, factsIn(inside(distroOf(name), FILES).out));

  if (upgrade(distroOf(name))) {
    health(distroOf(name));
    wsl(['--terminate', distroOf(name)]);
    const { took } = run(cli, flags, { seconds: 400 });
    say('first start after it', `${took.toFixed(1)}s, ${versions(distroOf(name))}`);
    compare('after the upgrade in place', before, await facts(NEW));
    deploy(NEW);
    say('deployed again', await samplePage(name));
    stop(NEW, name);
    up(NEW, name);
    compare('and after another start', before, await facts(NEW));
    stop(NEW, name);
  }
  for (const file of [copy.tar, copy.vhd]) {
    if (!existsSync(file)) continue;
    goBack(name, file);
    run(cli, flags, { seconds: 400, engine: OLD });
    compare(`1.70.0 with the copy ${file.slice(-4)}`, before, await facts(OLD));
    stop(OLD, name);
  }
  await move(name);
  const { took } = run(cli, flags, { seconds: 400 });
  say('first start of the new system', `${took.toFixed(1)}s, ${versions(distroOf(name))}`);
  compare('after the move', before, await facts(NEW));
  deploy(NEW);
  say('deployed again', await samplePage(name));
  stop(NEW, name);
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
    Object.assign(
      found,
      factsIn(
        run(engine, ['shell', name, '--root', '--', `echo ${Buffer.from(FILES).toString('base64')} | base64 -d | sh`])
          .out
      )
    );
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
  say('made by 1.70.0', versions(distroOf(name)));
  inside(distroOf(name), MAKE_FILES);
  const before = await facts(OLD);
  console.log(before);
  stop(OLD, name);
  if (scenario.startsWith('update')) {
    for (const what of ['first', 'second']) {
      compare(`after the ${what} start with this version`, before, await facts(NEW));
      say('it has', versions(distroOf(name)));
      for (const app of all) {
        const { code } = run(own, ['runtime', 'stop', app, '--target', 'local'], { code: 'any' });
        say(`${app}: stopped (${code}), opened again`, await open(NEW, app));
      }
      stop(NEW, name);
    }
    return;
  }
  const copy = copyOf(name, factsIn(inside(distroOf(name), FILES).out));
  if (upgrade(distroOf(name))) {
    health(distroOf(name));
    wsl(['--terminate', distroOf(name)]);
    compare('after the upgrade in place', before, await facts(NEW));
    say('it has now', versions(distroOf(name)));
    stop(NEW, name);
    compare('and after another start', before, await facts(NEW));
    stop(NEW, name);
  }
  goBack(name, copy.tar);
  compare('1.70.0 with the copy', before, await facts(OLD));
  stop(OLD, name);
  await move(name);
  compare('after the move', before, await facts(NEW));
  say('it has now', versions(distroOf(name)));
  stop(NEW, name);
}

/** Ends the Linux of WSL as a power cut would: nothing gets written any more. */
function powerCut() {
  const list = spawnSync('hcsdiag.exe', ['list'], { encoding: 'utf8' });
  const ids = [...(list.stdout ?? '').matchAll(/^([0-9a-f-]{36})[^]*?(?=^[0-9a-f-]{36}|$(?![^]))/gim)]
    .filter(([text]) => /WSL/i.test(text))
    .map(([, id]) => id);
  const killed = ids.map((id) => spawnSync('hcsdiag.exe', ['kill', id], { encoding: 'utf8' }).status);
  return ids.length && killed.every((status) => status === 0)
    ? 'power cut'
    : `no power cut (${list.error?.message ?? list.stdout?.trim()} ${killed})`;
}

/** Starts it, and ends it when `at` says so. Gives what it had said by then. */
function cutDuring(distro, at, how) {
  return new Promise((done) => {
    const child = spawn('wsl.exe', ['-d', distro, '--user', 'root', '--exec', '/bin/sh', '-s'], { env });
    let text = '';
    let cut;
    const see = (chunk) => {
      text += chunk;
      if (cut || !at(text)) return;
      cut = how === 'power' ? powerCut() : (wsl(['--terminate', distro], { code: 'any' }), 'ended');
    };
    child.stdout.on('data', see);
    child.stderr.on('data', see);
    child.once('exit', (code) =>
      done({ cut: cut ?? 'was not cut', code, last: text.trim().split('\n').slice(-2).join(' / ').slice(0, 200) })
    );
    child.stdin.on('error', () => {});
    child.stdin.end(UPGRADE);
  });
}
/** When the packages of the big step are at this part of all. */
const part = (share) => (text) => {
  const lines = [...(text.split('PHASE all')[1] ?? '').matchAll(/\((\d+)\/(\d+)\)/g)];
  const last = lines.at(-1);
  return Boolean(last) && Number(last[1]) >= Number(last[2]) * share;
};

async function cuts() {
  const name = 'trial-cuts';
  const distro = distroOf(name);
  const facts = (engine) =>
    factsIn(
      run(
        engine,
        ['shell', name, '--root', '--', `echo ${Buffer.from(FILES + DOCKER).toString('base64')} | base64 -d | sh`],
        { seconds: 300 }
      ).out
    );
  run(OLD, ['create', name, '--dev', '--docker']);
  up(OLD, name);
  say('made by 1.70.0', versions(distro));
  inside(distro, MAKE_FILES);
  run(OLD, ['shell', name, '--root', '--', `echo ${Buffer.from(MAKE_DOCKER).toString('base64')} | base64 -d | sh`], {
    seconds: 300,
  });
  const before = facts(OLD);
  console.log(before);
  stop(OLD, name);
  const { tar, vhd } = copyOf(name);
  const base = existsSync(vhd) ? vhd : tar;

  for (const [what, at, how, then] of [
    ['while the list of packages comes', (text) => text.includes('PHASE update'), 'end', 'go on'],
    ['while apk replaces itself', (text) => /PHASE apk itself[^]*\(\d+\/\d+\)/.test(text), 'power', 'go on'],
    ['after half of the packages', part(0.5), 'end', 'go on'],
    ['after half of the packages', part(0.5), 'power', 'go on'],
    ['after nearly all packages', part(0.95), 'power', 'go on'],
    ['after half of the packages', part(0.5), 'power', 'start 1.70.0'],
    ['after half of the packages', part(0.5), 'power', 'start this version'],
  ]) {
    console.log(`\n=== cut ${what} (${how}), then ${then}`);
    try {
      goBack(name, base);
      const result = await cutDuring(distro, at, how);
      say(result.cut, `${result.code}, last words: ${result.last}`);
      await sleep(3000);
      const probe = inside(distro, `echo alive; ${VERSIONS}`, { code: 'any', seconds: 60 });
      say(
        'it starts by itself',
        `${probe.code}: ${`${probe.out} ${probe.err}`.trim().split('\n').join(' ').slice(0, 300)}`
      );
      health(distro);
      if (then === 'go on') {
        if (!upgrade(distro, 'the upgrade again')) continue;
        health(distro);
        wsl(['--terminate', distro], { code: 'any' });
        up(NEW, name);
        compare(`cut ${what} (${how}), upgraded again`, before, facts(NEW));
        stop(NEW, name);
      } else {
        const engine = then === 'start 1.70.0' ? OLD : NEW;
        const started = run(engine, ['up', name, '--timeout', '200'], { seconds: 220, code: 'any' });
        say(then, `exit ${started.code}: ${started.err.trim().split('\n').slice(-2).join(' ')}`);
        if (started.code === 0) compare(`cut and only started (${then})`, before, facts(engine));
        say('it has now', versions(distro));
        stop(engine, name);
      }
    } catch (error) {
      strange.push(`cut ${what} (${how}), ${then}: ${error.message.split('\n')[0]}`);
      console.log(error.message.slice(0, 3000));
      run(NEW, ['stop', name], { code: 'any' });
    }
  }

  console.log('\n=== cut while the copy is made');
  goBack(name, base);
  const partly = join(work, 'partly.tar');
  const exporting = spawn('wsl.exe', ['--export', distro, partly], { stdio: 'ignore', env });
  await sleep(1500);
  say('ended', `${exporting.exitCode === null ? powerCut() : 'it was ready already'}`);
  exporting.kill();
  await sleep(3000);
  say('what is there of the copy', existsSync(partly) ? `${megabytes(partly)} of ${megabytes(tar)}` : 'nothing');
  if (existsSync(partly)) {
    const { code, out, err } = wsl(['--import', `${distro}-partly`, join(work, 'partly'), partly, '--version', '2'], {
      code: 'any',
      seconds: 300,
    });
    say('a part of a copy is imported', `exit ${code} ${out}${err}`.trim());
    if (code === 0)
      compare(
        'a part of a copy, taken for a whole one',
        factsIn(inside(distro, FILES).out),
        factsIn(inside(`${distro}-partly`, FILES, { code: 'any' }).out)
      );
    wsl(['--unregister', `${distro}-partly`], { code: 'any' });
  }
  up(OLD, name);
  compare('the VM after a copy that was cut', before, facts(OLD));
  stop(OLD, name);

  console.log('\n=== cut on the way back');
  wsl(['--unregister', distro]);
  const importing = spawn('wsl.exe', ['--import', distro, join(folderOf(name), 'wsl'), tar, '--version', '2'], {
    stdio: 'ignore',
    env,
  });
  await sleep(1500);
  say('ended', `${importing.exitCode === null ? powerCut() : 'it was ready already'}`);
  importing.kill();
  await sleep(3000);
  say('distros now', distros().join(' ') || 'none');
  const half = inside(distro, FILES, { code: 'any' });
  compare(
    'a VM that is only partly back',
    before['file count'] ? { 'file count': before['file count'], 'file content': before['file content'] } : {},
    half.code === 0
      ? (({ 'file count': a, 'file content': b }) => ({ 'file count': a, 'file content': b }))(factsIn(half.out))
      : { state: 'not there' }
  );
  goBack(name, tar);
  up(OLD, name);
  compare('back at the second try', before, facts(OLD));
  stop(OLD, name);
}

/** The other way, cut at each of its steps. The VM must be as before, and a second try must do. */
async function moves() {
  const name = 'trial-moves';
  const distro = distroOf(name);
  const facts = (engine) =>
    factsIn(
      run(
        engine,
        ['shell', name, '--root', '--', `echo ${Buffer.from(FILES + DOCKER).toString('base64')} | base64 -d | sh`],
        { seconds: 300 }
      ).out
    );
  run(OLD, ['create', name, '--dev', '--docker']);
  up(OLD, name);
  say('made by 1.70.0', versions(distro));
  inside(distro, MAKE_FILES);
  run(OLD, ['shell', name, '--root', '--', `echo ${Buffer.from(MAKE_DOCKER).toString('base64')} | base64 -d | sh`], {
    seconds: 300,
  });
  const before = facts(OLD);
  console.log(before);
  stop(OLD, name);
  const files = factsIn(inside(distro, FILES).out);
  wsl(['--terminate', distro], { code: 'any' });
  const attempt = async (at) => {
    try {
      await move(name, at);
    } catch (error) {
      if (!(error instanceof Cut)) throw error;
      await sleep(3000);
      say('distros after the cut', distros().join(' '));
    }
  };
  for (const at of ['import', 'copy', 'before the names']) {
    console.log(`\n=== cut: ${at}`);
    await attempt(at);
    up(OLD, name);
    compare(`the VM with 1.70.0 after a cut (${at})`, before, facts(OLD));
    stop(OLD, name);
  }
  console.log('\n=== cut: between the names');
  await attempt('between the names');
  // Now no distro has the name of the VM. What does each engine make of that?
  for (const [engine, what] of [
    [OLD, '1.70.0'],
    [NEW, 'this version'],
  ]) {
    const { code, err } = run(engine, ['up', name, '--timeout', '200'], { seconds: 220, code: 'any' });
    say(`started with ${what}`, `exit ${code}: ${err.trim().split('\n').slice(-2).join(' ')}`);
    say('distros now', distros().join(' '));
    say('files in the folder of the VM', readdirSync(join(folderOf(name), 'wsl')).join(' '));
    if (code === 0) compare(`a VM without its name, started with ${what}`, before, facts(engine));
    stop(engine, name);
    if (distros().includes(distro)) wsl(['--unregister', distro]);
    for (const other of ['before', 'next'])
      compare(
        `files of the ${other} one, after ${what}`,
        files,
        factsIn(inside(`${distro}-${other}`, FILES, { code: 'any' }).out)
      );
  }
  rename(`${distro}-next`, distro);
  up(NEW, name);
  compare('the second name given afterwards', before, facts(NEW));
  say('it has now', versions(distro));
  stop(NEW, name);
  console.log('\n=== and back to the old one, by its names');
  rename(distro, `${distro}-new`);
  rename(`${distro}-before`, distro);
  up(OLD, name);
  compare('the old one with 1.70.0', before, facts(OLD));
  stop(OLD, name);
}

/** Packaging on Windows with a Docker of the computer: here it runs in a distro, and only the way to it is another. */
async function packaging() {
  const own = join(appFolder, 'appliance.exe');
  const box = 'docker-here';
  const rootfs = join(work, 'rootfs.tar.gz');
  const url = 'https://dl-cdn.alpinelinux.org/alpine/v3.23/releases/x86_64/alpine-minirootfs-3.23.8-x86_64.tar.gz';
  writeFileSync(rootfs, Buffer.from(await (await fetch(url)).arrayBuffer()));
  wsl(['--import', box, join(work, box), rootfs, '--version', '2']);
  const daemon = spawn(
    'wsl.exe',
    [
      '-d',
      box,
      '--user',
      'root',
      '--exec',
      '/bin/sh',
      '-c',
      'apk add -q --no-progress docker && exec dockerd -H tcp://0.0.0.0:2375 --tls=false >/tmp/log 2>&1',
    ],
    { stdio: 'ignore', env }
  );
  await sleep(5000);
  const address = inside(box, "ip -4 -o addr show eth0 | awk '{print $4}' | cut -d/ -f1").out.trim();
  env.DOCKER_HOST = `tcp://${address}:2375`;
  let answer;
  for (const end = Date.now() + 120_000; Date.now() < end; await sleep(3000))
    if ((answer = run('docker', ['version'], { code: 'any' })).code === 0) break;
  say('docker', answer.out.match(/Version: .*|OS\/Arch: .*/g)?.join(' ') ?? answer.err);
  answer = run('docker', ['buildx', 'version'], { code: 'any' });
  if (answer.code !== 0) {
    const plugins = join(home, '.docker', 'cli-plugins');
    mkdirSync(plugins, { recursive: true });
    const from = 'https://github.com/docker/buildx/releases/download/v0.30.1/buildx-v0.30.1.windows-amd64.exe';
    writeFileSync(join(plugins, 'docker-buildx.exe'), Buffer.from(await (await fetch(from)).arrayBuffer()));
    answer = run('docker', ['buildx', 'version']);
  }
  say('buildx', answer.out.trim());
  const source = join(work, 'cibuilt');
  mkdirSync(source);
  copyFileSync(join(appFolder, 'page'), join(source, 'page'));
  writeFileSync(
    join(source, 'Dockerfile'),
    'FROM scratch\nCOPY --chmod=755 page /page\nENTRYPOINT ["/page", "1.0.0"]\n'
  );
  writeFileSync(
    join(source, 'appliance.json'),
    JSON.stringify({
      manifest: 'v2',
      kind: 'runnable',
      name: 'cibuilt',
      version: '1.0.0',
      license: 'MIT',
      publisher: { name: 'CI' },
      type: 'container',
      ui: { type: 'web', port: 'web' },
      ports: [{ name: 'web', guest: 8080, protocol: 'tcp', expose: 'host', primary: true }],
      mounts: [{ name: 'data', source: 'volume', guest: '/data', readOnly: false }],
      payload: { images: { 'linux/amd64': { path: 'payload/image.oci.tar' } } },
    })
  );
  const file = join(work, 'cibuilt.appliance.zip');
  // In the folder of the app, without --vm, as a person does it.
  const made = run(own, ['package', '--out', file], { cwd: source, seconds: 300, code: 'any' });
  say('appliance package', `exit ${made.code}, ${existsSync(file) ? megabytes(file) : 'no file'}`);
  console.log(`${made.out}\n${made.err}`.slice(-2500));
  if (made.code !== 0) throw new Error('it was not packaged');
  run(own, ['runtime', 'install', file, '--target', 'local', '--accept-unknown-publisher', '--grant-all'], {
    seconds: 300,
  });
  const { out } = run(
    own,
    ['runtime', 'open', 'cibuilt', '--target', 'local', '--accept-unknown-publisher', '--print'],
    {
      seconds: 400,
    }
  );
  const text = await (await fetch(new URL('/write/hello', out.trim()), { signal: AbortSignal.timeout(8000) })).text();
  say('the app answers', text);
  daemon.kill();
}

try {
  say('the engine of 1.70.0', run(OLD, ['--version']).out.trim());
  await { cluster, apps, cuts, moves, packaging, 'update-cluster': cluster, 'update-apps': apps }[scenario]();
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
console.log(`\nWhat was different:\n${strange.map((line) => `- ${line}`).join('\n') || 'nothing'}`);
spawnSync('wsl.exe', ['--shutdown'], { stdio: 'ignore', timeout: 60_000 });
for (const file of existsSync(work) ? readdirSync(work).filter((each) => /\.(tar|vhdx)$/.test(each)) : [])
  rmSync(join(work, file), { force: true });
