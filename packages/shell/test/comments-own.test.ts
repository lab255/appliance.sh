// Comments on Appliance itself without the Workspace, with sample data: where
// they can be written, where they are listed, and what is said about them.

import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { registerHooks } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { PREFS, SELF } from '../src/applets.ts';
import { DemoHost } from '../src/demo-host.ts';
import { DesktopHost } from '../src/desktop-host.ts';
import { newBoard, type Board, type Note } from '../src/model.ts';
import { systemOf } from '../src/tokens.ts';

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- what Aluminium is sent, of which this looks at a part
type Op = Record<string, any>;
const ops: Op[] = [];
/** Those from before, too. */
const every: Op[] = [];
let runtime: { loaded(): number; capabilities(json: string): void; start(): void; dispatch(events: object[]): void };
(globalThis as Record<symbol, unknown>)[Symbol.for('aluminium.host')] = {
  send(some: string) {
    const more = JSON.parse(some) as Op[];
    ops.push(...more);
    every.push(...more);
  },
  report: (what: string, error: unknown) => assert.fail(`${what}: ${error}`),
  attach: (its: typeof runtime) => (runtime = its),
  teardown() {},
};
const aluminium = new URL('../.aluminium/packages/aluminium-ts/index.js', import.meta.url).href;
registerHooks({
  resolve: (name, context, next) =>
    name === 'aluminium' ? { url: aluminium, shortCircuit: true } : next(name, context),
});
const { app } = await import('../src/ui.ts');
const { Desk } = await import('../src/desk.ts');
const { words } = await import('../src/words.ts');

const settle = () => new Promise((done) => setTimeout(done, 20));
const host = new DemoHost();
await host.savePrefs({ ...PREFS });
const desk = app(host, { mac: true });
runtime!.loaded();
runtime!.capabilities('{"announcements":true}');
runtime!.start();
await settle();

const named = (name: string): number =>
  every.findLast((op) => op.SetProp?.prop.AccessibilityIdentifier === name)!.SetProp.id;
/** Whether a right click on it is Appliance's, as it was last told. */
const hears = (id: number) =>
  every.findLast((op) => op.SetProp?.id === id && 'ContextMenu' in op.SetProp.prop)?.SetProp.prop.ContextMenu === true;

/** What was drawn and said since the last time. */
const since = async () => {
  await settle();
  const all = ops.splice(0);
  return {
    said: all.flatMap((op) => (op.Announce ? [op.Announce.message as string] : [])),
    has: (id: string) => all.filter((op) => op.SetProp?.prop.AccessibilityIdentifier === id).length,
    says: (text: string) => JSON.stringify(all).includes(text),
  };
};

test('it comments on the part of Appliance that is there, where it was', async () => {
  const id = named('sidebar');
  assert.ok(hears(id));
  runtime.dispatch([{ Node: { id, seq: 0, kind: { ContextMenu: { x: 30, y: 200 } } } }]);
  await settle();
  const { part, spot, about, at } = desk.thread.peek()!;
  assert.deepEqual({ part, about, at }, { part: null, about: 'spot', at: { x: 30, y: 200 } });
  assert.deepEqual(spot, { page: 'browse', element: 'sidebar', shows: '' });
  const box = await since();
  assert.ok(box.says('Comment on Appliance') && box.says('The sidebar'));
  desk.comment(['browse.org.example.journal.get', 'window']);
  const card = await since();
  assert.ok(card.says('Comment on Appliance') && !card.says('The window'), 'which part is not known');
  desk.closeComments();
});

test('that it waits for a press is said, and shown once, also over a board', async () => {
  await since();
  desk.pick(true);
  const there = await since();
  assert.deepEqual([there.said, there.has('comments.stop')], [['Comment is on. Choose what to comment on.'], 1]);
  desk.pick(false);
  desk.prefs.set({ ...PREFS, workspace: true });
  await desk.load();
  desk.go('appliance:corner-shop');
  await since();
  desk.pick(true);
  assert.equal((await since()).has('comments.stop'), 1);
  desk.pick(false);
  desk.prefs.set({ ...PREFS });
  desk.go('browse');
});

test('how to comment waits for the line above the page, and ends with the first comment', async () => {
  await since();
  desk.newer.set('9.0.0');
  desk.hint.set(true);
  assert.ok(!(await since()).has('comments.how.close'));
  desk.newer.set(null);
  const { said, has } = await since();
  assert.deepEqual([said, has('comments.how.close')], [[words.comments.how], 1]);
  assert.ok(desk.comment(['sidebar', 'window']));
  assert.equal(desk.hint.peek(), false);
  desk.closeComments();
});

/** Another window, without anything drawn. */
async function another(change: object, boards: [string, Board][] = []) {
  const host = Object.assign(new DemoHost(), change);
  await host.savePrefs({ ...PREFS, ...(change as { its?: object }).its });
  for (const [name, board] of boards) await host.change(name, () => board);
  const list = host.list.bind(host);
  // Those come first.
  const isOne = ({ name }: { name: string }) => boards.some(([each]) => each === name);
  host.list = async () => (await list()).sort((a, b) => Number(isOne(b)) - Number(isOne(a)));
  const desk = new Desk(host);
  await desk.begin();
  await settle();
  return { desk, host };
}

test('how to comment is said once on this computer, and not where that is impossible', async () => {
  const first = await another({});
  assert.equal(first.desk.hint.peek(), false);
  await first.desk.setWorkspace(true);
  await settle();
  assert.equal(first.desk.hint.peek(), true);
  assert.equal((await first.host.prefs()).hinted, true);
  for (const change of [{ its: { hinted: true } }, { self: undefined }]) {
    const { desk } = await another(change);
    await desk.setWorkspace(true);
    await settle();
    assert.equal(desk.hint.peek(), false);
    desk.close();
  }
  first.desk.close();
});

const kept = (): [string, Board] => [
  SELF,
  {
    ...newBoard('Appliance Desktop'),
    notes: [
      { id: 'a', on: 'desktop', text: 'On the window', spot: { page: 'browse', element: 'sidebar', shows: '' } },
      { id: 'b', on: 'board', text: 'On its board' },
    ],
  },
];

test('those from before are there, and a person’s own project comes first', async () => {
  const { desk } = await another({}, [kept()]);
  assert.equal(desk.self()?.board.peek().notes.length, 2);
  assert.equal(desk.loaded.peek(), false, 'without looking for projects');
  await desk.setWorkspace(true);
  await settle();
  assert.equal(desk.place.peek(), 'appliance:corner-shop');
  desk.close();
});

const spot = { page: 'browse', element: 'sidebar', shows: '' };
const notes = (desk: InstanceType<typeof Desk>) =>
  desk
    .self()
    ?.board.peek()
    .notes.map(({ text }) => text);
/** Settings reads the file. */
const has = async (desk: InstanceType<typeof Desk>) => {
  for (let n = 0; n < 500 && !desk.self(); n++) await settle();
};
/** Say it, as with a right click and the button. */
const say = async (desk: InstanceType<typeof Desk>, text: string) => {
  desk.open({ part: null, spot, about: 'spot' });
  const thread = desk.thread.peek()!;
  thread.box.draft.set(text);
  return desk.addComment(null, thread);
};
const cli = [process.execPath, fileURLToPath(new URL('./appliance-stand-in.mjs', import.meta.url))];
/** Windows of one computer, with its real files. What each asks of them can be held back, or made to fail. */
async function shared() {
  const home = await mkdtemp(join(tmpdir(), 'appliance-own-'));
  process.env.HOME = process.env.USERPROFILE = home;
  after(() => rm(home, { recursive: true, force: true }));
  const on = async () => {
    const { desk, host } = await another({});
    const files = new DesktopHost({ cli, home });
    const gate = { list: Promise.resolve(), fails: false };
    host.board = async (name) => {
      if (gate.fails) throw Object.assign(new Error('EIO'), { code: 'EIO' });
      return files.board(name);
    };
    host.change = files.change.bind(files);
    host.forget = files.forget.bind(files);
    host.list = async () => {
      const all = await files.list();
      await gate.list;
      return all.map((each) => ({ ...each, power: 'running' as const }));
    };
    /** Has read the files by then, and gives what it read once `go` is called. */
    const late = async () => {
      let go = () => {};
      gate.list = new Promise((done) => (go = done));
      const read = new Promise<void>((done) => {
        const { list } = files;
        files.list = async () => {
          const all = await list.call(files);
          files.list = list;
          done();
          return all;
        };
      });
      desk.prefs.set({ ...PREFS, workspace: true });
      const loading = desk.load();
      // One that fails has nothing to wait for.
      await Promise.race([read, loading]);
      return () => (go(), loading);
    };
    return { desk, gate, late };
  };
  const kept = async () =>
    (JSON.parse(await readFile(join(home, '.appliance/shell', `${SELF}.json`), 'utf8')).notes as Note[]).map(
      ({ text }) => text
    );
  return { on, kept, home };
}

test('one that is added while the projects are looked for stays', async () => {
  const { on, kept } = await shared();
  const { desk, late } = await on();
  let made;
  for (const text of ['The first makes the project', 'The next is in a list that is older']) {
    const finish = await late();
    assert.ok(await say(desk, text));
    made ??= desk.self();
    await finish();
    assert.ok(notes(desk)?.includes(text), text);
    assert.equal(desk.self(), made, 'what runs in it goes on');
  }
  assert.equal(made!.machine.power.peek(), 'running', 'which is not known before the list is there');
  // One that is on its way when the list comes.
  const [saving] = [say(desk, 'On its way'), await desk.load()];
  assert.ok(await saving);
  assert.equal(notes(desk)?.length, 3);
  assert.deepEqual(await kept(), notes(desk));
  const board = made!.board.peek();
  await desk.load();
  assert.equal(made!.board.peek(), board, 'what is the same is not drawn anew');
  desk.close();
});

test('a machine that has no board yet stays, with what runs on it', async () => {
  const { on, home } = await shared();
  await mkdir(join(home, '.appliance/vm/tide/workspace'), { recursive: true });
  await writeFile(join(home, '.appliance/vm/tide/vm.json'), '{"dev":true,"running":true}');
  const { desk } = await on();
  await desk.load();
  const [made] = desk.all.peek();
  assert.equal(made?.name, 'tide');
  await desk.load();
  assert.equal(desk.all.peek()[0], made);
  assert.ok(await desk.edit((board) => void (board.name = 'Tide'), made));
  // From then on it has one, which another window can take away.
  await rm(join(home, '.appliance/shell/tide.json'));
  assert.equal(await desk.edit((board) => void (board.name = 'High Tide'), made), false);
  await assert.rejects(readFile(join(home, '.appliance/shell/tide.json')), /ENOENT/);
  desk.close();
});

test('one that another window took away goes, and can be made again', async () => {
  const { on, kept, home } = await shared();
  const { desk } = await on();
  await say(desk, 'A');
  desk.prefs.set({ ...PREFS, workspace: true });
  await rm(join(home, '.appliance/shell', `${SELF}.json`));
  await desk.load();
  assert.equal(desk.self(), null);
  assert.ok(await say(desk, 'B'));
  assert.deepEqual(await kept(), ['B']);
  desk.close();
});

for (const [when, stops] of [
  ['that nobody waits for any more', true],
  ['that is not there yet', false],
] as const)
  test(`a list ${when} hides nothing that another window saved`, async () => {
    const { on, kept } = await shared();
    const [one, two] = [await on(), await on()];
    await say(one.desk, 'A');
    one.desk.go('settings');
    two.desk.go('settings');
    await has(two.desk);
    const [shown] = one.desk.self()!.board.peek().notes;
    await say(two.desk, 'B');
    // It has read both, and that is shown nowhere.
    const finish = await one.late();
    if (stops) {
      one.desk.stopLoading();
      await finish();
    }
    assert.deepEqual(notes(one.desk), ['A']);
    // Straight away, and through Settings.
    await one.desk.resolve(one.desk.self()!, shown);
    assert.deepEqual(await kept(), ['B']);
    one.desk.go('browse');
    one.desk.go('settings');
    assert.ok(await say(one.desk, 'C'));
    if (!stops) await finish();
    assert.deepEqual(
      [await kept(), notes(one.desk)],
      [
        ['B', 'C'],
        ['B', 'C'],
      ]
    );
    assert.ok(await say(two.desk, 'D'));
    await one.desk.load();
    assert.deepEqual(notes(one.desk), ['B', 'C', 'D'], 'and the next list has all');
    one.desk.close();
    two.desk.close();
  });

test('a list that nobody waits for makes no file that is there free to write over', async () => {
  const { on, kept } = await shared();
  const [one, two] = [await on(), await on()];
  await say(one.desk, 'A');
  const finish = await two.late();
  two.desk.stopLoading();
  await finish();
  assert.equal(two.desk.self(), null);
  assert.ok(await say(two.desk, 'B'));
  assert.deepEqual(await kept(), ['A', 'B']);
  one.desk.close();
  two.desk.close();
});

test('files that can’t be read again undo nothing', async () => {
  const { on, kept } = await shared();
  const { desk, gate, late } = await on();
  await say(desk, 'A');
  const finish = await late();
  await say(desk, 'B');
  gate.fails = true;
  await finish();
  gate.fails = false;
  assert.deepEqual(notes(desk), ['A', 'B']);
  assert.ok(await say(desk, 'C'));
  assert.deepEqual(
    [await kept(), notes(desk)],
    [
      ['A', 'B', 'C'],
      ['A', 'B', 'C'],
    ]
  );
  desk.close();
});

test('Settings has what another window saved, each time it is opened', async () => {
  const { on } = await shared();
  const [one, two] = [await on(), await on()];
  for (const text of ['A', 'B']) {
    await say(one.desk, text);
    two.desk.go('browse');
    two.desk.go('settings');
    for (let n = 0; n < 100 && !notes(two.desk)?.includes(text); n++) await settle();
    assert.equal(notes(two.desk)?.at(-1), text);
  }
  one.desk.close();
  two.desk.close();
});

test('one that another window put in its place is not resolved with it', async () => {
  const { on } = await shared();
  const [one, two] = [await on(), await on()];
  await say(one.desk, 'Smaller');
  one.desk.go('settings');
  const [shown] = one.desk.self()!.board.peek().notes;
  two.desk.go('settings');
  await has(two.desk);
  await two.desk.resolve(two.desk.self()!, shown);
  await say(two.desk, 'Larger');
  assert.equal(two.desk.self()!.board.peek().notes[0].id, shown.id);
  await one.desk.resolve(one.desk.self()!, shown);
  assert.deepEqual(notes(one.desk), ['Larger']);
  await one.desk.resolve(one.desk.self()!, one.desk.self()!.board.peek().notes[0]);
  assert.deepEqual(notes(one.desk), []);
  one.desk.close();
  two.desk.close();
});

test('how to comment is not said over an app that did not open', async () => {
  const { desk } = await another({});
  desk.go('open:org.example.none');
  await settle();
  assert.ok(desk.shelf.pageTrouble.peek());
  assert.equal(desk.hint.peek(), false);
  desk.close();
});

test('how to comment is kept as said only once it was', async () => {
  const { desk, host } = await another({});
  desk.newer.set('9.0.0');
  await desk.setWorkspace(true);
  await settle();
  assert.deepEqual([desk.hint.peek(), !!(await host.prefs()).hinted], [false, false]);
  desk.newerClosed.set('9.0.0');
  await settle();
  assert.deepEqual([desk.hint.peek(), !!(await host.prefs()).hinted], [true, true]);
  desk.close();
});

test('Settings lists those on Appliance, and nothing where there can be none', async () => {
  await host.change(SELF, () => kept()[1]);
  await desk.load();
  desk.all.set([]);
  await (desk as unknown as { findSelf(): Promise<unknown> }).findSelf();
  await since();
  desk.go('settings');
  const its = await since();
  assert.ok(its.has('settings.comments.card') && its.says('On the window'));
  assert.ok(!its.says('On its board'));
  // In a window that is for the Catalogue there is no project to open.
  desk.prefs.set({ ...PREFS, workspace: true });
  assert.equal((await since()).has('settings.comments'), 1);
  desk.only.set('catalogue');
  const alone = await since();
  assert.ok(alone.has('settings.comments.card') && !alone.has('settings.comments'));
  desk.only.set(null);
  desk.prefs.set({ ...PREFS });
  await settle();
  // With nothing left, a button that comes later is not the one that had the keyboard.
  const resolve = named('comments.resolve.a');
  const role = (id: number) =>
    every.findLast((op) => op.SetProp?.id === id && 'ButtonRole' in op.SetProp.prop)?.SetProp.prop.ButtonRole;
  runtime.dispatch([{ Node: { id: resolve, seq: 0, kind: { FocusChanged: true } } }]);
  await settle();
  assert.equal(role(resolve) ?? 'Normal', systemOf(navigator.platform) === 'mac' ? 'Default' : 'Normal');
  const own = desk.self()!;
  const all = own.board.peek();
  own.board.set({ ...all, notes: [] });
  await settle();
  own.board.set(all);
  await settle();
  const later = named('comments.resolve.a');
  assert.notEqual(later, resolve);
  assert.notEqual(role(later), 'Default');
  desk.go('browse');
  const { self } = host;
  Object.assign(host, { self: undefined });
  await since();
  desk.go('settings');
  assert.ok(!(await since()).has('settings.comments.card'));
  Object.assign(host, { self });
  desk.go('browse');
  await settle();
});

test('it is the system’s own where Appliance has no comments of its own', async () => {
  Object.assign(host, { self: undefined });
  assert.equal(desk.comment(['sidebar', 'window']), false);
  desk.prefs.set({ ...PREFS });
  await settle();
  assert.ok(!hears(named('sidebar')));
});
