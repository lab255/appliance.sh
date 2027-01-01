// What a person sees of a newer version. How it is looked for is in newer.test.ts.

import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { test } from 'node:test';
import { DemoHost } from '../src/demo-host.ts';
import type { Newer } from '../src/host.ts';
import { systemOf } from '../src/tokens.ts';

/** What a button with the keyboard is. Only a Mac gives Return to another one: see by-return.test.ts. */
const FOCUSED = systemOf(navigator.platform) === 'mac' ? 'Default' : 'Normal';

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- what Aluminium is sent, of which this looks at a part
type Op = Record<string, any>;
let runtime: { loaded(): number; capabilities(json: string): void; start(): void; dispatch(events: object[]): void };
/** What each widget that is there was last told, and what each is in. */
const drawn = new Map<number, Op>();
const parents = new Map<number, number>();
const said: string[] = [];
let menus: Op;
const remove = (id: number) => {
  drawn.delete(id);
  parents.delete(id);
  for (const [child, parent] of [...parents]) if (parent === id) remove(child);
};
(globalThis as Record<symbol, unknown>)[Symbol.for('aluminium.host')] = {
  send: (some: string) => {
    for (const op of JSON.parse(some) as Op[]) {
      const put = op.InsertChild ?? op.InsertSlotChild;
      if (put) parents.set(put.child, put.parent);
      if (op.RemoveNode) remove(op.RemoveNode.id);
      if (op.SetProp) drawn.set(op.SetProp.id, { ...drawn.get(op.SetProp.id), ...op.SetProp.prop });
      if (op.SetCommands) menus = op.SetCommands;
      if (op.Announce) said.push(`${op.Announce.priority} ${op.Announce.message}`);
    }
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
const { BROWSE, BUILD, INSTALLED, SETTINGS } = await import('../src/applets.ts');
const { words } = await import('../src/words.ts');

const settle = () => new Promise((done) => setTimeout(done, 20));
let version: string | null = null;
let changed: (() => void) | null = null;
let opened = 0;
/** Each look that was asked for and goes on, by how to end it. */
const looks: { resolve(answered: boolean): void; reject(error: unknown): void }[] = [];
const newer: Newer = {
  version: () => version,
  look: () => new Promise((resolve, reject) => void looks.push({ resolve, reject })),
  onChange: (callback) => {
    changed = callback;
    return () => (changed = null);
  },
  openPage: () => void opened++,
};
const host = Object.assign(new DemoHost(), { release: { name: 'Appliance', version: '1.76.0' }, newer });
const desk = app(host, { mac: true });
runtime!.loaded();
runtime!.capabilities('{"announcements":true}');
runtime!.start();
await settle();

const find = (id: string) => [...drawn].find(([, its]) => its.AccessibilityIdentifier === id)?.[0];
const shows = () => [find('newer.open') !== undefined, find('settings.newer') !== undefined];
const texts = () => JSON.stringify([...drawn.values()]);
const press = async (id: string) => {
  runtime.dispatch([{ Node: { id: find(id)!, seq: 0, kind: 'Clicked' } }]);
  await settle();
};
const go = async (place: string) => {
  desk.go(place);
  await settle();
};
/** As in a new window. */
const fresh = async (place: string) => {
  desk.newerClosed.set(null);
  desk.looked.set(null);
  await comes(null);
  await go(place);
  said.length = 0;
};
const comes = async (next: string | null) => {
  version = next;
  changed!();
  await settle();
};

/** The look that goes on ends, with the version that is there to be downloaded. */
const ends = async (answered: boolean, its: string | null = version) => {
  if (answered) version = its;
  looks.shift()!.resolve(answered);
  await settle();
};
const text = (id: string) => drawn.get(find(id) ?? -1)?.Text;
const UP_TO_DATE = 'Appliance 1.76.0 is up to date';
const FAILED = 'Appliance couldn’t check for updates. Make sure you’re online, then check again.';

test('without one there is nothing', async () => {
  for (const place of [BROWSE, SETTINGS]) {
    await go(place);
    assert.deepEqual(shows(), [false, false]);
  }
});

test('one that comes is a line on every page, and in Settings with the version that is here', async () => {
  await fresh(BROWSE);
  await comes('1.77.0');
  assert.deepEqual(shows(), [true, false]);
  assert.match(texts(), /Appliance 1\.77\.0 is available/);
  assert.deepEqual(said, ['Polite Appliance 1.77.0 is available']);
  await go(SETTINGS);
  assert.deepEqual(shows(), [false, true]);
  assert.match(texts(), /Appliance 1\.77\.0 is available/);
  assert.match(texts(), /Version 1\.76\.0/);
  await go(INSTALLED);
  assert.deepEqual(shows(), [true, false]);
});

test('both lead to the page, and nothing else is done', async () => {
  await fresh(BROWSE);
  await comes('1.77.0');
  opened = 0;
  await press('newer.open');
  assert.equal(opened, 1);
  await go(SETTINGS);
  await press('settings.newer');
  assert.equal(opened, 2);
});

test('the line can be closed until the next version, and Settings goes on saying it', async () => {
  await fresh(BROWSE);
  await comes('1.77.0');
  await press('newer.close');
  // The same one is not said again, either.
  said.length = 0;
  await comes(null);
  await comes('1.77.0');
  assert.deepEqual(shows(), [false, false]);
  assert.deepEqual(said, []);
  await go(INSTALLED);
  assert.deepEqual(shows(), [false, false]);
  await go(SETTINGS);
  assert.deepEqual(shows(), [false, true]);
  await go(BROWSE);
  await comes('1.78.0');
  assert.deepEqual(shows(), [true, false]);
  assert.match(texts(), /Appliance 1\.78\.0 is available/);
  await comes(null);
  assert.deepEqual(shows(), [false, false]);
});

test('a button that has the keyboard keeps it, and Return, when another version comes', async () => {
  const role = (id: number) => drawn.get(id)!.ButtonRole;
  const focus = (id: number, focused: boolean) =>
    runtime.dispatch([{ Node: { id, seq: 0, kind: { FocusChanged: focused } } }]);
  // This page has a default button of its own.
  await fresh(BUILD);
  await comes('1.77.0');
  const close = find('newer.close')!;
  focus(close, true);
  await settle();
  assert.equal(role(close), FOCUSED);
  await comes('1.78.0');
  assert.match(texts(), /Appliance 1\.78\.0 is available/);
  assert.deepEqual([find('newer.close'), role(close)], [close, FOCUSED]);
  focus(close, false);
  for (const [place, id] of [
    [BROWSE, 'newer.open'],
    [SETTINGS, 'settings.newer'],
  ]) {
    await go(place);
    const button = find(id);
    await comes('1.79.0');
    await comes('1.80.0');
    assert.equal(find(id), button, id);
  }
});

test('a person can look now, and hears and sees how it ends', async () => {
  await fresh(SETTINGS);
  assert.equal(text('settings.looked'), undefined, 'nobody looked yet');
  const button = find('settings.look');
  await press('settings.look');
  assert.equal(text('settings.looked'), 'Checking for updates…');
  await press('settings.look');
  assert.equal(looks.length, 1, 'one at a time');
  await ends(true);
  assert.equal(text('settings.looked'), UP_TO_DATE);
  assert.match(text('settings.checked'), /^Checked at \d/);
  // The same again is said again.
  await press('settings.look');
  await ends(true);
  await press('settings.look');
  await ends(false);
  assert.equal(text('settings.looked'), FAILED);
  assert.equal(text('settings.checked'), undefined);
  assert.doesNotMatch(texts(), /up to date/);
  await press('settings.look');
  await ends(true, '1.77.0');
  assert.equal(text('settings.looked'), undefined);
  assert.deepEqual(shows(), [false, true]);
  const looking = 'Polite Checking for updates…';
  assert.deepEqual(said, [
    ...[looking, `Polite ${UP_TO_DATE}`, looking, `Polite ${UP_TO_DATE}`],
    ...[looking, `Polite ${FAILED}`, looking, 'Polite Appliance 1.77.0 is available'],
  ]);
  assert.equal(find('settings.look'), button, 'it keeps the keyboard');
});

test('a look that fails takes nothing away that is known', async () => {
  await fresh(SETTINGS);
  await comes('1.77.0');
  const download = find('settings.newer');
  said.length = 0;
  await press('settings.look');
  assert.equal(find('settings.newer'), download);
  await ends(false);
  assert.equal(text('settings.looked'), FAILED);
  assert.equal(find('settings.newer'), download);
  assert.match(texts(), /Appliance 1\.77\.0 is available/);
  // A minute later the window reads that again.
  await comes('1.77.0');
  assert.equal(text('settings.looked'), FAILED);
  assert.deepEqual(said.slice(2), [], 'and says it no second time');
  // It is said again although it was known, as somebody asked.
  await press('settings.look');
  await ends(true);
  assert.deepEqual(said.slice(1), [`Polite ${FAILED}`, said[0], 'Polite Appliance 1.77.0 is available']);
});

test('how a look ended stays until the next one, whatever comes meanwhile', async () => {
  await fresh(SETTINGS);
  await press('settings.look');
  looks.shift()!.reject(new Error('no'));
  await settle();
  assert.equal(text('settings.looked'), FAILED);
  // Another program found one.
  said.length = 0;
  await comes('1.77.0');
  assert.deepEqual([text('settings.looked'), shows()], [FAILED, [false, true]]);
  assert.deepEqual(said, ['Polite Appliance 1.77.0 is available']);
  await go(BROWSE);
  await go(SETTINGS);
  assert.equal(text('settings.looked'), FAILED);
  assert.equal(said.length, 1);

  // It is up to date for as long as nobody knows of a higher one.
  await fresh(SETTINGS);
  await press('settings.look');
  await ends(true);
  assert.equal(text('settings.looked'), UP_TO_DATE);
  await comes('1.77.0');
  assert.equal(text('settings.looked'), undefined);
  assert.doesNotMatch(texts(), /up to date/);
  assert.deepEqual(shows(), [false, true]);
});

test('one that is taken back is not there any more, and that alone is not “up to date”', async () => {
  await fresh(SETTINGS);
  await press('settings.look');
  await ends(true, '9.0.0');
  assert.deepEqual(shows(), [false, true]);
  said.length = 0;
  await comes(null);
  assert.deepEqual([text('settings.looked'), shows()], [undefined, [false, false]]);
  assert.doesNotMatch(texts(), /up to date|9\.0\.0/);
  assert.deepEqual(said, []);
  // A look that finds nothing newer takes it back, too, and knows.
  await comes('9.0.0');
  await press('settings.look');
  await ends(true, null);
  assert.deepEqual([text('settings.looked'), shows()], [UP_TO_DATE, [false, false]]);
});

test('one that comes while a look goes on is there at once', async () => {
  await fresh(SETTINGS);
  await press('settings.look');
  await comes('1.77.0');
  assert.deepEqual([text('settings.looked'), shows()], ['Checking for updates…', [false, true]]);
  await ends(false);
  assert.deepEqual([text('settings.looked'), shows()], [FAILED, [false, true]]);
});

test('the menu of the app has it after About, leads to the top of Settings and looks at once', async () => {
  const [group, entries] = menus.groups[0];
  assert.deepEqual([group, entries], ['App', [{ Command: 'look' }]]);
  const { title } = menus.commands.find((command: Op) => command.id === 'look');
  assert.equal(title, words.settings.lookMenu);
  const choose = async () => {
    runtime.dispatch([{ Command: { id: 'look', callback: 0, window: 1 } }]);
    await settle();
  };
  for (const place of [BROWSE, SETTINGS]) {
    await fresh(place);
    const before = find('settings.look');
    await choose();
    assert.equal(desk.place.peek(), SETTINGS);
    assert.equal(text('settings.looked'), 'Checking for updates…');
    assert.notEqual(find('settings.look'), before, 'a new page, so one that was scrolled is at its top');
    await choose();
    assert.equal(looks.length, 1);
    await ends(true);
    assert.equal(text('settings.looked'), UP_TO_DATE);
  }
});

test('a window that closes stops listening', () => {
  desk.close();
  assert.equal(changed, null);
});
