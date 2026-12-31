// What a screen reader is told: once for each thing that comes about by itself,
// and nothing of what the person did or finds on the way.

import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { beforeEach, test } from 'node:test';
import { DemoHost } from '../src/demo-host.ts';
import { Changed, Unavailable, type Sink, type Status } from '../src/host.ts';
import type { Owned, Question, Store } from '../src/shelf.ts';

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- what Aluminium is sent, of which each test looks at a part
type Op = Record<string, any>;
const ops: Op[] = [];
let runtime: { loaded(): number; capabilities(json: string): void; start(): void };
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
// What is slow after ten seconds is slow after a tenth of one here.
const { setTimeout: wait } = globalThis;
Object.assign(globalThis, { setTimeout: (run: () => void, ms?: number) => wait(run, ms === 10_000 ? 100 : ms) });

const { app } = await import('../src/ui.ts');
const { BROWSE, INSTALLED, PLAYER, ABOUT, SETTINGS } = await import('../src/applets.ts');
const { NEW } = await import('../src/desk.ts');
const { formError } = await import('../src/parts.ts');
const { words } = await import('../src/words.ts');

const host = new DemoHost();
const store: Store = host.store;
const real = { start: host.start, run: host.run, converts: host.converts };
const sample = { browse: store.browse, install: store.install, installed: store.installed, open: store.open };
const desk = app(host, { mac: true });
runtime!.loaded();
runtime!.capabilities('{"announcements":true}');
runtime!.start();
const pause = (ms = 20) => new Promise<void>((done) => wait(done, ms));
await pause();
await desk.load();

/** What was said since the last time, a moment later. What is assertive has a mark. */
const heard = async (ms?: number) => {
  await pause(ms);
  return ops
    .splice(0)
    .flatMap(({ Announce: now }) => (now ? [(now.priority === 'Assertive' ? '! ' : '') + now.message] : []));
};
const breaks = (why: string) => () => Promise.reject(new Error(why));
const shop = () => desk.all.peek().find(({ name }) => name === 'corner-shop')!;
const JOURNAL = 'journal';

beforeEach(async () => {
  Object.assign(host, real);
  Object.assign(store, sample);
  await desk.shelf.refresh();
  desk.shelf.showAll();
  desk.go(BROWSE);
  await heard(520);
});

test('what failed is said with its reason, also once the person is on another page', async () => {
  desk.go(INSTALLED);
  store.install = async () => {
    desk.go(SETTINGS);
    throw Object.assign(new Error('ENOSPC: no space left on device'), { code: 'ENOSPC' });
  };
  await desk.shelf.install('/tmp/own.zip');
  assert.deepEqual(await heard(), ['“own.zip” wasn’t installed. The disk is full. Free some space, then try again.']);
  desk.go(INSTALLED);
  assert.deepEqual(await heard(), [], 'it is read on the way');
});

test('an app is installed by its name, in a toast, which is said by itself', async () => {
  const own = { ...(await store.installed())[0], id: 'own', name: 'Own App', digest: 'sha256:own' };
  const toasts = async () => {
    await pause();
    return ops.splice(0).flatMap(({ ShowToast, Announce }) => {
      assert.ok(!Announce);
      return ShowToast ? [ShowToast.toast.message] : [];
    });
  };
  const asks: Question = { about: 'needs', name: own.name, digest: own.digest, needs: [] };
  store.installed = async () => [own];
  store.install = async (_source, { digest }) => (digest ? null : asks);
  await desk.shelf.install('/tmp/own.zip');
  desk.shelf.agree();
  assert.deepEqual(await toasts(), ['Own App is installed']);
  store.install = async () => null;
  await desk.shelf.install('/tmp/other.zip');
  assert.deepEqual(await toasts(), ['“other.zip” is installed'], 'nothing said what is in it');

  // Agreed to for that one, but there is another file at its path by then, which has no questions.
  store.install = async () => asks;
  await desk.shelf.install('/tmp/own.zip');
  store.install = async (_source, { digest }) => {
    if (digest) throw new Changed('it changed');
    return null;
  };
  desk.shelf.agree();
  assert.deepEqual(await toasts(), ['“own.zip” is installed']);
});

test('why the page of an app installs nothing is said there', async () => {
  const item = desk.shelf.listings.peek()!.find(({ id }) => id !== JOURNAL)!;
  desk.go(ABOUT + item.id);
  store.install = async () => Promise.reject(new Unavailable('it is too old'));
  await desk.shelf.get(item);
  assert.deepEqual(await heard(), [`${words.browse.unavailable}. ${words.browse.unavailableHelp}`]);
  store.install = async () => Promise.reject(new Changed('it changed'));
  await desk.shelf.get(item);
  assert.deepEqual(await heard(), [words.page.changed]);
});

test('a list that can’t be shown, or is old, is said when that comes about, each time it is tried', async () => {
  store.browse = async () => ({ listings: await sample.browse.call(store).then((all) => all.listings), stale: true });
  const old = `${words.browse.offline}. ${words.browse.offlineHelp}`;
  await desk.shelf.browse();
  assert.deepEqual(await heard(), [old]);
  await desk.shelf.browse();
  assert.deepEqual(await heard(), [old]);
  desk.go(INSTALLED);
  desk.go(BROWSE);
  assert.deepEqual(await heard(), [], 'it was there when the page opened');
  desk.go(INSTALLED);
  store.installed = breaks('it did not say why');
  await desk.shelf.list();
  assert.deepEqual(await heard(), [`${words.installed.failed}. ${words.installed.failedHelp}`]);
  await desk.shelf.browse();
  assert.deepEqual(await heard(), [], 'that is on another page');
});

test('projects that can’t be listed are said where they would be', async () => {
  const { list } = host;
  host.list = breaks('it did not say why');
  await desk.load();
  assert.deepEqual(await heard(), [], 'no page about them is shown');
  desk.go('ext:workspace:plugin/page');
  await desk.load();
  assert.deepEqual(await heard(), [], 'nor on the page of a plugin');
  desk.go(NEW);
  await desk.load();
  assert.deepEqual(await heard(), [`${words.project.failed}. ${words.project.failedHelp}`]);
  host.list = list;
  await desk.load();
  await heard();
});

test('that an app is being opened is said, unless its page is there at once', async () => {
  let answer = (_page: string) => {};
  store.open = () => new Promise((done) => (answer = done));
  desk.go(PLAYER + JOURNAL);
  await pause(50);
  answer('about:blank');
  assert.deepEqual(await heard(400), [words.comments.how], 'said with the first app that opens');
  desk.go(BROWSE);
  desk.go(PLAYER + JOURNAL);
  assert.deepEqual((await heard(400)).sort(), [words.app.slow, 'Starting Journal…']);
  // Drawn anew, it is no other start.
  await desk.shelf.list();
  assert.deepEqual(await heard(400), []);
  desk.shelf.stopOpening();
  assert.deepEqual(await heard(400), []);
});

test('an app that did not open says why, and one that stops while it is open goes before what waits', async () => {
  store.open = breaks('its page did not answer\n  at line 4');
  desk.go(PLAYER + JOURNAL);
  assert.deepEqual(await heard(), ['Journal didn’t open. Its page did not answer.']);
  store.open = async () => ({ lacks: 'Connect' });
  await desk.shelf.open(JOURNAL);
  assert.deepEqual(await heard(), [`Journal didn’t open. ${words.app.lacks('Connect')}`]);

  const crashed = async (): Promise<Owned[]> =>
    (await sample.installed.call(store)).map((each) => ({ ...each, trouble: { exit: 137 } }));
  store.open = async () => 'about:blank';
  await desk.shelf.open(JOURNAL);
  assert.deepEqual(await heard(), []);
  store.installed = crashed;
  await desk.shelf.list();
  await desk.shelf.list();
  assert.deepEqual(await heard(), ['! Journal stopped unexpectedly'], 'once');
  // It was started again, so it is so again.
  store.installed = sample.installed;
  await desk.shelf.open(JOURNAL);
  store.installed = crashed;
  await desk.shelf.list();
  assert.deepEqual(await heard(), ['! Journal stopped unexpectedly']);
  store.installed = sample.installed;
  await desk.shelf.open(JOURNAL);
  desk.go(INSTALLED);
  store.installed = crashed;
  await desk.shelf.list();
  assert.deepEqual(await heard(), [], 'nobody is in it');
});

test('what became of a project is said of that one', async () => {
  const live = shop();
  const { name } = live.board.peek();
  const answer = (status: Status) => async (_: string, sink: Sink) => {
    sink.status({ is: 'running' });
    sink.status(status);
    return true;
  };
  desk.go(`appliance:${live.name}`);
  live.machine.power.set('stopped');
  await heard();
  host.start = answer({ is: 'done', code: 0 });
  await desk.start(live);
  assert.deepEqual(await heard(), [`${name} is ready`]);
  live.machine.power.set('stopped');
  host.start = answer({ is: 'failed', why: 'the network is gone' });
  await desk.start(live);
  assert.deepEqual(await heard(), [`${name} didn’t start. The network is gone.`]);
  host.start = answer({ is: 'done', code: 1 });
  await desk.start(live);
  assert.deepEqual(await heard(), [`${name} didn’t start. It did not start.`]);
  host.converts = breaks('it can’t be read');
  await desk.start(live);
  assert.deepEqual(await heard(), [`${name} didn’t start. It can’t be read.`]);
  live.machine.error.set(null);
  live.machine.power.set('running');
});

test('a card says how it ended, unless the person ended it or its project did', async () => {
  const live = shop();
  desk.go(`appliance:${live.name}`);
  const cards = live.board.peek().blocks;
  const said = async (kind: string, status: Status) => {
    const card = { ...cards.find((each) => each.kind === kind)!, title: 'It' };
    host.run = (_name, _id, _command, sink) => sink.status(status);
    desk.startBlock(live, card);
    return heard();
  };
  await heard();
  assert.deepEqual(await said('command', { is: 'running' }), []);
  assert.deepEqual(await said('command', { is: 'done', code: 0 }), ['It, done']);
  assert.deepEqual(await said('command', { is: 'done', code: 1 }), ['It, failed · exit 1']);
  assert.deepEqual(await said('command', { is: 'failed', why: 'no shell' }), ['It, failed']);
  assert.deepEqual(await said('command', { is: 'done', code: -1 }), []);
  assert.deepEqual(await said('service', { is: 'done', code: 0 }), []);
  assert.deepEqual(await said('service', { is: 'done', code: 1 }), ['It, failed · exit 1']);
  // Stopped before its terminal was there, which that calls a failure.
  const tests = cards.find((each) => each.kind === 'command')!;
  let status: Sink['status'] = () => {};
  host.run = (_name, _id, _command, sink) => (status = sink.status);
  desk.startBlock(live, tests);
  const first = status;
  desk.stopBlock(live, tests.id);
  desk.startBlock(live, tests);
  first({ is: 'failed', why: 'The terminal did not start.' });
  assert.deepEqual(await heard(), []);
  status({ is: 'failed', why: 'The terminal did not start.' });
  assert.deepEqual(await heard(), [`${tests.title}, failed`], 'nobody stopped this one');
  let end = () => {};
  host.run = (_name, _id, _command, sink) => (end = () => sink.status({ is: 'done', code: 143 }));
  desk.startBlock(live, cards.find((each) => each.kind === 'service')!);
  live.machine.power.set('stopping');
  end();
  assert.deepEqual(await heard(), []);
  live.machine.power.set('running');
});

test('a search says what it found once the typing stops', async () => {
  const { query } = desk.shelf;
  for (const typed of ['f', 'fe', 'feed']) {
    query.set(typed);
    assert.deepEqual(await heard(100), []);
  }
  assert.deepEqual(await heard(520), ['1 app']);
  query.set('no such thing');
  assert.deepEqual(await heard(520), ['No apps match your search']);
  desk.shelf.showAll();
  assert.deepEqual(await heard(520), [`${desk.shelf.listings.peek()!.length} apps`]);
  query.set('feed');
  desk.go(INSTALLED);
  assert.deepEqual(await heard(520), [], 'the page is gone');
});

test('that it takes long is said, but not once it is there', async () => {
  let there = () => {};
  store.installed = () => new Promise((done) => (there = () => done([])));
  desk.go(INSTALLED);
  desk.shelf.owned.set(null);
  assert.deepEqual(await heard(150), [words.states.slow]);
  there();
  await heard();
  desk.shelf.owned.set(null);
  await pause();
  desk.shelf.owned.set([]);
  assert.deepEqual(await heard(150), []);
});

test('what is wrong with a form is said each time, also if it is the same', () => {
  ops.length = 0;
  const error = formError();
  for (const each of ['Use a shorter name.', 'Use a shorter name.', '']) error.set(each);
  assert.deepEqual(
    ops.flatMap(({ Announce }) => (Announce ? [Announce.message] : [])),
    ['Use a shorter name.', 'Use a shorter name.']
  );
});
