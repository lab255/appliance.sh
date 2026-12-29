// What did not work is said on the page where it was done, and stays there.

import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { readdir, readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { DemoHost } from '../src/demo-host.ts';
import type { Consent } from '../src/shelf.ts';

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- what Aluminium is sent, of which each test looks at a part
type Op = Record<string, any>;
const ops: Op[] = [];
let runtime: { loaded(): number; start(): void; dispatch(events: object[]): void };
// Without a window: what one would be told is kept.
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
const { Failures } = await import('../src/failures.ts');
const { BROWSE, INSTALLED, SETTINGS } = await import('../src/applets.ts');

const host = new DemoHost();
const desk = app(host, { mac: true });
runtime!.loaded();
runtime!.start();
const settle = () => new Promise((done) => setTimeout(done, 20));
await settle();
/** What was sent since the last time, which is a moment later. */
const toasts = async () =>
  (await settle(), ops.splice(0)).flatMap((op) => (op.ShowToast ? [op.ShowToast.toast.message as string] : []));
const now = () => desk.failures.at(desk.place.peek());
const breaks = (why: string) => () => Promise.reject(new Error(why));

test('it is of one page, and stays until it is closed or something is done there again', () => {
  let here = 'a';
  const all = new Failures(() => here);
  const fail = all.attempt();
  // Wherever the person is by then.
  here = 'b';
  fail('Not saved', new Error('disk is full'));
  assert.equal(all.at('b'), undefined);
  assert.equal(all.at('a')?.title, 'Not saved');
  all.attempt();
  assert.equal(all.at('a')?.title, 'Not saved', 'something else was done, on another page');
  all.attempt('a', 'Not sent');
  assert.equal(all.at('a')?.title, 'Not saved', 'something else was saved along the way');
  all.attempt('a', 'Not saved');
  assert.equal(all.at('a'), undefined);
  fail('Not saved', 'why');
  all.clear('a');
  assert.equal(all.at('a'), undefined);
});

test('a reason is a sentence, but a name and what a program said stay as they are', () => {
  const all = new Failures(() => '');
  const why = (error: string) => {
    all.attempt()('', new Error(error));
    return all.at('')!.why;
  };
  assert.equal(why('the disk is full'), 'The disk is full.');
  assert.equal(why('Choose another.'), 'Choose another.');
  assert.equal(why('claude-code is not connected'), 'claude-code is not connected.');
  assert.equal(why('app.zip can’t be read'), 'app.zip can’t be read.');
  assert.equal(why('it failed\n  at line 4\n'), 'It failed.');
  assert.equal(all.at('')?.said, 'it failed\n  at line 4');
});

test('a setting that was not saved says so on that page, and what is saved later ends it', async () => {
  desk.go(SETTINGS);
  await toasts();
  const { savePrefs } = host;
  host.savePrefs = breaks('the disk is full');
  await desk.setWorkspace(true);
  assert.deepEqual(now(), { title: 'Your change wasn’t saved', why: 'The disk is full.', again: undefined });
  assert.equal((await toasts()).length, 0);
  desk.go(BROWSE);
  assert.equal(now(), undefined);
  desk.go(SETTINGS);
  assert.ok(now(), 'it is still there');
  host.savePrefs = savePrefs;
  await desk.setWorkspace(true);
  assert.equal(now(), undefined);
  await desk.setWorkspace(false);
});

test('Try Again installs the same file, and asks everything that was asked before', async () => {
  desk.go(INSTALLED);
  await toasts();
  const { install } = host.store;
  const got: [string, Consent][] = [];
  host.store.install = async (source, consent) => {
    got.push([source, consent]);
    throw new Error('it is no app');
  };
  const agreed = { digest: 'sha256:1', publisher: 'anyone', needs: ['net'] } as Consent;
  await desk.shelf.install('/tmp/own.zip', agreed);
  assert.equal(now()?.title, 'own.zip wasn’t installed');
  assert.equal(now()?.why, 'It is no app.');
  assert.equal((await toasts()).length, 0);
  now()!.again!();
  await settle();
  assert.deepEqual(got[1], ['/tmp/own.zip', { digest: 'sha256:1' }]);
  assert.ok(now(), 'it failed again');
  host.store.install = async () => null;
  now()!.again!();
  await settle();
  assert.equal(now(), undefined);
  assert.deepEqual(await toasts(), ['Installed']);
  host.store.install = install;
});

test('from a list that is old by now, Try Again looks for a new one first', async () => {
  const { shelf } = desk;
  desk.go(BROWSE);
  await shelf.browse();
  const item = shelf.listings.peek()!.find(({ id }) => !shelf.owned.peek()!.some((o) => o.id === id))!;
  const { install, browse } = host.store;
  const calls: string[] = [];
  host.store.install = async () => (calls.push('install'), null);
  host.store.browse = async () => (calls.push('browse'), browse.call(host.store));
  shelf.stale.set(true);
  await shelf.install(item.source);
  assert.equal(now()?.title, `${item.name} wasn’t installed`);
  assert.equal(calls.length, 0);
  now()!.again!();
  await settle();
  assert.deepEqual(calls, ['browse', 'install']);
  assert.equal(now(), undefined);
  Object.assign(host.store, { install, browse });
});

test('what is asked first is asked again', async () => {
  const { shelf } = desk;
  desk.go(INSTALLED);
  const { uninstall } = host.store;
  host.store.uninstall = breaks('it is in use');
  const alerts = async () => (await settle(), ops.splice(0)).flatMap((op) => (op.ShowAlert ? [op.ShowAlert] : []));
  await alerts();
  const owned = shelf.owned.peek()![0];
  shelf.uninstall(owned);
  const [{ id }] = await alerts();
  runtime.dispatch([{ Alert: { id, button: 0 } }]);
  await settle();
  assert.equal(now()?.title, `${owned.name} wasn’t uninstalled`);
  now()!.again!();
  assert.equal((await alerts()).length, 1);
  host.store.uninstall = uninstall;
  desk.failures.clear(INSTALLED);
});

test('no toast has a reason why something did not work', async () => {
  const src = new URL('../src/', import.meta.url);
  for (const name of await readdir(src)) {
    if (!name.endsWith('.ts')) continue;
    const text = await readFile(new URL(name, src), 'utf8');
    assert.doesNotMatch(text, /toast\([^;]*(?:error|why|problem)\b[^;]*\);/i, name);
  }
});
