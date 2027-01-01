// Whose store a page gets, and that no other page ever gets it. The web view's own part is tested in Aluminium.

import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { chmod, mkdir, mkdtemp, readFile, realpath, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, test } from 'node:test';
import { promisify } from 'node:util';
import { DesktopHost } from '../src/desktop-host.ts';
import { newBoard } from '../src/model.ts';
import { PageStores, parseStores, type RemoveStore } from '../src/page-stores.ts';

const UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
let home: string;
const open: { close(): void }[] = [];

beforeEach(async () => {
  home = await realpath(await mkdtemp(join(tmpdir(), 'appliance-page-stores-')));
  process.env.HOME = process.env.USERPROFILE = home;
});
afterEach(async () => {
  for (const one of open.splice(0)) one.close();
  await rm(home, { recursive: true, force: true });
});

/** A window: it says what it was asked to remove, and does not if `fails`. */
function window({ fails = false } = {}) {
  const removed: (string | undefined)[] = [];
  const remove: RemoveStore = async (id) => {
    removed.push(id);
    if (fails) throw new Error('Data store is in use');
  };
  const stores = new PageStores(home, 'app', remove);
  open.push(stores);
  return { stores, removed };
}
const path = () => join(home, 'shell-pages', 'app', 'stores.json');
const kept = async () => parseStores(await readFile(path(), 'utf8'));
const none = async () => false;

test('each has one store, in every window and after a restart, in a file that only the person can read', async () => {
  const [one, two] = [window(), window()];
  const shop = await one.stores.store('project:shop', 'a');
  assert.match(shop, UUID);
  assert.equal(await two.stores.store('project:shop', 'a'), shop);
  assert.notEqual(await two.stores.store('project:notes', 'a'), shop);
  // An app may be called like a project, or like something that every object has.
  for (const name of ['app:shop', 'constructor']) assert.match(await one.stores.store(name, 'a'), UUID);
  one.stores.close();
  two.stores.close();
  assert.equal(await window().stores.store('project:shop', 'a'), shop);
  if (process.platform !== 'win32') assert.equal((await stat(path())).mode & 0o777, 0o600);
});

test('two programs that ask at once get the same one', async () => {
  const module = new URL('../src/page-stores.ts', import.meta.url).href;
  const ask = `import { PageStores } from ${JSON.stringify(module)};
    const stores = new PageStores(${JSON.stringify(home)}, 'app', async () => undefined);
    console.log(await stores.store('project:shop', 'a')); stores.close();`;
  const all = await Promise.all(
    [1, 2, 3].map(() => promisify(execFile)(process.execPath, ['--input-type=module', '-e', ask]))
  );
  assert.equal(new Set(all.map(({ stdout }) => stdout)).size, 1);
  assert.match(all[0].stdout.trim(), UUID);
});

test('another one of the same name starts with an empty one, and the old one is never given again', async () => {
  const one = window({ fails: true });
  const old = await one.stores.store('project:shop', 'a');
  const now = await one.stores.store('project:shop', 'b');
  assert.notEqual(now, old);
  // Nor if the first one is back.
  const again = await one.stores.store('project:shop', 'a');
  assert.ok(![old, now].includes(again));
  assert.deepEqual((await kept()).ended, [old, now]);

  // It is taken away while another window still shows it.
  const other = window();
  await one.stores.tidy(none);
  assert.ok(one.removed.includes(again));
  assert.ok(![old, now, again].includes(await other.stores.store('project:shop', 'a')));
  // What can't be said is no reason to sign a person out.
  await other.stores.tidy(async () => Promise.reject(new Error('no answer')));
  assert.equal(Object.keys((await kept()).stores).length, 1);
});

test('what could not be removed is tried again at each start, until it is gone and no other window is open', async () => {
  const one = window({ fails: true });
  const old = await one.stores.store('project:shop', 'a');
  await one.stores.tidy(none);
  assert.deepEqual((await kept()).ended, [old]);

  // Beside another window it can come back, though it was removed.
  const beside = window();
  await beside.stores.start();
  assert.deepEqual(beside.removed, [old]);
  assert.deepEqual((await kept()).ended, [old]);
  one.stores.close();
  beside.stores.close();

  const failing = window({ fails: true });
  await failing.stores.start();
  assert.ok(failing.removed.includes(old));
  assert.deepEqual((await kept()).ended, [old]);
  failing.stores.close();

  const alone = window();
  await alone.stores.start();
  assert.ok(alone.removed.includes(old));
  assert.deepEqual(await kept(), { stores: {}, ended: [], cleared: true });
});

test('what pages shared before is removed once', async () => {
  const failing = window({ fails: true });
  await failing.stores.start();
  failing.stores.close();
  const first = window();
  await first.stores.start();
  assert.deepEqual(first.removed, [undefined]);
  first.stores.close();
  const next = window();
  await next.stores.start();
  assert.deepEqual(next.removed, []);
});

test('a damaged file gives nobody a store that it names, and they are all removed', async () => {
  const one = window();
  const shop = await one.stores.store('project:shop', 'a');
  const notes = await one.stores.store('project:notes', 'a');
  const good = await readFile(path(), 'utf8');
  one.stores.close();
  const damaged = {
    'cut off': good.slice(0, -6),
    'one for two': good.replace(notes, shop),
    'one that is to be removed': good.replace('"ended": []', `"ended": ["${shop}"]`),
    'no id': good.replace(notes, ''),
  };
  for (const [what, text] of Object.entries(damaged)) {
    assert.notEqual(text, good, what);
    await writeFile(path(), text);
    const next = window();
    for (const name of ['project:shop', 'project:notes'])
      assert.ok(![shop, notes].includes(await next.stores.store(name, 'a')), what);
    assert.ok(next.removed.includes(shop), what);
    next.stores.close();
  }
});

test('no page is shown if it can’t be kept whose store it is', { skip: process.platform === 'win32' }, async () => {
  const one = window();
  await one.stores.start();
  await chmod(join(path(), '..'), 0o500);
  await assert.rejects(one.stores.store('project:shop', 'a'));
  await chmod(join(path(), '..'), 0o700);
});

// ---------------------------------------------------------------------------

/** What `appliance runtime entitlements list` says, or an error of it. */

function hostOf(stores = true) {
  const answers = join(home, 'records.json');
  const say = `const { readFileSync } = require('node:fs'); const [, what, verb] = process.argv.slice(1);
    if (what === 'uninstall') process.exit(0);
    const said = JSON.parse(readFileSync(${JSON.stringify(answers)}, 'utf8'));
    if (!said) { console.error('Entitlement store is unreadable'); process.exit(1); }
    console.log(JSON.stringify(said));`;
  const removed: (string | undefined)[] = [];
  const host = new DesktopHost({
    cli: [process.execPath, '-e', say, '--'],
    home,
    removeStore: () => (stores ? async (id) => void removed.push(id) : null),
  });
  open.push(host);
  const app = async (its: object[] | null) => {
    await writeFile(answers, JSON.stringify(its));
    return host.pageStore({ app: 'journal' });
  };
  return { host, app, removed };
}

test('a project’s store is that of its machine: one that is made again has another', async () => {
  const { host } = hostOf();
  const machine = join(home, '.appliance', 'vm', 'shop');
  const store = () => host.pageStore({ project: 'shop' });
  await host.change('shop', () => ({ ...newBoard('Shop'), isolation: 'vm' }));
  await mkdir(machine, { recursive: true });
  const first = await store();
  assert.match(first!, UUID);
  await writeFile(join(machine, 'vm.json'), '{}');
  await chmod(machine, 0o700);
  assert.equal(await store(), first, 'changes to it make no other one of it');
  await rm(machine, { recursive: true });
  await new Promise((done) => setTimeout(done, 20));
  await mkdir(machine, { recursive: true });
  const second = await store();
  assert.notEqual(second, first);

  // Deleted by the command line, which does not tell this window.
  await rm(machine, { recursive: true });
  const { host: next, removed } = hostOf();
  await next.tidyPages();
  assert.ok(removed.includes(second!));
});

test('a project on the shared machine keeps its store until it is taken away', async () => {
  const { host, removed } = hostOf();
  await host.change('notes', () => newBoard('Notes'));
  await host.change('shop', () => newBoard('Shop'));
  const [notes, shop] = [await host.pageStore({ project: 'notes' }), await host.pageStore({ project: 'shop' })];
  assert.notEqual(notes, shop);
  await host.tidyPages();
  assert.equal(await host.pageStore({ project: 'notes' }), notes);
  assert.ok(await host.forget('notes'));
  for (const end = Date.now() + 5000; !removed.includes(notes!) && Date.now() < end; )
    await new Promise((done) => setTimeout(done, 20));
  assert.ok(removed.includes(notes!) && !removed.includes(shop!));
  await host.change('notes', () => newBoard('Notes'));
  assert.notEqual(await host.pageStore({ project: 'notes' }), notes);
});

test('an app’s store is that of its installation, which an update of its publisher goes on with', async () => {
  const { host, app, removed } = hostOf();
  const its = (installerId: string, state = 'installed') => [
    { appId: 'other', installerId: 'desktop:9', state, grants: [] },
    { appId: 'journal', installerId, state, grants: [] },
  ];
  const first = await app(its('desktop:1'));
  assert.match(first!, UUID);
  assert.equal(await app(its('cli:2:1')), first, 'an update');
  assert.equal(await app(its('desktop:3:1')), first, 'another one');
  const other = await app(its('desktop:4'));
  assert.notEqual(other, first, 'from someone else, or installed again');
  await assert.rejects(app(its('desktop:4', 'uninstalled')), /no record/);
  await assert.rejects(app([]), /no record/);
  await assert.rejects(app(null), /unreadable/);

  // It is still in another workspace, and then it is not.
  await app(its('desktop:4'));
  await host.store.uninstall('journal');
  assert.ok(!removed.includes(other!));
  await app(its('desktop:4', 'uninstalled')).catch(() => undefined);
  await host.store.uninstall('journal');
  assert.ok(removed.includes(other!));
});

test('without stores in the system nobody has one, and projects stay apart from apps by their address', async () => {
  const own = navigator.platform.startsWith('Mac') ? '[::1]' : '127.0.0.1';
  for (const stores of [false, true]) {
    const { host } = hostOf(stores);
    await host.change('notes', () => newBoard('Notes'));
    assert.equal(!!(await host.pageStore({ project: 'notes' })), stores);
    const { hostname } = new URL(await host.page('notes', 'site', 'http://localhost:1/'));
    assert.equal(hostname, stores ? '127.0.0.1' : own);
  }
});
