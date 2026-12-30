// The sidebar says at which row something failed, until that was seen.

import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { beforeEach, test } from 'node:test';
import { DemoHost } from '../src/demo-host.ts';
import type { Question } from '../src/shelf.ts';

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- what Aluminium is sent, of which each test looks at a part
type Op = Record<string, any>;
const ops: Op[] = [];
let runtime: { loaded(): number; capabilities(json: string): void; start(): void; dispatch(events: object[]): void };
(globalThis as Record<symbol, unknown>)[Symbol.for('aluminium.host')] = {
  send: (some: string) => ops.push(...(JSON.parse(some) as Op[])),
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
const { ABOUT, BROWSE, INSTALLED, SETTINGS } = await import('../src/applets.ts');

const host = new DemoHost();
const { store } = host;
const desk = app(host, { mac: true });
runtime!.loaded();
runtime!.capabilities('{"announcements":true}');
runtime!.start();
const settle = () => new Promise((done) => setTimeout(done, 20));
await settle();
await desk.load();

const said: string[] = [];
let rows: Record<string, string | undefined> = {};
/** What the sidebar has at the end of each row, by its key. */
const marks = async () => {
  await settle();
  for (const { SetCompositeProp: now, Announce } of ops.splice(0)) {
    if (Announce) said.push(Announce.message);
    if (now?.name !== 'items' || !now.value.List?.[0]?.Record) continue;
    const items = (now.value.List as Op[]).map(({ Record: fields }) => Object.fromEntries(fields));
    if (items[0]?.section) rows = Object.fromEntries(items.map(({ key, badge }) => [key.Text, badge?.Text]));
  }
  return rows;
};
const heard = async () => (await marks(), said.splice(0));
/** Something is tried here, and fails when this is called. */
const fails = (what = 'Not saved', place?: string) => {
  const fail = desk.failures.attempt(place);
  return () => fail(what, new Error('the disk is full'));
};
const [ONE, TWO, PHOTOS] = ['recipe-box', 'journal', 'photo-sorter'].map((id) => ABOUT + id);
const shop = () => desk.all.peek().find(({ name }) => name === 'corner-shop')!;
const SHOP = 'appliance:corner-shop';

beforeEach(async () => {
  for (const place of [BROWSE, INSTALLED, ONE, TWO, PHOTOS, SHOP]) desk.failures.clear(place);
  desk.go(BROWSE);
  await heard();
});

test('an install that fails on another page marks the row of its own, until that is shown', async () => {
  const { install } = store;
  let end = () => {};
  store.install = () => new Promise((_, no) => (end = () => no(new Error('it broke'))));
  const done = desk.shelf.install('/tmp/own.zip');
  desk.go(INSTALLED);
  assert.equal((await marks())[BROWSE], undefined);
  end();
  await done;
  assert.deepEqual([(await marks())[BROWSE], rows[INSTALLED]], ['1 failed', undefined]);
  // It was said when it failed. That there is a mark is not.
  assert.equal((await heard()).length, 1);
  desk.choose(BROWSE);
  assert.equal((await marks())[BROWSE], undefined);
  assert.ok(desk.failures.at(desk.place.peek()), 'it is still there to be read');
  assert.deepEqual(await heard(), []);
  desk.go(INSTALLED);
  assert.equal((await marks())[BROWSE], undefined, 'it was seen');
  store.install = install;
});

test('what fails on the page that is shown marks nothing, then or later', async () => {
  fails()();
  assert.equal((await marks())[BROWSE], undefined);
  desk.go(SETTINGS);
  assert.equal((await marks())[BROWSE], undefined);
});

test('an app’s page is under the list it was opened from, and choosing that row opens it', async () => {
  desk.go(INSTALLED);
  desk.go(ONE);
  const fail = fails();
  desk.go(BROWSE);
  // Another list is where one goes back to by now.
  desk.go(TWO);
  fail();
  assert.deepEqual([(await marks())[BROWSE], rows[INSTALLED]], [undefined, '1 failed']);
  desk.choose(INSTALLED);
  assert.deepEqual([desk.place.peek(), desk.row()], [ONE, INSTALLED]);
  assert.equal((await marks())[INSTALLED], undefined);
  desk.leaveApp();
  assert.equal(desk.place.peek(), INSTALLED);
  desk.go(BROWSE);
  desk.choose(INSTALLED);
  assert.equal(desk.place.peek(), INSTALLED, 'as without a mark');
});

test('what goes on after a question is still under the list it was started from', async () => {
  const { install } = store;
  let answer = (_: Question) => {};
  store.install = async (_source, { unknown }) => {
    if (unknown) throw new Error('disk is full');
    return new Promise((done) => (answer = done));
  };
  desk.go(PHOTOS);
  const { source, digest } = desk.shelf.listings.peek()!.find(({ id }) => ABOUT + id === PHOTOS)!;
  void desk.shelf.install(source, { digest });
  desk.leaveApp();
  desk.go(INSTALLED);
  desk.go(TWO);
  await marks();
  answer({ about: 'publisher', name: 'Photo Sorter', publisher: 'Someone', signed: false });
  await settle();
  const { id } = ops.find((op) => op.ShowAlert)!.ShowAlert;
  runtime.dispatch([{ Alert: { id, button: 0 } }]);
  assert.deepEqual([(await marks())[BROWSE], rows[INSTALLED]], ['1 failed', undefined]);
  desk.choose(BROWSE);
  assert.equal(desk.place.peek(), PHOTOS);
  desk.leaveApp();
  assert.equal(desk.place.peek(), BROWSE);
  store.install = install;
});

test('a comment that was not kept marks it too, also if what failed there is done again from elsewhere', async () => {
  const from = desk.failures.from(BROWSE);
  desk.go(INSTALLED);
  desk.failures.lose(from, 'Not kept', 'You wrote: “One”');
  assert.equal((await marks())[BROWSE], '1 failed');
  fails('Not saved', BROWSE)();
  assert.equal((await marks())[BROWSE], '1 failed');
  desk.failures.attempt(BROWSE);
  assert.equal((await marks())[BROWSE], '1 failed');
  desk.go(BROWSE);
  assert.equal((await marks())[BROWSE], undefined);
  desk.failures.letGo(BROWSE, desk.failures.lostAt(BROWSE)[0]);
});

test('of several the latest is first, and the number goes down as each is seen', async () => {
  const list = fails();
  desk.go(ONE);
  const one = fails();
  desk.go(BROWSE);
  desk.go(TWO);
  const two = fails();
  desk.go(SETTINGS);
  two();
  one();
  list();
  two();
  assert.equal((await marks())[BROWSE], '3 failed');
  const seen = [];
  for (let n = 0; n < 4; n++) {
    desk.choose(BROWSE);
    seen.push([desk.place.peek(), (await marks())[BROWSE]]);
    if (n > 1) desk.go(SETTINGS);
  }
  assert.deepEqual(seen, [
    [TWO, '2 failed'],
    [BROWSE, '1 failed'],
    [ONE, undefined],
    [BROWSE, undefined],
  ]);
});

test('closing what it says, or trying again, takes the mark away without a visit', async () => {
  const fail = fails();
  desk.go(INSTALLED);
  fail();
  assert.equal((await marks())[BROWSE], '1 failed');
  desk.failures.clear(BROWSE);
  assert.equal((await marks())[BROWSE], undefined);
  fail();
  assert.equal((await marks())[BROWSE], '1 failed');
  const again = fails('Not saved', BROWSE);
  assert.equal((await marks())[BROWSE], undefined);
  again();
  assert.equal((await marks())[BROWSE], '1 failed');
});

test('a project that did not start says so, seen or not, and one that stopped says it once the rest was seen', async () => {
  const { machine } = shop();
  desk.go(SHOP);
  const fail = fails();
  desk.go('appliance:field-notes');
  machine.power.set('running');
  fail();
  assert.equal((await marks())[SHOP], '1 failed');
  machine.power.set('stopped');
  assert.equal((await marks())[SHOP], '1 failed');
  machine.error.set('it did not start');
  assert.equal((await marks())[SHOP], 'Failed');
  desk.choose(SHOP);
  assert.deepEqual([desk.place.peek(), (await marks())[SHOP]], [SHOP, 'Failed']);
  machine.error.set(null);
  assert.equal((await marks())[SHOP], 'Stopped');
  assert.deepEqual(await heard(), ['Not saved. The disk is full.']);
  machine.power.set('running');
});
