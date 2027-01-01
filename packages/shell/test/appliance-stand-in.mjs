#!/usr/bin/env node
// Stands in for the `appliance` command in tests. A "virtual machine" is a
// folder under $HOME, and its shell is a real terminal running the local
// bash, so the shell's own protocol is tested against the real thing.

import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';

const args = process.argv.slice(2);
const root = join(process.env.HOME, '.appliance', 'vm');
const at = args.indexOf('--name');
const name = at < 0 ? '' : args[at + 1];
const file = join(root, name, 'vm.json');
/** Where the key store and what agents were told are kept. */
const keys = join(process.env.HOME, 'keys');
const option = (name) => args[args.indexOf(name) + 1];
/** Windows refuses to replace a file while another has it open, or to open one being replaced: soon it won't. */
const insist = (act) => {
  for (const end = Date.now() + 5000; ; ) {
    try {
      return act();
    } catch (error) {
      if (!['EPERM', 'EACCES', 'EBUSY'].includes(error.code) || Date.now() > end) throw error;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5);
    }
  }
};
const read = () => JSON.parse(insist(() => readFileSync(file, 'utf8')));
/** All at once, as others may be reading it. */
const write = (machine) => {
  writeFileSync(`${file}.new`, JSON.stringify(machine));
  insist(() => renameSync(`${file}.new`, file));
};

// Installed appliances, as `appliance runtime` keeps them.
const apps = join(process.env.HOME, 'apps.json');
const owned = () => {
  try {
    return JSON.parse(insist(() => readFileSync(apps, 'utf8')));
  } catch (error) {
    if (error.code === 'ENOENT') return {};
    throw error;
  }
};
/** All at once, as others may be reading it. */
const keep = (all) => {
  const next = `${apps}.${process.pid}`;
  writeFileSync(next, JSON.stringify(all));
  insist(() => renameSync(next, apps));
};
const refuse = (why) => {
  console.error(why);
  process.exit(1);
};
const LISTED = {
  appId: 'org.example.journal',
  name: 'Journal',
  version: '1.2.0',
  description: 'A diary that stays here.',
  license: 'MIT',
  categories: ['Writing'],
  publisher: { name: 'Example', tier: 'known' },
  bundle: { url: 'https://example.org/journal.zip', digest: 'sha256:1' },
};
// What the Catalogue has once there is this file. It is at the same address.
if (existsSync(join(process.env.HOME, 'next-release')))
  Object.assign(LISTED, { version: '1.3.0', bundle: { ...LISTED.bundle, digest: 'sha256:2' } });
const digestOf = (file) => `sha256:${createHash('sha256').update(readFileSync(file)).digest('hex')}`;
const GRANTS = [
  { id: 'mount:data', control: 'mount', value: { name: 'data', source: 'volume', access: 'read-write' } },
  { id: 'egress:example.org', control: 'egress-host', value: { host: 'example.org' } },
  { id: 'resources:runtime', control: 'resources', value: { memoryMib: 512 } },
  { id: 'mount:photos', control: 'mount', value: { name: 'photos', source: 'host', access: 'read-only' } },
];
/** Whoever is told to be slow answers once the test takes this away. */
const slowly = (name) => {
  const slow = join(process.env.HOME, name);
  if (!existsSync(slow)) return;
  renameSync(slow, `${slow}-now`);
  while (existsSync(`${slow}-now`)) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
};
function runtime([command, id, ...rest]) {
  const all = owned();
  if (command === 'search') {
    const problem = process.env.CATALOGUE_PROBLEM;
    slowly('slow-search');
    // One from before these codes has none.
    if (problem === 'none') refuse('catalogue request failed (503)');
    if (problem && !process.env.CATALOGUE_SAVED) {
      console.log(JSON.stringify({ error: { code: problem, reason: 'other' } }));
      refuse('it says why');
    }
    const verifiedAt = new Date().toISOString();
    const fetchedAt = process.env.CATALOGUE_FETCHED;
    return console.log(JSON.stringify({ entries: [LISTED], stale: false, verifiedAt, fetchedAt, problem }));
  }
  // It asks the machine, which may be off.
  if (command === 'ps') {
    const off = process.env.APPS_MACHINE === 'off';
    if (process.env.APPS_MACHINE === 'broken') refuse('the engine did not answer');
    const now = Object.entries(all).map(([appId, its]) => ({ appId, state: off ? 'stopped' : its.state }));
    return console.log(JSON.stringify(now.map((its) => ({ ...its, confirmed: true }))));
  }
  if (command === 'list') {
    slowly('slow-list');
    console.log(
      JSON.stringify(
        Object.values(all).map(({ state, granted: _, given: __, ...app }) => ({
          target: '',
          app,
          descriptor: { ui: { type: 'web' }, state },
        }))
      )
    );
    // So that a test can wait for all the lists it caused.
    return appendFileSync(join(process.env.HOME, 'listed'), 'x');
  }
  if (command === 'install') {
    const old = process.env.OLD_COMMAND;
    if (id === '--help') return console.log(`Usage: install <url>${old ? '' : ' [--expect-digest <digest>]'}`);
    let only;
    if (id === '--expect-digest') {
      if (old) refuse(`ENOENT: no such file or directory, stat '${rest[0]}'`);
      [only, id, ...rest] = rest;
      appendFileSync(join(process.env.HOME, 'folders'), `${process.cwd()}\n`);
    }
    const stranger = id !== LISTED.bundle.url;
    const app = stranger ? { ...LISTED, appId: 'org.example.own', name: 'Own' } : LISTED;
    if (stranger && !existsSync(id)) {
      console.log(JSON.stringify({ error: { code: 'no-file' } }));
      refuse(`no such file: ${id}`);
    }
    const digest = stranger ? digestOf(id) : app.bundle.digest;
    if (only && only !== digest) {
      console.log(JSON.stringify({ error: { code: 'changed' } }));
      refuse('Install refused: expected another one.');
    }
    // A yes that was said about another app than the one it replaces now is asked for again.
    const there = all[app.appId];
    const named = rest[rest.indexOf('--expect-replaced') + 1];
    const isAgreed = rest.includes('--accept-unknown-publisher') && named === (there ? there.digest : 'none');
    if (stranger && !isAgreed) {
      const replaces = there ? { name: there.name, version: there.version, digest: there.digest } : null;
      const asked = { name: 'Own', publisher: 'Someone', signature: 'missing', digest, replaces };
      refuse(`UNKNOWN_PUBLISHER:${JSON.stringify(asked)}`);
    }
    if (!rest.includes('--grant-selection')) {
      const grants = GRANTS.slice(0, 2);
      const asked = { appId: app.appId, grants, requiredGrantIds: ['mount:data'], ...(!old && { digest }) };
      refuse(`ENTITLEMENT_GRANT_REQUIRED:${JSON.stringify(asked)}`);
    }
    const granted = rest.filter((_, n) => rest[n - 1] === '--grant-id');
    return keep({
      ...all,
      [app.appId]: { ...app, digest, state: 'stopped', granted, given: granted },
    });
  }
  if (command === 'entitlements') {
    const [app, grant] = rest;
    if (id === 'revoke') {
      if (!rest.includes('--yes') || !all[app]?.granted.includes(grant)) refuse(`Grant '${grant}' is not active`);
      return keep({ ...all, [app]: { ...all[app], granted: all[app].granted.filter((g) => g !== grant) } });
    }
    const records = Object.values(all).map(({ appId, granted }) => ({
      appId,
      state: 'installed',
      installerId: 'desktop:2',
      grants: GRANTS.filter((g) => granted.includes(g.id)),
    }));
    if (id === 'show') {
      const now = records.find((record) => record.appId === app);
      if (!now) refuse(`No entitlement history exists for '${app}'.`);
      // All that was ever allowed, the first time it was installed, and this time.
      const before = GRANTS.filter((g) => all[app].given.includes(g.id));
      return console.log(
        JSON.stringify([{ ...now, installerId: 'desktop:1', grants: GRANTS }, { ...now, grants: before }, now])
      );
    }
    if (id === 'list') return console.log(JSON.stringify(records));
    // As the real one, which has no way to know when memory was last used.
    const unused = records.flatMap(({ appId, grants }) =>
      grants
        .filter((grant) => grant.control !== 'mount')
        .map((grant) => ({
          appId,
          grant,
          ...(grant.id.startsWith('egress') && { lastUsedAt: '2026-11-02T12:00:00Z' }),
        }))
    );
    return console.log(JSON.stringify(unused));
  }
  if (!all[id]) refuse(`${id} is not installed`);
  if (command === 'open') {
    // As when what vouched for its publisher has run out.
    const lapsed = existsSync(join(process.env.HOME, 'lapsed'));
    slowly('slow');
    const remembered = join(process.env.HOME, 'remembered');
    const { name, version, publisher, digest } = all[id];
    // As in the real one, an app can have any name, and an error quotes it.
    if (all[id].unseen) refuse(`'${name}' has no web UI`);
    const taken = GRANTS.find(
      (g) => g.control !== 'mount' && all[id].given.includes(g.id) && !all[id].granted.includes(g.id)
    );
    if (taken) {
      if (rest.includes('--json-question') && !process.env.NO_CODES)
        console.log(
          JSON.stringify({ error: { code: 'not-granted', grant: JSON.parse(process.env.GRANT ?? 'null') ?? taken } })
        );
      refuse(`Runtime start refused: required control is not granted: ${taken.id}.`);
    }
    const subject = { appId: id, name, version, digest, publisher: publisher.name };
    const text = rest.includes('--answer-stdin') ? readFileSync(0, 'utf8') : '{}';
    const answer = JSON.parse(text);
    const { subject: about, remember } = answer;
    // As the real one, it takes an answer in one form only.
    if (about && text !== JSON.stringify({ subject: about, remember }))
      refuse('The answer is not one that it can read.');
    const accepted = isDeepStrictEqual(about, subject);
    // These are about whatever is there.
    const once = rest.includes('--accept-unknown-publisher');
    const always = rest.includes('--remember-unknown-publisher');
    if (always || (accepted && answer.remember)) writeFileSync(remembered, digest);
    if (lapsed && !once && !accepted && !(existsSync(remembered) && readFileSync(remembered, 'utf8') === digest)) {
      if (rest.includes('--json-question')) console.log(JSON.stringify({ question: 'unknown-publisher', subject }));
      refuse('Unknown Publisher acknowledgement required; pass --accept-unknown-publisher for this run');
    }
    keep({ ...all, [id]: { ...all[id], state: 'running' } });
    return console.log('http://127.0.0.1:4555/');
  }
  if (command === 'stop') return keep({ ...all, [id]: { ...all[id], state: 'stopped' } });
  if (command === 'uninstall') {
    // The desktop has asked already, and about this app only.
    if (!rest.includes('--all-targets') || !rest.includes('--by-id')) refuse('Nothing was uninstalled.');
    delete all[id];
    return keep(all);
  }
  refuse(`unexpected: appliance runtime ${command}`);
}
if (args[0] === 'runtime' && args[2] !== 'journal') {
  runtime(args.slice(1));
  process.exit(0);
}

const upTo = args.findIndex((arg) => ['--name', '--type'].includes(arg));
switch (args.slice(0, upTo < 0 ? undefined : upTo).join(' ')) {
  case 'vm list --json': {
    const names = existsSync(root) ? readdirSync(root) : [];
    console.log(
      JSON.stringify(names.map((n) => ({ name: n, ...JSON.parse(readFileSync(join(root, n, 'vm.json'), 'utf8')) })))
    );
    break;
  }
  case 'vm dev up':
    console.log(`booting ${name}`);
    if (name === 'broken') {
      console.error('no space left on this computer');
      process.exit(1);
    }
    mkdirSync(join(root, name, 'workspace'), { recursive: true });
    write({ dev: true, running: true });
    break;
  case 'vm stop':
    // It only asks: the machine goes down a little later.
    spawn(process.execPath, [process.argv[1], 'go-down', '--name', name], { detached: true, stdio: 'ignore' }).unref();
    break;
  case 'go-down':
    setTimeout(() => write({ ...read(), running: false }), 300);
    break;
  case 'agent status --json':
    console.log(
      JSON.stringify(
        ['claude-code', 'codex'].map((type) => ({ type, connected: existsSync(join(keys, type)) ? 'api-key' : null }))
      )
    );
    break;
  case 'agent login':
    mkdirSync(keys, { recursive: true });
    writeFileSync(join(keys, option('--type')), readFileSync(0, 'utf8'));
    break;
  case 'agent logout':
    rmSync(join(keys, option('--type')));
    break;
  case 'runtime open journal --print':
    console.log('Starting…');
    console.log(process.env.JOURNAL_URL);
    break;
  case 'agent prepare': {
    if (!existsSync(join(keys, option('--type')))) {
      console.error(`${option('--type')} is not connected`);
      process.exit(1);
    }
    // An agent of our own: it checks the comments arrived, then renames the button.
    const board = {
      version: 1,
      name: 'Tide Clock',
      toolbar: [{ id: 'echo', title: 'Answer', run: 'echo 42' }],
      blocks: [],
    };
    console.log('wiring the machine');
    if (process.env.EDIT_SELF) {
      console.log(JSON.stringify({ run: process.env.EDIT_SELF }));
      break;
    }
    console.log(
      JSON.stringify({
        run: `grep -q "Call it Answer" .appliance/shell/feedback.md && echo '${JSON.stringify(board)}' > .appliance/shell/board.json`,
      })
    );
    break;
  }
  case 'vm dev shell': {
    if (!existsSync(file) || !read().running) {
      console.error(`no shell channel for VM '${name}'`);
      process.exit(1);
    }
    const shell = 'bash --noprofile --norc -i';
    if (process.platform === 'win32') {
      // Git's bash, over pipes: it brings no `script` to make a terminal with.
      const { status } = spawnSync('bash', ['-c', `exec ${shell} 2>&1`], {
        stdio: 'inherit',
        cwd: join(root, name, 'workspace'),
      });
      process.exit(status ?? 1);
    }
    // Like the machine's shell agent, it hangs up on whatever its shell leaves behind.
    const session = `${shell}; code=$?; trap "" HUP; kill -HUP $(ps -o pid= -t "$(tty)") 2>/dev/null; exit $code`;
    // Through `cat`, as Node's pipes are sockets, which macOS's script refuses.
    const terminal =
      process.platform === 'darwin' ? `script -q /dev/null sh -c '${session}'` : `script -qfc '${session}' /dev/null`;
    const { status } = spawnSync('sh', ['-c', `cat | ${terminal}`], {
      stdio: 'inherit',
      // Like a real machine, it does not end just because its client was killed.
      detached: true,
      cwd: join(root, name, 'workspace'),
    });
    process.exit(status ?? 1);
    break;
  }
  default:
    console.error(`unexpected: appliance ${args.join(' ')}`);
    process.exit(64);
}
