// Where Appliance opens: at the place that was left, if the person builds and it
// is still there. Over real files, and with lists that come when they are told to.

import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { registerHooks } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { HOME, lastOf, parseLast, PREFS, type Applet, type Last, type Prefs } from '../src/applets.ts';
import { DemoHost } from '../src/demo-host.ts';
import { DesktopHost } from '../src/desktop-host.ts';
import type { Host } from '../src/host.ts';
import { newBoard } from '../src/model.ts';
import { readLast, readPrefs, writeLast } from '../src/windows.ts';

// Without a window: nothing here is drawn.
(globalThis as Record<symbol, unknown>)[Symbol.for('aluminium.host')] = {
  send() {},
  report: (what: string, error: unknown) => assert.fail(`${what}: ${error}`),
  attach() {},
  teardown() {},
};
const aluminium = new URL('../.aluminium/packages/aluminium-ts/index.js', import.meta.url).href;
registerHooks({
  resolve: (name, context, next) =>
    name === 'aluminium' ? { url: aluminium, shortCircuit: true } : next(name, context),
});
const { Desk } = await import('../src/desk.ts');

const settle = async () => {
  for (let n = 0; n < 5; n++) await new Promise((done) => setImmediate(done));
};
const homes: string[] = [];
const newHome = async () => {
  const home = await mkdtemp(join(tmpdir(), 'appliance-last-'));
  homes.push(home);
  return home;
};
after(() => Promise.all(homes.map((home) => rm(home, { recursive: true, force: true }))));

const builds: Prefs = { ...PREFS, workspace: true };
const SHOP = 'appliance:corner-shop';
const both = (half: Applet, catalogue = 'browse', workspace = SHOP): Last => ({ half, catalogue, workspace });

/** A window over what is kept in `home`, that is not told yet what there is. */
async function opens(home: string, last?: Last | string, prefs = builds, only: Applet | null = null) {
  if (last) {
    await mkdir(join(home, '.appliance'), { recursive: true });
    await writeFile(join(home, '.appliance/shell-last.json'), typeof last === 'string' ? last : JSON.stringify(last));
  }
  const host: DemoHost & { last?: Host['last'] } = new DemoHost();
  await host.change('tide-clock', () => newBoard('Tide Clock'));
  await host.savePrefs(prefs);
  const did: string[] = [];
  const told: Record<string, (fails?: boolean) => void> = {};
  const { store } = host;
  const [list, installed, browse] = [host.list.bind(host), store.installed.bind(store), store.browse.bind(store)];
  const later = <T>(what: string, its: () => Promise<T>) => {
    did.push(what);
    return new Promise<T>((done, fail) => {
      told[what] = (fails) => void (fails ? fail(new Error('it did not answer')) : its().then(done, fail));
    });
  };
  Object.assign(host, {
    only,
    last: { read: async () => readLast(home), save: async (change: Last) => writeLast(change, home) },
    list: () => later('projects', list),
    agents: async () => (did.push('agents'), []),
    start: async () => assert.fail('it started a project'),
  });
  Object.assign(store, {
    installed: () => later('apps', installed),
    browse: () => later('catalogue', browse),
    open: async (id: string) => assert.fail(`it opened ${id}`),
    permissions: async (id: string) => {
      did.push(`permissions of ${id}`);
      return { can: [], less: false };
    },
  });
  const desk = new Desk(host);
  void desk.begin();
  await settle();
  const tell = async (what: string, fails = false) => {
    told[what]?.(fails);
    await settle();
  };
  return {
    desk,
    host,
    did,
    tell,
    at: () => [desk.applet.peek(), desk.place.peek()],
    all: async () => {
      for (const what of ['projects', 'apps', 'catalogue']) await tell(what);
    },
    /** Close it, and see what that keeps. */
    keeps: () => {
      desk.close();
      return readLast(home);
    },
  };
}

test('only places of ours are kept, and one that would start an app is not', () => {
  assert.deepEqual(
    ['browse', 'installed', 'new', 'agents', 'app:journal', SHOP].filter((place) => lastOf(place) !== place),
    []
  );
  assert.equal(lastOf('open:journal'), 'app:journal');
  for (const place of ['settings', 'plugins', 'build', 'ext:catalogue:tips/page', '', 'app:', 'app:--all', 'app:a b'])
    assert.equal(lastOf(place), null, place);
  assert.deepEqual(parseLast(JSON.stringify(both('catalogue', 'app:journal'))), both('catalogue', 'app:journal'));
  // Nothing was kept of that yet.
  for (const some of [{}, { half: 'workspace' }, { workspace: 'agents' }])
    assert.deepEqual(parseLast(JSON.stringify(some)), some);
  for (const bad of [
    // Each in its own half.
    JSON.stringify(both('workspace', SHOP)),
    JSON.stringify(both('workspace', 'browse', 'app:journal')),
    '{"half":"settings"}',
    '{"half":"workspace","workspace":null}',
    'null',
    '[]',
    '3',
    '{"half":"settings","catalogue":"open:journal","workspace":"ext:workspace:x"}',
    `{"half":1,"catalogue":["browse"],"workspace":"appliance:${'a'.repeat(300)}"}`,
    '{"catalogue":"app:../../journal","workspace":"appliance:a\\nb"}',
  ])
    assert.deepEqual(parseLast(bad), HOME, bad);
});

test('it is kept beside what was chosen, by the two windows for their own half', async () => {
  const home = await newHome();
  assert.deepEqual(readLast(home), {});
  const [one, other] = [new DesktopHost({ home }), new DesktopHost({ home })];
  await one.savePrefs({ workspace: true, changes: true });
  await one.last.save({ catalogue: 'installed' });
  await other.last.save({ workspace: SHOP });
  assert.deepEqual(await one.last.read(), { catalogue: 'installed', workspace: SHOP });
  assert.deepEqual(readPrefs(home), { ...PREFS, workspace: true, changes: true });
  const choices = await readFile(join(home, '.appliance/shell-window.json'), 'utf8');
  await writeFile(join(home, '.appliance/shell-last.json'), 'not json');
  assert.deepEqual(readLast(home), HOME);
  await one.last.save({ workspace: 'agents' });
  assert.deepEqual(readLast(home), { ...HOME, workspace: 'agents' }, 'the next save puts it right');
  assert.equal(
    await readFile(join(home, '.appliance/shell-window.json'), 'utf8'),
    choices,
    'no save of a place is there'
  );
  assert.deepEqual((await readdir(join(home, '.appliance'))).sort(), ['shell-last.json', 'shell-window.json']);
  one.close();
  other.close();
});

test('who builds goes on in the half and at the place that were left', async () => {
  for (const [last, waits, then] of [
    [both('workspace', 'browse', 'appliance:tide-clock'), 'new', 'appliance:tide-clock'],
    [both('workspace', 'browse', 'new'), 'new', 'new'],
    [both('workspace', 'browse', 'agents'), 'agents', 'agents'],
    [both('catalogue'), 'browse', 'browse'],
    [both('catalogue', 'installed'), 'installed', 'installed'],
    [both('catalogue', 'app:journal'), 'browse', 'app:journal'],
    // It is in the Catalogue, and not installed.
    [both('catalogue', 'app:recipe-box'), 'browse', 'app:recipe-box'],
  ] as const) {
    const { at, all, did, keeps, desk } = await opens(await newHome(), last);
    const name = JSON.stringify(last);
    assert.deepEqual(at(), [last.half, waits], `${name}, before it is known`);
    assert.ok(!did.some((what) => what.startsWith('permissions')), 'nor is it asked about');
    assert.equal(did.includes('agents'), then === 'agents');
    await all();
    assert.deepEqual(at(), [last.half, then], name);
    // The other half is where it was left, too.
    const other = last.half === 'catalogue' ? 'workspace' : 'catalogue';
    desk.switchTo(other);
    assert.deepEqual(at(), [other, last[other]], name);
    desk.switchTo(last.half!);
    assert.deepEqual(at(), [last.half, then], name);
    assert.deepEqual(keeps(), last, name);
  }
});

test('the first time, and without the Workspace, it opens as it did before', async () => {
  const first = await opens(await newHome());
  await first.all();
  assert.deepEqual(first.at(), ['workspace', SHOP]);
  first.desk.close();
  for (const odd of ['{"half":', '{"half":"workspace","workspace":"ext:workspace:tips/page"}']) {
    const damaged = await opens(await newHome(), odd);
    await damaged.all();
    assert.deepEqual(damaged.at(), ['catalogue', 'browse'], odd);
    damaged.desk.close();
  }
  const last = both('workspace', 'app:journal');
  const uses = await opens(await newHome(), last, { ...PREFS });
  await uses.all();
  assert.deepEqual(uses.at(), ['catalogue', 'browse']);
  uses.desk.go('installed');
  assert.deepEqual(uses.keeps(), last, 'nothing is kept then');
});

test('what is gone leads home, or in a window of its own to what there is', async () => {
  for (const last of [both('workspace', 'installed', 'appliance:gone'), both('catalogue', 'app:gone')]) {
    const { at, all, desk } = await opens(await newHome(), last);
    await all();
    assert.deepEqual(at(), ['catalogue', 'browse'], JSON.stringify(last));
    desk.switchTo('workspace');
    assert.deepEqual(at(), ['workspace', SHOP]);
    desk.close();
  }
  const alone = await opens(await newHome(), both('catalogue', 'installed', 'appliance:gone'), builds, 'workspace');
  await alone.all();
  assert.deepEqual(alone.at(), ['workspace', SHOP]);
  alone.desk.close();
});

test('a window for one half opens at its own place, and keeps no more than that', async () => {
  const home = await newHome();
  const last = both('workspace', 'app:journal', SHOP);
  const catalogue = await opens(home, last, { ...builds, together: false }, 'catalogue');
  const workspace = await opens(home, undefined, { ...builds, together: false }, 'workspace');
  await catalogue.all();
  await workspace.all();
  assert.deepEqual([catalogue.at(), workspace.at()].flat(), ['catalogue', 'app:journal', 'workspace', SHOP]);
  catalogue.desk.go('installed');
  workspace.desk.go('agents');
  assert.deepEqual(catalogue.keeps(), { ...last, catalogue: 'installed' });
  assert.deepEqual(workspace.keeps(), { half: 'workspace', catalogue: 'installed', workspace: 'agents' });
});

test('it does not take a person from where they went, or from what they type', async () => {
  const app = both('catalogue', 'app:journal', 'appliance:tide-clock');
  const went = await opens(await newHome(), app);
  went.desk.go('installed');
  went.desk.go('browse');
  await went.all();
  assert.deepEqual(went.at(), ['catalogue', 'browse']);
  went.desk.close();

  const searches = await opens(await newHome(), app);
  searches.desk.shelf.query.set('recipes');
  await searches.all();
  assert.deepEqual([searches.at()[1], searches.desk.shelf.query.peek()], ['browse', 'recipes']);
  searches.desk.close();

  for (const last of [app, both('workspace', 'browse', 'appliance:gone')]) {
    const writes = await opens(await newHome(), last);
    const place = writes.at();
    writes.desk.comment(['sidebar']);
    writes.desk.words.set('Too wide');
    await writes.all();
    assert.deepEqual([writes.at(), writes.desk.words.peek()], [place, 'Too wide']);
    writes.desk.close();
  }

  const names = await opens(await newHome(), both('workspace', 'browse', 'appliance:gone'));
  names.desk.naming.name.set('Shop');
  await names.all();
  assert.deepEqual([names.at()[1], names.desk.naming.name.peek()], ['new', 'Shop']);
  names.desk.close();
});

test('one that is looked for elsewhere meanwhile is still where it was left', async () => {
  const { desk, at, all, keeps } = await opens(await newHome(), both('catalogue', 'app:journal'));
  desk.switchTo('workspace');
  desk.go('settings');
  await all();
  assert.equal(at()[1], 'settings', 'settings stay');
  desk.switchTo('catalogue');
  assert.equal(at()[1], 'app:journal');
  desk.switchTo('workspace');
  assert.equal(at()[1], SHOP);
  assert.deepEqual(keeps(), both('workspace', 'app:journal'));

  // To the other half, before it is known what there is.
  const soon = await opens(await newHome(), both('catalogue', 'browse', 'appliance:tide-clock'));
  soon.desk.switchTo('workspace');
  await soon.all();
  assert.deepEqual(soon.at(), ['workspace', 'appliance:tide-clock']);
  soon.desk.close();
});

test('lists that can’t be read lose nothing of it', async () => {
  const last = both('workspace', 'app:journal', SHOP);
  const { desk, tell, at, keeps } = await opens(await newHome(), last);
  await tell('projects', true);
  assert.deepEqual(at(), ['workspace', 'new']);
  assert.ok(desk.problem.peek());
  // Closed before the apps were read.
  assert.deepEqual(keeps(), last);
  const catalogue = both('catalogue', 'app:journal');
  assert.deepEqual((await opens(await newHome(), catalogue)).keeps(), catalogue);

  const again = await opens(await newHome(), both('workspace', 'browse', 'appliance:gone'));
  await again.tell('projects', true);
  void again.desk.load();
  await settle();
  await again.tell('projects');
  assert.deepEqual(again.at(), ['catalogue', 'browse'], 'known by now');
  again.desk.close();
});

test('it is kept a moment after the person went there, and an open app as its page', async () => {
  const home = await newHome();
  const { desk, host, all, keeps } = await opens(home, both('workspace'));
  await all();
  const saves: Last[] = [];
  const { save } = host.last!;
  Object.assign(host.last!, { save: (change: Last) => (saves.push(change), save(change)) });
  host.store.open = async () => 'about:blank';
  for (const place of ['installed', 'app:recipe-box', 'open:journal']) desk.go(place);
  await new Promise((done) => setTimeout(done, 300));
  assert.deepEqual(saves, []);
  await new Promise((done) => setTimeout(done, 900));
  assert.deepEqual(saves, [{ half: 'catalogue', catalogue: 'app:journal' }], 'once');
  // Not a place to open at.
  desk.go('settings');
  assert.deepEqual(keeps(), both('catalogue', 'app:journal'));
  // The disk may be full, and nobody is told.
  const full = await opens(home);
  Object.assign(full.host.last!, { save: async () => Promise.reject(new Error('no space left')) });
  full.desk.go('installed');
  full.desk.close();
  await settle();
  assert.equal(JSON.parse(await readFile(join(home, '.appliance/shell-last.json'), 'utf8')).catalogue, 'app:journal');
});

test('the page for a new project is only kept where it was a choice', async () => {
  const none = await opens(await newHome());
  const { host, desk } = none;
  Object.assign(host, { list: async () => [] });
  await desk.load();
  assert.deepEqual(none.at(), ['workspace', 'new']);
  assert.deepEqual(none.keeps(), { half: 'workspace' });
  const some = await opens(await newHome());
  await some.all();
  some.desk.go('new');
  assert.deepEqual(some.keeps(), { half: 'workspace', workspace: 'new' });
});
