// A page that does not load says why in its place, and can be tried again.
// What Aluminium is told is looked at here, as it has no pages without a window.

import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { test } from 'node:test';
import { DemoHost } from '../src/demo-host.ts';
import { systemOf } from '../src/tokens.ts';

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- what Aluminium is sent, of which this looks at a part
type Op = Record<string, any>;
let runtime: { loaded(): number; capabilities(json: string): void; start(): void; dispatch(events: object[]): void };
/** What each widget that is there was last told. */
const drawn = new Map<number, Op>();
const parents = new Map<number, number>();
const ops: Op[] = [];
const remove = (id: number) => {
  drawn.delete(id);
  parents.delete(id);
  for (const [child, parent] of [...parents]) if (parent === id) remove(child);
};
(globalThis as Record<symbol, unknown>)[Symbol.for('aluminium.host')] = {
  send: (some: string) => {
    for (const op of JSON.parse(some) as Op[]) {
      ops.push(op);
      const put = op.InsertChild ?? op.InsertSlotChild;
      if (put) parents.set(put.child, put.parent);
      if (op.RemoveNode) remove(op.RemoveNode.id);
      if (op.SetProp) drawn.set(op.SetProp.id, { ...drawn.get(op.SetProp.id), ...op.SetProp.prop });
      const own = op.SetCompositeProp;
      if (own) drawn.set(own.id, { ...drawn.get(own.id), [own.name]: Object.values(own.value as object)[0] });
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
const { opens, sharesCookies } = await import('../src/web-page.ts');
const ADDRESS = 'http://corner-shop.localhost:4100/basket?token=secret';
let address = ADDRESS;
const host = new DemoHost(() => address);
const desk = app(host, { mac: true });
runtime!.loaded();
runtime!.capabilities('{"announcements":true}');
runtime!.start();
const settle = () => new Promise((done) => setTimeout(done, 50));
await settle();

const named = (name: string) => [...drawn].find(([, is]) => is.AccessibilityIdentifier === name)?.[0];
const send = (id: number, kind: object | string) => runtime.dispatch([{ Node: { id, seq: 1, kind } }]);
const view = () => [...drawn].find(([, is]) => is.url === address) as [number, Op];
const shows = (text: string) => [...drawn.values()].some((is) => is.Text === text);
const fails = (reason: string, url = ADDRESS) =>
  send(view()[0], { LoadFailed: { url, reason, detail: 'The load failed (NSURLErrorDomain -1022)' } });
const press = async (name: string) => {
  const id = named(name);
  assert.ok(id, `no ${name}`);
  send(id, 'Clicked');
  await settle();
};
const card = 'block.shop';

test('the reason is where the page would be, and Try Again loads it once more', async () => {
  desk.go('appliance:corner-shop');
  await settle();
  await press(`${card}.run`);
  assert.ok(view() && !view()[1].Hidden && !named(`${card}.problem`));
  for (const [reason, says] of [
    ['Other', 'The details say why.'],
    ['Unreachable', 'Nothing answered at its address.'],
  ]) {
    ops.length = 0;
    fails(reason);
    await settle();
    assert.ok(named(`${card}.problem`) && shows('This page didn’t load') && shows(says));
    assert.equal(view()[1].Hidden, true, 'nothing blank is below it');
    const told = ops.flatMap((op) => (op.Announce ? [op.Announce.message as string] : []));
    assert.deepEqual(told, [`A page in “Shop” didn’t load. ${says}`]);
    assert.ok(!named(`${card}.problem.close`), 'there is no page that it is in the way of');

    await press(`${card}.problem.details`);
    const said = 'http://corner-shop.localhost:4100/basket\nThe load failed (NSURLErrorDomain -1022)';
    assert.ok(shows(said), 'the address, without what may be secret, and the system’s own words');

    ops.length = 0;
    await press(`${card}.again`);
    assert.ok(!named(`${card}.problem`) && !view()[1].Hidden);
    assert.deepEqual(
      ops.flatMap((op) => op.SetCompositeProp ?? []),
      [{ id: view()[0], name: 'reload', value: { Bool: true } }]
    );
  }
  send(view()[0], { Navigated: ADDRESS });
  await settle();
  assert.ok(!named(`${card}.problem`) && !view()[1].Hidden);
});

test('a page that is there stays when a link of it leads nowhere, and not when it ends', async () => {
  fails('HostNotFound', 'http://nowhere.invalid/');
  await settle();
  assert.ok(named(`${card}.problem`) && shows('Its address wasn’t found.') && !view()[1].Hidden);
  await press(`${card}.problem.close`);
  assert.ok(!named(`${card}.problem`) && !view()[1].Hidden);
  fails('HostNotFound', 'http://nowhere.invalid/');
  await settle();
  send(view()[0], { Navigated: ADDRESS });
  await settle();
  assert.ok(!named(`${card}.problem`), 'it went on by itself');
  fails('ProcessEnded');
  await settle();
  assert.ok(named(`${card}.problem`) && view()[1].Hidden);
  await press(`${card}.again`);
  assert.ok(!named(`${card}.problem`) && !view()[1].Hidden);
});

test('what a page says to the app is heard by nobody', async () => {
  // Aluminium gives every page a way to send a text. What the shell has for commands is not behind it.
  ops.length = 0;
  for (const text of ['{"ask":"run","command":"ls"}', '{"SetWindowTitle":{"window":1,"title":"x"}}'])
    send(view()[0], { Message: text });
  await settle();
  assert.deepEqual(ops, []);
});

test('it is said that projects share cookies where they do, and only there', async () => {
  assert.ok(!named(`${card}.shared`), 'this one has a name of its own');
  await press(`${card}.run`);
  address = 'http://[::1]:4100/';
  await press(`${card}.run`);
  assert.ok(view() && named(`${card}.shared`));
  for (const url of [address, 'http://127.0.0.1:4100/x']) assert.ok(sharesCookies(url), url);
  for (const url of [ADDRESS, 'https://example.com/', './shop.html']) assert.ok(!sharesCookies(url), url);
});

test('a page is shown with the store of whose it is, and not at all if that can’t be had', async () => {
  const ID = '6f1f2f4e-1111-4111-8111-000000000001';
  const asked: object[] = [];
  let answer = async (): Promise<string> => ID;
  Object.assign(host, { pageStore: (whose: object) => (asked.push(whose), answer()) });
  /** It is Close while there is a page. */
  const load = async () => {
    if (view()) await press(`${card}.run`);
    await press(`${card}.run`);
  };
  // At an address where projects share their cookies if they have no store.
  assert.match(address, /::1/);
  await load();
  assert.equal(view()[1].store, ID);
  assert.ok(!named(`${card}.shared`));
  assert.deepEqual(asked, [{ project: 'corner-shop' }]);

  answer = async () => Promise.reject(new Error('The record can’t be read.'));
  await load();
  assert.ok(!view() && named(`${card}.problem`) && shows('The record can’t be read.'));

  // The same address again, for a project that has another one now.
  answer = async () => ID;
  await load();
  const other = ID.replace(/1$/, '2');
  answer = async () => other;
  await load();
  assert.equal(view()[1].store, other);
  Object.assign(host, { pageStore: undefined });
});

test('a page of this computer stays at its own address, and one of the web on the web', () => {
  const all: Record<ReturnType<typeof opens>, string[]> = {
    sameOrigin: [
      'http://[::1]:4100/',
      'http://127.0.0.1:4100/x',
      ADDRESS,
      'http://localhost:5173',
      'http://LOCALHOST/',
      'http://localhost?http://example.com/',
    ],
    https: [
      'https://example.com/',
      'http://example.com/',
      'http://localhost.example.com/',
      'http://a@localhost/',
      './shop.html',
    ],
  };
  for (const [what, urls] of Object.entries(all))
    for (const url of urls) {
      for (const system of ['mac', 'windows'] as const) assert.equal(opens(url, system), what, url);
      // A video in a page is not told from a link there. Another server of this computer is still refused.
      assert.equal(opens(url, 'linux'), what === 'sameOrigin' ? 'https' : what, url);
    }
});

test('a page that leads elsewhere stays, and says so once', async () => {
  await press(`${card}.run`);
  address = ADDRESS;
  await press(`${card}.run`);
  assert.equal(view()[1].opens, systemOf(navigator.platform) === 'linux' ? 'Https' : 'SameOrigin');
  send(view()[0], { Navigated: ADDRESS });
  ops.length = 0;
  for (const url of ['https://example.com/?a=1', 'http://[::1]:4101/?token=x']) {
    send(view()[0], { LoadFailed: { url, reason: 'Refused', detail: '' } });
    await settle();
    assert.ok(shows('This page leads to another address') && !view()[1].Hidden && !named(`${card}.again`));
  }
  const said = ops.flatMap((op) => (op.Announce ? [op.Announce.message as string] : []));
  assert.deepEqual(said.length, 1);
  assert.match(said[0], /^A page in “Shop” leads to another address. It can’t open here./);
  await press(`${card}.problem.details`);
  assert.ok(shows('http://[::1]:4101/?token=x'), 'whole, for the person’s browser');
  await press(`${card}.problem.close`);
  assert.ok(!named(`${card}.problem`));
});

test('a frame of another server of this computer is said, until there is another page', async () => {
  const empty = 'A part of this page is empty. It comes from localhost:4101, another server on this computer.';
  const frame = () =>
    send(view()[0], { LoadFailed: { url: 'https://localhost:4101/a?token=x', reason: 'FrameRefused', detail: '' } });
  const goes = (url: string) => () => send(view()[0], { Navigated: url });
  const [part, next] = [`${ADDRESS}#part`, ADDRESS.replace('basket', 'next')];
  for (const gone of [() => press(`${card}.framed.close`), goes(part), goes(next)]) {
    goes(ADDRESS)();
    frame();
    await settle();
    assert.ok(named(`${card}.framed`));
    // The same document still.
    goes(part)();
    await settle();
    assert.ok(shows(empty) && !view()[1].Hidden && !named(`${card}.problem`), 'the page is there');
    await gone();
    await settle();
    assert.ok(!named(`${card}.framed`));
  }
});

test('what is said of a document is not said of another one, nor of one at the same path elsewhere', async () => {
  const run = desk.current()!.runs.get('shop')!;
  const { origin } = new URL(ADDRESS);
  const warns = async (url: string) => {
    send(view()[0], { Navigated: url });
    await settle();
    return !!named(`${card}.framed`);
  };
  desk.framed(run, '/start?a=1', 'localhost:5174');
  desk.framed(run, '/basket', null);
  assert.equal(await warns(`${origin}/start?a=1`), true);
  // Some systems say this too when a page changes its own address. It is the same page still.
  assert.equal(await warns(`${origin}/start/step-2`), true);
  for (const elsewhere of ['https://example.com/another', 'https://example.com/start?a=1', 'about:blank']) {
    assert.equal(await warns(elsewhere), false, elsewhere);
    assert.equal(await warns(`${origin}/start?a=1`), true, 'back again');
  }
  assert.equal(await warns(`${origin}/basket`), false);
});
