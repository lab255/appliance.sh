// The welcome is for who has nothing here yet, and is shown once.

import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { test } from 'node:test';
import { parsePrefs, type Prefs } from '../src/applets.ts';
import { DemoHost } from '../src/demo-host.ts';
import { Unreachable } from '../src/host.ts';
import type { Browsed, Owned } from '../src/shelf.ts';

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

type Saved = { prefs: string | null };
const settle = () => new Promise((done) => setTimeout(done, 5));

/** A window on a computer that has this. `saved`: what is chosen there, as it is kept. What it reads can change. */
function computer(saved: Saved = { prefs: null }) {
  const host = new DemoHost();
  host.prefs = async () => parsePrefs(saved.prefs);
  host.savePrefs = async (change: Partial<Prefs>) => {
    saved.prefs = JSON.stringify({ ...parsePrefs(saved.prefs), ...change });
  };
  const { store } = host;
  const listings = store.browse.bind(store);
  const some = store.installed.bind(store);
  const has = {
    installed: async (): Promise<Owned[]> => [],
    catalogue: async (): Promise<Partial<Browsed>> => ({}),
  };
  store.installed = () => has.installed();
  store.browse = async () => ({ ...(await listings()), ...(await has.catalogue()) }) as never;
  return { desk: new Desk(host), has, some, saved, welcomed: () => parsePrefs(saved.prefs).welcomed === true };
}
type Computer = ReturnType<typeof computer>;
/** Open it, and say whether it welcomes. */
async function opened({ desk }: Computer): Promise<boolean> {
  await desk.begin();
  await settle();
  return desk.welcomes.peek();
}
const fails = async () => {
  throw new Unreachable('it did not answer');
};
/** A Catalogue that takes its time. */
function slow({ has }: Computer): () => Promise<void> {
  let answer = () => {};
  has.catalogue = () => new Promise((done) => (answer = () => done({})));
  return async () => {
    answer();
    await settle();
  };
}

test('who opens it for the first time is welcomed, and not again', async () => {
  const saved = { prefs: null };
  assert.equal(await opened(computer(saved)), true);
  assert.equal(await opened(computer(saved)), false);
});

test('who has an app or builds already is not', async () => {
  const one = computer();
  one.has.installed = one.some;
  assert.equal(await opened(one), false);
  assert.equal(one.welcomed(), false);
  assert.equal(await opened(computer({ prefs: '{"workspace":true}' })), false);
});

test('without a Catalogue from now it is left for when there is one', async () => {
  const one = computer();
  one.has.catalogue = fails;
  assert.equal(await opened(one), false);
  // `saved` alone is a list that is still good, but not read now.
  for (const how of [{ stale: true }, { saved: true }]) {
    one.has.catalogue = async () => how;
    await one.desk.shelf.browse();
    await settle();
    assert.equal(one.desk.welcomes.peek() || one.welcomed(), false, JSON.stringify(how));
  }
  one.has.catalogue = async () => ({});
  await one.desk.shelf.browse();
  await settle();
  assert.ok(one.desk.welcomes.peek() && one.welcomed());
});

test('it counts as shown once it can be seen, not on another page', async () => {
  const one = computer();
  const answer = slow(one);
  const ready = one.desk.begin();
  await settle();
  one.desk.go('settings');
  await answer();
  await ready;
  assert.equal(one.desk.welcomes.peek() || one.welcomed(), false);
  one.desk.go('browse');
  await settle();
  assert.ok(one.desk.welcomes.peek() && one.welcomed());
});

test('what is installed has to be known, also after an earlier answer', async () => {
  const one = computer();
  const answer = slow(one);
  const ready = one.desk.begin();
  await settle();
  // It was nothing, and then it could not be read.
  one.has.installed = fails;
  await one.desk.shelf.list();
  await answer();
  await ready;
  assert.equal(one.desk.welcomes.peek() || one.welcomed(), false);
  // Nor while it is being read again.
  let list = () => {};
  one.has.installed = () => new Promise((done) => (list = () => done([])));
  const again = one.desk.shelf.list();
  await settle();
  assert.equal(one.desk.welcomes.peek() || one.welcomed(), false);
  list();
  await again;
  await settle();
  assert.ok(one.desk.welcomes.peek() && one.welcomed());
});

test('nor is it shown again while what is installed is not known', async () => {
  const one = computer();
  assert.equal(await opened(one), true);
  one.desk.go('installed');
  one.has.installed = fails;
  await one.desk.shelf.list();
  one.desk.go('browse');
  assert.equal(one.desk.welcomes.peek(), false);
  let list = () => {};
  one.has.installed = () => new Promise((done) => (list = () => done([])));
  const again = one.desk.shelf.list();
  assert.equal(one.desk.welcomes.peek(), false);
  list();
  await again;
  assert.equal(one.desk.welcomes.peek(), true);
});

test('it makes room for what did not work, and comes back', async () => {
  const one = computer();
  assert.ok(await opened(one));
  one.desk.failures.attempt()('Not installed', 'the disk is full');
  assert.equal(one.desk.welcomes.peek(), false);
  one.desk.failures.clear(one.desk.place.peek());
  assert.equal(one.desk.welcomes.peek(), true);
  // Nor does it count as shown while that is there.
  const other = computer();
  const { desk } = other;
  other.has.installed = fails;
  await opened(other);
  desk.failures.attempt()('Not installed', 'the disk is full');
  other.has.installed = async () => [];
  await desk.shelf.list();
  await settle();
  assert.equal(other.welcomed(), false);
  desk.failures.clear(desk.place.peek());
  await settle();
  assert.ok(desk.welcomes.peek() && other.welcomed());
});

test('of two windows one welcomes', async () => {
  const saved = { prefs: null };
  const both = [computer(saved), computer(saved)];
  const answers = both.map(slow);
  const ready = both.map(({ desk }) => desk.begin());
  await settle();
  for (const answer of answers) await answer();
  await Promise.all(ready);
  assert.deepEqual(
    both.map(({ desk }) => desk.welcomes.peek()),
    [true, false]
  );
});

test('it ends with the first project or app', async () => {
  const one = computer();
  assert.equal(await opened(one), true);
  await one.desk.setWorkspace(true);
  assert.equal(one.desk.welcomes.peek(), false);
  await one.desk.setWorkspace(false);
  one.desk.go('browse');
  assert.equal(one.desk.welcomes.peek(), false);

  const other = computer();
  assert.equal(await opened(other), true);
  other.has.installed = other.some;
  await other.desk.shelf.list();
  assert.equal(other.desk.welcomes.peek(), false);
  other.has.installed = async () => [];
  await other.desk.shelf.list();
  await settle();
  assert.equal(other.desk.welcomes.peek(), false);
});
