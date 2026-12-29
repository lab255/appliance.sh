// The page's side of the connection: how it gets in, and that nothing is lost or
// done twice when the connection breaks. Without a browser, and mostly against the real server.

import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { test, type TestContext } from 'node:test';
import { WebSocket } from 'ws';
import type { Around, Connection as Any, Socket, Stand } from '../src/connection.ts';
import { openDoor } from '../src/serve/door.ts';
import { readFiles } from '../src/serve/files.ts';
import { SOCKET, type FromServer } from '../src/serve/api.ts';
import { Sessions, type SignIn } from '../src/serve/sessions.ts';
import { thisComputer } from '../src/serve/ways.ts';
import { arrive } from '../web/address.ts';
import { keyOf, newPair } from '../web/key.ts';
import { BUILD, freePort, journal, Recorder, signedIn, token, writePage } from './serving.ts';

// Without a window: what it would show goes nowhere.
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
const { Connection, FIRST, LAST } = await import('../src/connection.ts');
const { RemoteHost } = await import('../src/remote-host.ts');
const { AtComputer, Changed, Unavailable, Unreachable } = await import('../src/host.ts');
const { PREFS } = await import('../src/applets.ts');
const { words } = await import('../src/words.ts');

const key = await keyOf(await newPair());
const soon = async (what: string, is: () => boolean) => {
  for (const end = Date.now() + 5000; Date.now() < end; await new Promise((done) => setTimeout(done, 5)))
    if (is()) return;
  assert.fail(`never: ${what}`);
};
const settle = async () => {
  for (let n = 0; n < 20; n++) await new Promise((done) => setImmediate(done));
};

/** Appliance on a port, and pages that connect to it. */
async function start(t: TestContext) {
  const way = thisComputer(await freePort());
  const store = new Recorder();
  const signIn: SignIn = {
    begin: async () => ({ url: 'https://account.example/', state: token('state') }),
    finish: async (_key, { code }) => (code === 'good' ? 'good' : 'not good'),
    forget: () => [],
  };
  const asked: string[] = [];
  const sessions = new Sessions({
    ...{ way, store, signIn, account: signedIn(), changed: () => undefined, log: () => undefined },
    ...{ tell: async () => undefined, broke: () => undefined },
    ask: async ({ code }) => !!asked.push(code),
  });
  const files = readFiles(writePage(t));
  const { welcome, planted, delivered } = sessions;
  const listen = () =>
    openDoor({ way, files, welcome, planted, delivered, broke: (error) => assert.fail(error as Error) });
  let door = await listen();
  t.after(() => door.close());
  const left: string[] = [];
  const ticket = sessions.ticket();
  delivered(ticket);
  const page = (its?: Around['its'], change: Partial<Around> = {}) =>
    new Connection(() => new WebSocket(`ws://${way.host}${SOCKET}`, { origin: way.origin }) as unknown as Socket, {
      ...{ origin: way.origin, build: BUILD, ticket, its },
      ...{
        leave: (url, state) => void left.push(url, state),
        openTab() {},
        dropKey() {},
        renew: () => false,
        isSeen: () => true,
      },
      ...change,
    });
  const enter = async () => {
    const first = page();
    first.start(key);
    await soon('the way to the account site', () => first.stand.peek().is === 'leaving');
    const connection = page({ code: 'good', state: token('state') });
    const stood: Stand['is'][] = [];
    const { set } = connection.stand;
    connection.stand.set = (now) => (stood.push(now.is), set.call(connection.stand, now));
    connection.start(key);
    await soon('that it is in', () => connection.stand.peek().is === 'in');
    return { connection, stood };
  };
  return {
    ...{ way, store, sessions, asked, left, page, enter },
    /** Every connection breaks, and there is no other before `back`. What is being done goes on. */
    away: async () => {
      // Without a word, unlike when it is turned off.
      const talks = [...(sessions as unknown as { visitors: Set<{ line: { drop(): void } }> }).visitors];
      for (const { line } of talks) line.drop();
      await door.close();
    },
    back: async () => void (door = await listen()),
  };
}

test('a page gets in by the account site and the person at the computer', async (t) => {
  const { enter, left, asked, sessions } = await start(t);
  const { connection, stood } = await enter();
  assert.deepEqual(left, ['https://account.example/', token('state')]);
  assert.deepEqual(stood, ['waiting', 'in']);
  assert.equal(asked.length, 1);
  assert.equal(sessions.guests()[0].code, asked[0]);
  assert.equal((await connection.call('catalogue.browse', {})).listings[0].id, 'journal');
});

test('what was asked while the connection was gone is asked once it is back', async (t) => {
  const { enter, away, back, store, left } = await start(t);
  const { connection, stood } = await enter();
  await away();
  await soon('that it is lost', () => connection.stand.peek().is === 'lost');
  const both = Promise.all([
    connection.call('catalogue.installed', {}),
    connection.call('catalogue.stop', { id: 'journal' }),
  ]);
  await back();
  connection.wake();
  assert.equal((await both)[0].length, 2);
  assert.deepEqual(
    store.asked.filter(([what]) => what === 'stop'),
    [['stop', 'journal']]
  );
  // Its session is the one it had, so there was no other sign-in.
  assert.equal(left.length, 2);
  assert.deepEqual(stood.slice(-2), ['lost', 'in']);
});

for (const [when, isDone] of [
  ['while the page was gone', true],
  ['after it was back', false],
] as const)
  test(`what was being done when the connection broke is not done again, and ended ${when}`, async (t) => {
    const { enter, away, back, store } = await start(t);
    const { connection } = await enter();
    let go!: (value?: unknown) => void;
    store.first = (what) => (what === 'browse' ? Promise.resolve() : new Promise((done) => (go = done)));
    const browsed = connection.call('catalogue.browse', {});
    store.listings = [];
    await browsed;
    const reads = connection.call('catalogue.installed', {});
    await soon('that it is read', () => store.asked.at(-1)![0] === 'installed');
    const read = go;
    store.first = (what) => (what === 'stop' ? new Promise((done) => (go = done)) : Promise.resolve());
    const stops = connection.call('catalogue.stop', { id: 'journal' });
    await soon('that it is being stopped', () => store.asked.at(-1)![0] === 'stop');
    await away();
    read();
    if (isDone) go();
    await settle();
    await back();
    connection.wake();
    await soon('that it is in', () => connection.stand.peek().is === 'in');
    assert.equal((await reads).length, 2);
    if (!isDone) {
      const { said } = await Promise.race([
        stops.then(() => ({ said: 'done' })),
        new Promise<{ said: string }>((done) => setTimeout(() => done({ said: 'nothing' }), 100)),
      ]);
      assert.equal(said, 'nothing');
      go();
    }
    assert.equal(await stops, null);
    assert.equal(store.asked.filter(([what]) => what === 'stop').length, 1);
  });

/** Appliance as this test says it is, one connection after the other. */
function pretend(change: Partial<Around> = {}) {
  const sockets: (Socket & { sent: Record<string, unknown>[]; closed: boolean })[] = [];
  const renewed: string[] = [];
  const connection: Any = new Connection(
    () => {
      const socket = {
        ...{ onmessage: null, onclose: null, sent: [] as Record<string, unknown>[], closed: false },
        send: (text: string) => void socket.sent.push(JSON.parse(text)),
        close: () => void (socket.closed = true),
      };
      sockets.push(socket);
      return socket;
    },
    {
      ...{ origin: 'http://localhost:1', build: BUILD, leave() {}, openTab() {}, dropKey() {}, isSeen: () => true },
      ...{ renew: (build) => !!renewed.push(build) },
      ...change,
    }
  );
  const sent = () => sockets.at(-1)!.sent;
  const say = async (message: FromServer) => {
    sockets.at(-1)!.onmessage!({ data: JSON.stringify(message) } as MessageEvent);
    for (let n = 0; n < 3; n++) await settle();
  };
  const challenge = async (build = BUILD) => {
    await say({ is: 'challenge', nonce: token('nonce'), api: 1, build });
    // It takes as long as a signature does.
    if (build === BUILD) await soon('its hello', () => sent().length > 0);
  };
  const enter = async (endsAt = new Date(Date.now() + 12 * 60 * 60_000)) => {
    connection.start(key);
    await challenge();
    await say({ is: 'ready', session: token('session'), endsAt: endsAt.toISOString() });
  };
  return { connection, sockets, renewed, sent, say, challenge, enter, stand: () => connection.stand.peek() };
}

test('a page that is out does nothing by itself', async () => {
  for (const why of [
    'elsewhere',
    'ended',
    'refused',
    'no-answer',
    'idle',
    'off',
    'try-later',
    'open-from-app',
  ] as const) {
    const { connection, sockets, say, enter, stand } = pretend();
    await enter();
    const call = connection.call('catalogue.stop', { id: 'journal' });
    await Promise.all([say({ is: 'end', why }), assert.rejects(call, { message: 'unknown' })]);
    sockets[0].onclose?.({} as CloseEvent);
    connection.wake();
    assert.deepEqual(stand(), { is: 'over', why });
    assert.equal(sockets.length, 1, why);
  }
});

test('a session that is over is followed by another, if somebody is there', async () => {
  let seen = true;
  const { connection, sockets, sent, say, challenge, enter, stand } = pretend({ isSeen: () => seen });
  await enter();
  await say({ is: 'end', why: 'expired' });
  assert.deepEqual([sockets.length, stand().is], [2, 'joining']);
  await challenge();
  // Not with the session that is over.
  assert.deepEqual(Object.keys(sent()[0]).sort(), ['api', 'build', 'is', 'key', 'proof']);
  await say({ is: 'ready', session: token('two'), endsAt: new Date().toISOString() });
  seen = false;
  await say({ is: 'end', why: 'expired' });
  assert.deepEqual([sockets.length, stand()], [2, { is: 'over', why: 'expired' }]);
  // The person wants to be somebody else, also if the connection breaks before the account site is reached.
  for (const fresh of [true, false]) {
    connection.again(fresh);
    for (let n = 0; n < 2; n++) {
      await challenge();
      assert.equal(sent()[0].fresh, fresh || undefined);
      sockets.at(-1)!.onclose!({} as CloseEvent);
      connection.wake();
    }
    await say({ is: 'end', why: 'try-later' });
  }
});

test('a page that came from the account site does not go there again by itself', async () => {
  const left: string[] = [];
  const signin = { is: 'signin', url: 'https://account.example/', state: token('state') } as const;
  const { connection, sockets, sent, say, challenge, stand } = pretend({
    ...{ isBack: true, its: { code: 'good', state: token('state') } },
    leave: (url) => void left.push(url),
  });
  connection.start(key);
  await challenge();
  // Its code was good for once, and nobody knows whether it was used.
  sockets[0].onclose!({} as CloseEvent);
  connection.wake();
  await challenge();
  assert.equal(sent()[0].with, undefined);
  await say(signin);
  assert.deepEqual([left, stand(), sockets.at(-1)!.closed], [[], { is: 'over', why: 'try-later' }, true]);
  // The person can.
  connection.again();
  await challenge();
  await say(signin);
  assert.deepEqual([left.length, stand().is], [1, 'leaving']);

  // Once it was in, a session that is over is followed by another.
  const later = pretend({ isBack: true, leave: (url) => void left.push(url) });
  await later.enter();
  await later.say({ is: 'end', why: 'expired' });
  await later.challenge();
  await later.say(signin);
  assert.deepEqual([left.length, later.stand().is], [2, 'leaving']);
});

test('nothing is asked before it is in, and a code from the account site is used once', async () => {
  const its = { code: 'good', state: token('state') };
  const { connection, sockets, sent, say, challenge } = pretend({ its });
  connection.start(key);
  const call = connection.call('catalogue.installed', {});
  await challenge();
  await say({ is: 'wait', fingerprint: 'ABCD-EFGH' });
  void connection.call('catalogue.browse', {});
  assert.deepEqual(
    sent().map(({ is }) => is),
    ['hello']
  );
  assert.deepEqual(sent()[0].with, its);
  sockets[0].onclose!({} as CloseEvent);
  connection.wake();
  await challenge();
  assert.equal(sent()[0].with, undefined);
  await say({ is: 'ready', session: token('session'), endsAt: new Date().toISOString() });
  const [, { id, name }] = sent();
  assert.equal(name, 'catalogue.installed');
  await say({ is: 'result', id: id as number, value: [] });
  assert.deepEqual(await call, []);
});

test('a connection that is over says and hears nothing more', async () => {
  const { connection, sockets, sent, say, challenge, enter, stand } = pretend();
  connection.start(key);
  // It breaks while its hello is being signed.
  sockets[0].onmessage!({
    data: JSON.stringify({ is: 'challenge', nonce: token('nonce'), api: 1, build: BUILD }),
  } as MessageEvent);
  sockets[0].onclose!({} as CloseEvent);
  connection.wake();
  await new Promise((done) => setTimeout(done, 100));
  assert.deepEqual([sockets[0].sent, sockets[1].sent], [[], []]);
  const [first] = sockets;
  await challenge();
  await enter();
  await say({ is: 'end', why: 'idle' });
  const late = sockets.at(-1)!;
  for (const old of [first, late])
    old.onmessage!({
      data: JSON.stringify({ is: 'ready', session: token('late'), endsAt: new Date().toISOString() }),
    } as MessageEvent);
  assert.deepEqual(stand(), { is: 'over', why: 'idle' });
  assert.ok(sent().every(({ is }) => is === 'hello'));
});

test('what became of something is asked when it is done, and only of that', async () => {
  const { connection, sockets, sent, say, challenge, enter } = pretend();
  await enter();
  const [one, two] = ['journal', 'notes'].map((id) => connection.call('catalogue.stop', { id }));
  const ops = sent().flatMap(({ op }) => (op ? [op as string] : []));
  const olds = sent().slice(1);
  await say({ is: 'event', name: 'op.done', data: { op: ops[0] } } as FromServer);
  assert.equal(sent().length, 3, 'its answer is on the way');
  sockets[0].onclose!({} as CloseEvent);
  assert.deepEqual(connection.stand.peek(), { is: 'lost', was: true, tries: 0 });
  connection.wake();
  await challenge();
  await say({ is: 'ready', session: token('session'), endsAt: new Date().toISOString() });
  const asks = sent().slice(1);
  assert.deepEqual(
    asks.map(({ name, args }) => [name, args]),
    ops.map((op) => ['ops.result', { op }])
  );
  // An answer to what went over the connection before is not one to these.
  await say({ is: 'result', id: olds[0].id as number, value: null });
  for (const { id } of asks) await say({ is: 'result', id: id as number, value: { pending: true } });
  await say({ is: 'event', name: 'op.done', data: { op: ops[1] } } as FromServer);
  assert.deepEqual(
    sent()
      .slice(3)
      .map(({ args }) => args),
    [{ op: ops[1] }]
  );
  await say({ is: 'result', id: sent()[3].id as number, value: { value: null } });
  assert.equal(await two, null);
  await say({ is: 'event', name: 'op.done', data: { op: ops[0] } } as FromServer);
  await Promise.all([
    say({ is: 'result', id: sent()[4].id as number, error: { code: 'failed' } }),
    assert.rejects(one, { message: 'failed' }),
  ]);
});

test('once it was in, it tries again from the beginning, with its session and not as somebody else', async () => {
  const { connection, sockets, sent, say, challenge, stand } = pretend();
  connection.start(key);
  connection.again(true);
  for (let n = 0; n < 3; n++) {
    sockets.at(-1)!.onclose!({} as CloseEvent);
    connection.wake();
  }
  await challenge();
  assert.equal(sent()[0].fresh, true);
  await say({ is: 'ready', session: token('session'), endsAt: new Date().toISOString() });
  sockets.at(-1)!.onclose!({} as CloseEvent);
  assert.deepEqual(stand(), { is: 'lost', was: true, tries: 0 });
  connection.wake();
  await challenge();
  assert.deepEqual(sent()[0].with, { session: token('session') });
  assert.ok(!('fresh' in sent()[0]));
});

test('a key that is over is dropped, and nothing begins by itself', async () => {
  let dropped = 0;
  const { connection, sockets, say, enter, stand } = pretend({ dropKey: () => void dropped++ });
  await enter();
  await say({ is: 'end', why: 'elsewhere' });
  assert.equal(dropped, 0);
  connection.again();
  await say({ is: 'end', why: 'new-key' });
  assert.deepEqual([dropped, sockets.length, stand()], [1, 2, { is: 'over', why: 'new-key' }]);
});

test('a page of another build is loaded again, unless something is being done', async () => {
  const idle = pretend();
  await idle.enter();
  void idle.connection.call('catalogue.browse', {}).catch(() => undefined);
  idle.sockets[0].onclose!({} as CloseEvent);
  idle.connection.wake();
  await idle.challenge('build-2');
  assert.deepEqual([idle.renewed, idle.stand()], [['build-2'], { is: 'over', why: 'stale' }]);
  assert.deepEqual(idle.sent(), [], 'nothing that this page knows is what that one expects');
  assert.ok(idle.sockets[1].closed);

  // The same files, and another way to talk.
  const other = pretend();
  other.connection.start(key);
  await other.say({ is: 'challenge', nonce: token('nonce'), api: 2, build: BUILD });
  assert.deepEqual([other.stand(), other.sent()], [{ is: 'over', why: 'stale' }, []]);

  const busy = pretend();
  await busy.enter();
  const call = busy.connection.call('catalogue.stop', { id: 'journal' });
  busy.sockets[0].onclose!({} as CloseEvent);
  busy.connection.wake();
  await Promise.all([busy.challenge('build-2'), assert.rejects(call)]);
  assert.deepEqual([busy.renewed, busy.stand()], [[], { is: 'over', why: 'stale' }]);
});

test('it tries again, less and less often, and at once when there is reason to', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { connection, sockets, stand } = pretend();
  connection.start(key);
  let wait = FIRST;
  for (let n = 1; n < 9; n++) {
    sockets.at(-1)!.onclose!({} as CloseEvent);
    assert.deepEqual(stand(), { is: 'lost', was: false, tries: n - 1 });
    t.mock.timers.tick(wait - 1);
    assert.equal(sockets.length, n);
    t.mock.timers.tick(1);
    assert.equal(sockets.length, n + 1);
    wait = Math.min(2 * wait, LAST);
  }
  assert.equal(wait, 15_000);
  // There is one already.
  connection.wake();
  assert.equal(sockets.length, 9);
  sockets.at(-1)!.onclose!({} as CloseEvent);
  connection.wake();
  assert.equal(sockets.length, 10);
  t.mock.timers.tick(LAST);
  assert.equal(sockets.length, 10, 'the time that it did not wait for is over');
});

test('it says when the end is near, and whether something can be done about it', async () => {
  const ending = { is: 'event', name: 'session.ending', data: { minutes: 5 } } as const;
  const { connection, say, enter, stand } = pretend();
  await enter();
  await say(ending);
  assert.equal((stand() as { ending: unknown }).ending, 'unused');
  void connection.call('catalogue.installed', {});
  assert.equal((stand() as { ending: unknown }).ending, null);
  const last = pretend();
  await last.enter(new Date(Date.now() + 5 * 60_000));
  await last.say(ending);
  void last.connection.call('catalogue.installed', {});
  assert.equal((last.stand() as { ending: unknown }).ending, 'last');
});

test('a person who did not sign in is not sent there again, nor one whose browser keeps no key', async () => {
  const refused = pretend({ refused: true });
  refused.connection.start(key);
  assert.deepEqual([refused.stand(), refused.sockets.length], [{ is: 'over', why: 'not-signed-in' }, 0]);
  refused.connection.again();
  assert.equal(refused.sockets.length, 1);
  const none = pretend();
  none.connection.start(null);
  assert.deepEqual([none.stand(), none.sockets.length], [{ is: 'over', why: 'no-key' }, 0]);
});

test('only what this tab began is gone on with after the sign-in', () => {
  const [state, ticket] = [token('state'), 'A'.repeat(22)];
  const kept = JSON.stringify({ state, ticket });
  const back = (query: string, left: string | null = kept) =>
    arrive(`http://localhost:43105/signin/return?${query}`, left);
  const address = `/?open=${ticket}`;
  assert.deepEqual(back(`code=good&state=${state}`), {
    ticket,
    its: { code: 'good', state },
    refused: false,
    isBack: true,
    address,
  });
  assert.deepEqual(back(`error=access_denied&state=${state}`), { ticket, refused: true, isBack: true, address });
  // A page of somebody else can send the browser here, with a code and a state that are good.
  for (const query of [`code=good&state=${token('other')}`, 'code=good', `error=x&state=${token('other')}`, ''])
    assert.deepEqual(back(query), { ticket, refused: false, isBack: true, address }, query);
  for (const query of [`code=good&state=${state}`, 'code=good&state=undefined', 'code=good&state='])
    assert.deepEqual(back(query, null), { refused: false, isBack: true, address: '/' }, query);
  // What Appliance would not even read is not sent.
  assert.deepEqual(back(`code=${'a'.repeat(2049)}&state=${state}`), { ticket, refused: false, isBack: true, address });

  const opened = (query: string) => arrive(`http://localhost:43105/${query}`, kept);
  assert.deepEqual(opened(`?open=${ticket}&code=good&state=${state}`), {
    ticket,
    refused: false,
    isBack: false,
    address,
  });
  for (const bad of ['{', '', 'null', '5', '{"state":5}'])
    assert.deepEqual(arrive('http://localhost:43105/signin/return?code=good&state=5', bad), {
      refused: false,
      isBack: true,
      address: '/',
    });
  for (const query of ['', '?open=', '?open=short', `?open=${ticket}A`, `#open=${ticket}`])
    assert.deepEqual(opened(query), { refused: false, isBack: false, address: '/' }, query);
});

/** A host whose calls are answered with this. */
function hostOf(answer: (name: string, args: unknown) => FromServer | null) {
  const its = pretend();
  const asked: [string, unknown][] = [];
  const { call } = its.connection;
  its.connection.call = ((name: string, args: unknown) => {
    asked.push([name, args]);
    const done = (call as (name: string, args: unknown) => Promise<unknown>).call(its.connection, name, args);
    const said = answer(name, args);
    if (said) void its.say({ ...said, id: its.sent().at(-1)!.id } as FromServer);
    return done;
  }) as typeof call;
  return { ...its, asked, host: new RemoteHost(its.connection) };
}

test('nothing of the Workspace, of plugins or of what only the computer does is ever asked for', async () => {
  const { host, asked, sent, enter } = hostOf(() => null);
  await enter();
  const before = sent().length;
  const mine = new Set([
    'constructor',
    'prefs',
    'show',
    'alone',
    'close',
    'reopen',
    'only',
    'packaged',
    'remote',
    'store',
    'plugins',
  ]);
  const parts: [string, object, Set<string>][] = [
    ['host', host, mine],
    ['plugins', host.plugins, new Set(['code', 'plain'])],
    ['store', host.store, new Set(['connection'])],
  ];
  let tried = 0;
  for (const [of, part, not] of parts)
    for (const [name, does] of Object.entries(part)) {
      if (not.has(name)) continue;
      assert.equal(typeof does, 'function', name);
      await assert.rejects(async () => does('a', 'b', 'c'), Unavailable, `${of}.${name}`);
      tried++;
    }
  assert.ok(tried > 35, `only ${tried}`);
  assert.deepEqual(await host.prefs(), { ...PREFS, welcomed: true });
  assert.deepEqual([host.show(), host.alone(), host.close(), host.reopen()], [false, undefined, undefined, false]);
  assert.deepEqual([asked, sent().length], [[], before]);
});

test('an app is installed by what the page showed, and only if that can be said', async () => {
  const { host, asked, enter } = hostOf(() => ({ is: 'result', id: 0, value: null }));
  await enter();
  const listing = (version: string) => ({ ...journal, version });
  const versions = ['1.2.0', '2.0 beta', '1~2'];
  const { connection } = { connection: host.remote };
  const { call } = connection;
  connection.call = (async (name: string, args: unknown) =>
    name === 'catalogue.browse'
      ? {
          listings: versions.map(listing).map(({ source: _source, ...rest }) => rest),
          stale: false,
          checked: '2026-12-29T00:00:00.000Z',
        }
      : (call as (...its: unknown[]) => unknown)(name, args)) as never;
  const { listings, checked } = await host.store.browse();
  assert.deepEqual(checked, new Date('2026-12-29'));
  assert.equal(new Set(listings.map(({ source }) => source)).size, 3);
  assert.ok(listings.every(({ source }) => !source.includes('http')));
  const { digest } = journal;
  assert.equal(await host.store.install(listings[0].source, { digest, needs: ['net'], unknown: true }), null);
  assert.deepEqual(asked, [['catalogue.install', { id: 'journal', version: '1.2.0', digest }]]);
  for (const { source } of listings.slice(1))
    await assert.rejects(host.store.install(source, { digest }), { message: words.remote.oddVersion });
  await assert.rejects(host.store.install('/Users/you/a.zip', {}), AtComputer);
  assert.equal(asked.length, 1);
});

test('each thing that can go wrong has words, and is what the window knows it as', async () => {
  let error: object = {};
  const { host, enter } = hostOf(() => ({ is: 'result', id: 0, error }) as FromServer);
  await enter();
  const kinds = { changed: Changed, unavailable: Unavailable, unreachable: Unreachable };
  for (const [code, message] of Object.entries(words.remote.codes)) {
    error = { code };
    await assert.rejects(host.store.stop('journal'), (its: Error) => {
      assert.equal(its.message, message);
      assert.equal(its.constructor, kinds[code as keyof typeof kinds] ?? Error, code);
      return true;
    });
  }
  for (const [about, message] of Object.entries(words.remote.asks)) {
    error = { code: 'needs-computer', about };
    await assert.rejects(host.store.open('journal'), (its) => its instanceof AtComputer && its.message === message);
  }
});

test('an app opens in a tab of its own, at once only right after a press', async (t) => {
  const { host, enter } = hostOf(() => ({ is: 'result', id: 0, value: { url: 'http://127.0.0.1:8081/' } }));
  await enter();
  const opens = t.mock.method(host.remote.around, 'openTab');
  assert.equal(await host.store.open('journal'), 'http://127.0.0.1:8081/');
  assert.equal(opens.mock.callCount(), 0);
  Object.defineProperty(navigator, 'userActivation', { value: { isActive: true }, configurable: true });
  t.after(() => delete (navigator as { userActivation?: unknown }).userActivation);
  await host.store.open('journal');
  assert.deepEqual(opens.mock.calls[0].arguments, ['http://127.0.0.1:8081/']);
});
