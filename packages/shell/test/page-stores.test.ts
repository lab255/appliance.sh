// Whose store a page gets, and that no other page ever gets it. The web view's own part is tested in Aluminium.

import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { existsSync, writeFileSync } from 'node:fs';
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

test('another one of the same name starts with an empty one, and only a look at what is there ends the old one', async () => {
  const one = window({ fails: true });
  const old = await one.stores.store('project:shop', 'a');
  const now = await one.stores.store('project:shop', 'b');
  assert.notEqual(now, old);
  // Who still took the first one for the one that is there changes nothing for the second.
  assert.equal(await one.stores.store('project:shop', 'a'), old);
  assert.equal(await one.stores.store('project:shop', 'b'), now);
  assert.deepEqual((await kept()).ended, []);
  await one.stores.tidy(async (_, of) => of === 'b');
  assert.deepEqual((await kept()).ended, [old]);
  const again = await one.stores.store('project:shop', 'a');
  assert.ok(![old, now].includes(again));

  // It is taken away while another window still shows it.
  const other = window();
  await one.stores.tidy(none);
  assert.ok(one.removed.includes(again));
  assert.ok(![old, now, again].includes(await other.stores.store('project:shop', 'a')));
  // What can't be said is no reason to sign a person out.
  await other.stores.tidy(async () => Promise.reject(new Error('no answer')));
  assert.equal((await kept()).stores.length, 1);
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
  assert.deepEqual(await kept(), { stores: [], ended: [], cleared: true });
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

test('a list that could keep nothing is a damaged one', async () => {
  for (const stores of ['{}', '""', 'null', '1', '[1]']) {
    const one = window();
    await one.stores.start();
    await writeFile(path(), `{"stores":${stores},"ended":[]}`);
    const shop = await one.stores.store('project:shop', 'a');
    assert.equal(await one.stores.store('project:shop', 'a'), shop, stores);
    one.stores.close();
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

/** An app as `appliance runtime` knows it. */
interface App {
  appId: string;
  name?: string;
  installerId: string;
  state?: string;
}

/**
 * `appliance runtime` finds the first app with that id or name, as its own command does. `old`: it says only where.
 * While there is a file `held`, the next one that opens an app waits with its answer, until `held.now` is gone.
 */
function hostOf(stores = true, old = false) {
  const answers = join(home, 'records.json');
  const say = `const { existsSync, readFileSync, renameSync } = require('node:fs'); const [, what, selector] = process.argv.slice(2);
    if (what === 'uninstall') process.exit(0);
    const all = JSON.parse(readFileSync(${JSON.stringify(answers)}, 'utf8'));
    const held = ${JSON.stringify(join(home, 'held'))};
    if (what === 'open' && existsSync(held)) {
      renameSync(held, held + '.now');
      while (existsSync(held + '.now')) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
    }
    if (!all) { console.error('Entitlement store is unreadable'); process.exit(1); }
    const listed = all.map((a) => ({ state: 'installed', ...a }));
    if (what === 'entitlements') return console.log(JSON.stringify(listed));
    const is = (each) => each?.toLowerCase() === selector.toLowerCase();
    const { appId, installerId, state } = all.find((a) => is(a.appId) || is(a.name));
    const url = 'http://127.0.0.1:' + (4000 + all.findIndex((a) => a.appId === appId)) + '/';
    const installation = state === 'uninstalled' ? undefined : installerId.split(':').pop();
    console.log(${old} ? url : JSON.stringify({ url, appId, installation }));`;
  const program = join(home, `stand-in-${old}.cjs`);
  writeFileSync(program, say);
  const removed: (string | undefined)[] = [];
  const host = new DesktopHost({
    cli: [process.execPath, program],
    home,
    removeStore: () => (stores ? async (id) => void removed.push(id) : null),
  });
  open.push(host);
  const apps = (its: App[] | null) => writeFile(answers, JSON.stringify(its));
  /** The store of a card's page. */
  const card = async (project: string, address = 'https://example.com/') =>
    (await host.page(project, 'card', address)).store;
  /** The same of an app's own page. */
  const player = async (app: string) => {
    const now = await host.store.open(app);
    assert.ok('url' in now);
    return now.store;
  };
  return { host, apps, card, player, removed };
}

test('a project’s store is that of its machine: one that is made again has another', async () => {
  const { host, card } = hostOf();
  const machine = join(home, '.appliance', 'vm', 'shop');
  const store = () => card('shop');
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
  const { host, card, removed } = hostOf();
  await host.change('notes', () => newBoard('Notes'));
  await host.change('shop', () => newBoard('Shop'));
  const [notes, shop] = [await card('notes'), await card('shop')];
  assert.notEqual(notes, shop);
  await host.tidyPages();
  assert.equal(await card('notes'), notes);
  // A board that can't be read now is no board that is gone.
  const boards = join(home, '.appliance', 'shell');
  if (process.platform !== 'win32') {
    await chmod(boards, 0);
    await host.tidyPages().finally(() => chmod(boards, 0o700));
    assert.deepEqual(removed, [undefined]);
  }
  assert.equal(await card('notes'), notes);
  assert.ok(await host.forget('notes'));
  for (const end = Date.now() + 5000; !removed.includes(notes!) && Date.now() < end; )
    await new Promise((done) => setTimeout(done, 20));
  assert.ok(removed.includes(notes!) && !removed.includes(shop!));
  await host.change('notes', () => newBoard('Notes'));
  assert.notEqual(await card('notes'), notes);
});

test('an app’s store is that of its installation, which an update of its publisher goes on with', async () => {
  const { host, apps, player, removed } = hostOf();
  const store = async (installerId: string, state = 'installed') => {
    await apps([
      { appId: 'other', installerId: 'desktop:9' },
      { appId: 'journal', installerId, state },
    ]);
    return player('journal');
  };
  const first = await store('desktop:1');
  assert.match(first!, UUID);
  assert.equal(await store('cli:2:1'), first, 'an update');
  assert.equal(await store('desktop:3:1'), first, 'another one');
  const other = await store('desktop:4');
  assert.notEqual(other, first, 'from someone else, or installed again');
  await assert.rejects(store('desktop:4', 'uninstalled'), /no record/);
  await apps(null);
  await assert.rejects(player('journal'), /unreadable/);

  // It is still in another workspace, and then it is not.
  await store('desktop:4');
  await host.store.uninstall('journal');
  assert.ok(!removed.includes(other!));
  await store('desktop:4', 'uninstalled').catch(() => undefined);
  await host.store.uninstall('journal');
  assert.ok(removed.includes(other!));
});

test('the store is that of the app whose page it is, by whatever name it was asked for', async () => {
  const { host, apps, card, player } = hostOf();
  await host.change('shop', () => newBoard('Shop'));
  const daily = { appId: 'daily', name: 'Journal', installerId: 'desktop:1' };
  await apps([daily]);
  const its = await player('daily');
  assert.match(its!, UUID);
  for (const name of ['daily', 'Journal', 'journal', 'DAILY']) {
    assert.equal(await card('shop', `app:${name}`), its, name);
    assert.equal(await player(name), its, name);
  }
  // The command finds the first of them, which is not the one that has this id.
  const journal = { appId: 'journal', name: 'My Journal', installerId: 'desktop:2' };
  await apps([daily, journal]);
  assert.equal(await card('shop', 'app:journal'), its);
  assert.equal(await player('journal'), its);
  assert.notEqual(await player('My Journal'), its);
});

test('an answer that comes late takes nothing from what was opened since', async () => {
  const [late, next] = [hostOf(), hostOf()];
  const held = join(home, 'held');
  await late.apps([{ appId: 'journal', installerId: 'desktop:1' }]);
  await writeFile(held, '');
  const first = late.player('journal');
  for (const end = Date.now() + 10_000; !existsSync(`${held}.now`) && Date.now() < end; )
    await new Promise((done) => setTimeout(done, 20));
  // Its command knows which one there is, and has not said so yet. Another one takes its place.
  let second: string | null;
  try {
    assert.ok(existsSync(`${held}.now`), 'the first one has asked');
    await next.apps([{ appId: 'journal', installerId: 'desktop:2' }]);
    second = await next.player('journal');
  } finally {
    await rm(held, { force: true });
    await rm(`${held}.now`, { force: true });
  }
  assert.notEqual(await first, second);
  late.host.close();
  next.host.close();

  // What is there is looked at, and only the store of the first one goes.
  const again = hostOf();
  await again.host.tidyPages();
  assert.equal(await again.player('journal'), second);
  assert.ok(again.removed.includes((await first)!));
  for (const { removed } of [late, next, again]) assert.ok(!removed.includes(second!));
});

test('a command that does not say which app it opened shows none of them where they have stores', async () => {
  for (const stores of [true, false]) {
    const { host, apps, card, player } = hostOf(stores, true);
    await host.change('shop', () => newBoard('Shop'));
    await apps([{ appId: 'journal', installerId: 'desktop:1' }]);
    for (const open of [() => card('shop', 'app:journal'), () => player('journal')])
      if (stores) await assert.rejects(open(), /too old to show this page/);
      else assert.equal(await open(), null);
  }
});

test('an app is uninstalled also if it can’t be said what that leaves', async () => {
  const { host, apps, player } = hostOf();
  await apps([{ appId: 'journal', installerId: 'desktop:1' }]);
  await player('journal');
  const list = join(home, '.appliance', 'shell-pages', 'checkout', 'stores.json');
  await rm(list);
  await mkdir(list);
  await assert.rejects(player('journal'));
  await host.store.uninstall('journal');
});

test('without stores in the system nobody has one, and projects stay apart from apps by their address', async () => {
  const own = navigator.platform.startsWith('Mac') ? /^\[::1\]$/ : /^(notes\.localhost|127\.0\.0\.1)$/;
  for (const stores of [false, true]) {
    const { host } = hostOf(stores);
    await host.change('notes', () => newBoard('Notes'));
    const { url, store } = await host.page('notes', 'site', 'http://localhost:1/');
    assert.equal(!!store, stores);
    const { hostname } = new URL(url);
    assert.match(hostname, stores ? /^127\.0\.0\.1$/ : own);
  }
});
