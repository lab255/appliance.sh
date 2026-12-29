import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { check, fits, fromBrowser, fromServer, type Call, type FromServer, type Hello } from '../src/serve/api.ts';
import { Unsure } from '../src/host.ts';
import { Account, EVERY, SILENCES, type Who } from '../src/serve/account.ts';
import { Calls } from '../src/serve/calls.ts';
import { browserOf, fingerprintOf, provenKey, toSign } from '../src/serve/key.ts';
import { lineOf, type Entry } from '../src/serve/log.ts';
import { Sessions, type SessionsOptions, type SignIn } from '../src/serve/sessions.ts';
import type { Line } from '../src/serve/socket.ts';
import { thisComputer } from '../src/serve/ways.ts';
import type { Question } from '../src/serve/yes.ts';
import { freePort, get, goes, journal, Key, nobody, op, Page, Recorder, serve, signedIn, token } from './serving.ts';

const way = thisComputer();
/** What is the same with a ticket and without is tried without. */
const open = { ...way, needsTicket: false };
const MINUTE = 60_000;
const settle = () => new Promise((done) => setImmediate(done));

/** One connection, without the wires. */
class Tab {
  said: FromServer[] = [];
  open = true;
  readonly line: Line;
  private readonly visit;
  constructor(sessions: Sessions, key: Key, its?: Hello['with'], change = (hello: Hello) => hello) {
    const nonce = token(String(Math.random()));
    const say = (message: FromServer) => {
      if (!this.open) return;
      assert.ok(fits(fromServer[message.is], message), JSON.stringify(message));
      this.said.push(message);
    };
    this.line = {
      send: say,
      end: (why) => {
        say({ is: 'end', why });
        this.leave();
      },
      drop: () => this.leave(),
    };
    this.visit = sessions.welcome(change(key.hello(nonce, its)), nonce, this.line, 'Chrome');
  }
  leave() {
    if (!this.open) return;
    this.open = false;
    queueMicrotask(() => this.visit.gone());
  }
  private last = 0;
  call(name: string, args: Call['args'] = {}, op?: string) {
    const id = ++this.last;
    if (this.open) this.visit.call(id, check({ is: 'call', id, name, args, ...(op && { op }) }));
  }
  /** What was said since the last time, and whether it is still open. */
  async hears(): Promise<unknown[]> {
    await settle();
    const said = this.said.splice(0).map((message) => {
      if (message.is === 'ready') return 'ready';
      if (message.is === 'end') return `end ${message.why}`;
      if (message.is === 'wait') return `wait ${message.fingerprint}`;
      if (message.is === 'result') return 'error' in message ? message.error.code : 'answer';
      return message.is === 'event' ? message.name : message.is;
    });
    return this.open ? said : [...said, 'closed'];
  }
  async session(): Promise<string> {
    await settle();
    const ready = this.said.find((message) => message.is === 'ready');
    assert.ok(ready, `there is no session, but ${JSON.stringify(this.said)}`);
    this.said = [];
    return ready.session;
  }
}

function start(t: TestContext, way = open) {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: Date.UTC(2026, 0, 1) });
  const store = new Recorder();
  const log: string[] = [];
  const asked: (Question & { say: (yes: boolean | 'early') => void; over: AbortSignal })[] = [];
  const state = token('state');
  /** Only this code is good, and only for a key that began. */
  const begun = new Set<string>();
  const account: SignIn = {
    begin: async (key) => (begun.add(key), { url: 'https://account.example/sign-in', state }),
    finish: async (key, { code, state: its }) => {
      if (!begun.delete(key) || its !== state) return 'not good';
      await watched.read();
      return code === 'other' ? 'another account' : code === 'good' ? 'good' : 'not good';
    },
    forget: () => {
      const keys = [...begun];
      begun.clear();
      return keys;
    },
  };
  const broken: unknown[][] = [];
  /** Who the command says that this computer is signed in as, or why it doesn’t. */
  const computer = { is: { subject: 'person-1', signIn: 'first' } as Who | null | Error, looks: 0 };
  const watched = new Account(async () => {
    computer.looks++;
    if (computer.is instanceof Error) throw computer.is;
    return computer.is;
  });
  /** How often the list of those that are let in was said to be another. */
  const changes = { all: 0 };
  /** What can be put in their place later. */
  const options: Pick<SessionsOptions, 'ask' | 'tell' | 'log' | 'broke'> = {
    ask: (question, over) => new Promise((say) => asked.push({ ...question, say, over })),
    tell: async () => undefined,
    log: (entry) => log.push(lineOf(entry, new Date())),
    broke: (error, ...its) => broken.push([(error as Error).message, ...its]),
  };
  const sessions = new Sessions({
    ...{ way, store, signIn: account, account: watched, changed: () => void changes.all++ },
    ask: (...its) => options.ask(...its),
    tell: (...its) => options.tell(...its),
    log: (entry) => options.log(entry),
    broke: (...its) => options.broke(...its),
  });
  const signIn = (key: Key, code = 'good') => {
    new Tab(sessions, key).leave();
    return new Tab(sessions, key, { code, state });
  };
  /** Its page goes away while the question is there. */
  const leaves = async (key: Key) => {
    const tab = signIn(key);
    await settle();
    tab.leave();
    await settle();
  };
  const enter = async (key = new Key()) => {
    const tab = signIn(key);
    await settle();
    asked.at(-1)!.say(true);
    return { key, tab, session: await tab.session() };
  };
  const pass = async (time: number) => {
    t.mock.timers.tick(time);
    await settle();
  };
  const more = { computer, changes };
  return { sessions, store, log, asked, broken, options, account, state, signIn, leaves, enter, pass, ...more };
}

test('a key is called the same as elsewhere, and in short', () => {
  // The bytes 0 to 31. The first 40 bits are 00000 00000 00000 10000 00100 00000 11000 00100.
  assert.equal(fingerprintOf(Buffer.from(Array.from({ length: 32 }, (_, n) => n)).toString('base64url')), '000G-40R4');
  assert.equal(fingerprintOf(Buffer.alloc(32, 255).toString('base64url')), 'ZZZZ-ZZZZ');
  const key = new Key();
  const nonce = token('nonce');
  assert.equal(provenKey(key.hello(nonce), way.origin, nonce), key.name);
});

test('what is signed is these six lines', () => {
  const lines = (its?: Hello['with']) => toSign(way.origin, 'the-nonce', { build: 'b1', with: its }).split('\n');
  const first = ['appliance-desktop-web hello v1', 'http://localhost:43105', 'the-nonce', 'b1'];
  assert.deepEqual(lines(), [...first, 'none', '47DEQpj8HBSa-_TImW-5JCeuQeRkm5NMpJWZG3hSuFU']);
  assert.deepEqual(lines({ code: 'a', state: 'b' }), [...first, 'code', token('a\nb')]);
  assert.deepEqual(lines({ session: 'c' }), [...first, 'session', token('c')]);
});

test('a page that has not shown that it has the key is closed', async (t) => {
  const { sessions, log, asked, state, enter } = start(t);
  const { key, session } = await enter();
  const other = new Key();
  const nonce = token('nonce');
  const its = { code: 'good', state };
  const wrong: [string, (hello: Hello) => Hello][] = [
    ['another key', (hello) => ({ ...hello, key: other.jwk })],
    ['on another connection', () => key.hello(nonce)],
    ['to another address', () => key.hello(nonce, undefined, 'http://127.0.0.1:43105')],
    ['of another build', (hello) => ({ ...hello, build: 'build-2' })],
    ['another code', (hello) => ({ ...hello, with: { ...its, code: 'other' } })],
    ['without what it signed', ({ with: _, ...hello }) => hello],
    ['with a session it did not sign', (hello) => ({ ...hello, with: { session } })],
    ['no proof', (hello) => ({ ...hello, proof: 'A'.repeat(86) })],
    ['no point on the curve', (hello) => ({ ...hello, key: { ...hello.key, y: hello.key.x } })],
    ['zero', (hello) => ({ ...hello, key: { ...hello.key, x: 'A'.repeat(43), y: 'A'.repeat(43) } })],
  ];
  for (const [what, change] of wrong) {
    const tab = new Tab(sessions, key, its, change);
    tab.call('catalogue.browse');
    assert.deepEqual(await tab.hears(), ['closed'], what);
  }
  assert.equal(asked.length, 1);
  assert.equal(log.filter((line) => line.endsWith('bad proof')).length, wrong.length);
});

test('what a browser keeps lets nobody in by itself', async (t) => {
  const { sessions, asked, enter } = start(t);
  const { key, tab } = await enter();
  // It has a yes, and a session that its page has open. A page that only has the key knows no session.
  const planted = new Tab(sessions, key);
  planted.call('catalogue.browse');
  assert.deepEqual(await planted.hears(), ['not-allowed', 'signin']);
  assert.deepEqual(await tab.hears(), [], 'and the page goes on');
  assert.equal(sessions.guests().length, 1);
  assert.equal(asked.length, 1);
});

test('a key has one name only', () => {
  const nonce = token('nonce');
  const letters = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
  const key = new Key();
  const hello = key.hello(nonce);
  // The last two bits of the last letter are of no byte.
  const other = (text: string) => text.slice(0, -1) + letters[letters.indexOf(text.at(-1)!) ^ 1];
  assert.deepEqual(Buffer.from(other(hello.key.x), 'base64url'), Buffer.from(hello.key.x, 'base64url'));
  const twin = { ...hello, key: { ...hello.key, x: other(hello.key.x) } };
  assert.equal(provenKey(twin, way.origin, nonce), null);
});

test('a private key is not even read', () => {
  const nonce = token('nonce');
  const hello = new Key().hello(nonce);
  assert.ok(fits(fromBrowser.hello, hello));
  assert.ok(!fits(fromBrowser.hello, { ...hello, key: { ...hello.key, d: token('secret') } }));
});

test('nobody is asked about a page that has not signed in', async (t) => {
  const { sessions, asked, state, signIn } = start(t);
  const key = new Key();
  const first = new Tab(sessions, key);
  await settle();
  assert.deepEqual(first.said, [{ is: 'signin', url: 'https://account.example/sign-in', state }]);
  // Its code is another's, or it did not begin with this key.
  assert.deepEqual(await signIn(key, 'bad').hears(), ['end try-later', 'closed']);
  // The person has to be told: the next time would end in the same way.
  assert.deepEqual(await signIn(key, 'other').hears(), ['end other-account', 'closed']);
  const forged = new Tab(sessions, new Key(), { code: 'good', state });
  assert.deepEqual(await forged.hears(), ['end try-later', 'closed']);
  assert.deepEqual(asked, []);
  assert.deepEqual(sessions.guests(), []);
});

test('a sign-in that cannot be done now is not one', async (t) => {
  const { sessions, asked, log, broken, account, state, signIn } = start(t);
  const { begin } = account;
  for (const none of [async () => null, () => Promise.reject(new Error('no network'))]) {
    account.begin = none;
    assert.deepEqual(await new Tab(sessions, new Key()).hears(), ['end try-later', 'closed']);
  }
  assert.deepEqual(broken.splice(0), [['no network']]);
  assert.match(log.pop()!, / sign-in failed$/);
  account.begin = begin;
  let answer!: (is: 'good') => void;
  account.finish = () => new Promise((done) => (answer = done));
  const tab = new Tab(sessions, new Key(), { code: 'good', state });
  tab.leave();
  await settle();
  answer('good');
  await settle();
  account.finish = () => Promise.reject(new Error('no network'));
  assert.deepEqual(await signIn(new Key()).hears(), ['end try-later', 'closed']);
  assert.deepEqual(broken, [['no network']]);
  assert.ok(log.some((line) => line.endsWith(' sign-in failed')));
  assert.deepEqual(asked, []);
  assert.ok(!log.some((line) => line.includes('asked for a yes')));
});

test('of a sign-in that began a page is only told where to go', async (t) => {
  const { sessions, account } = start(t);
  account.begin = async () => ({ url: 'https://account.example/', state: token('state'), verifier: 'secret' }) as never;
  const tab = new Tab(sessions, new Key());
  await settle();
  assert.deepEqual(tab.said, [{ is: 'signin', url: 'https://account.example/', state: token('state') }]);
});

test('the person says yes to one browser, by its own code', async (t) => {
  const { sessions, asked, signIn, enter } = start(t);
  const [one, two] = [new Key(), new Key()];
  const [tab, other] = [signIn(one), signIn(two)];
  assert.deepEqual(await tab.hears(), [`wait ${one.code}`]);
  assert.deepEqual(await other.hears(), [`wait ${two.code}`]);
  assert.deepEqual(
    asked.map(({ browser, code }) => ({ browser, code })),
    [{ browser: 'Chrome', code: one.code }]
  );
  asked[0].say(true);
  assert.deepEqual(await tab.hears(), ['ready']);
  assert.deepEqual(await other.hears(), [], 'it still waits');
  assert.equal(asked[1].code, two.code);
  asked[1].say(false);
  assert.deepEqual(await other.hears(), ['end refused', 'closed']);
  assert.deepEqual(
    sessions.guests().map(({ code }) => code),
    [one.code]
  );

  // It is known for as long as this runs, and the other is not.
  await signIn(one).session();
  assert.equal(asked.length, 2);
  await enter(two);
  assert.equal(asked.length, 3);
});

test('only a yes is a yes', async (t) => {
  const { asked, signIn, pass } = start(t);
  for (const answer of [undefined, null, 1, 'yes', {}]) {
    const tab = signIn(new Key());
    await settle();
    (asked.at(-1)!.say as (is: unknown) => void)(answer);
    assert.deepEqual((await tab.hears()).slice(1), ['end refused', 'closed'], String(answer));
    await pass(5 * MINUTE + 1);
  }
});

test('a question that could not be put is no answer of the person', async (t) => {
  const { asked, log, broken, options, signIn, pass } = start(t);
  const { ask } = options;
  options.ask = () => {
    throw new Error('no window');
  };
  // As many as would be too many, if they were.
  for (let n = 0; n < 3; n++) {
    assert.deepEqual((await signIn(new Key()).hears()).slice(1), ['end try-later', 'closed']);
    assert.deepEqual(broken.splice(0), [['no window']]);
    assert.match(log.at(-1)!, / could not ask$/);
  }
  // This one gives up when it is told that nobody waits any more.
  options.ask = (_question, over) =>
    new Promise((_done, fail) => over.addEventListener('abort', () => fail(new Error('too late'))));
  const tab = signIn(new Key());
  await settle();
  await pass(MINUTE);
  assert.deepEqual((await tab.hears()).slice(1), ['end no-answer', 'closed']);
  assert.deepEqual(broken, []);
  options.ask = ask;
  signIn(new Key());
  await settle();
  assert.equal(asked.length, 1);
});

test('what goes wrong for one page ends its connection, and no other', async (t) => {
  const { sessions, store, asked, broken, enter } = start(t);
  const { tab, key } = await enter();
  assert.equal(asked.length, 1);

  // Of a call that failed, the page is not told why.
  store.first = () => Promise.reject(new Error('no disk'));
  tab.call('catalogue.browse');
  assert.deepEqual(await tab.hears(), ['failed']);
  assert.deepEqual(broken.splice(0), [
    ['no disk', { browser: 'Chrome', code: key.code, name: 'catalogue.browse', told: 'failed' }],
  ]);

  let dropped = 0;
  const line: Line = {
    send() {
      throw new Error('no wire');
    },
    end() {},
    drop: () => dropped++,
  };
  const nonce = token('nonce');
  sessions.welcome(new Key().hello(nonce), nonce, line, 'Chrome');
  await settle();
  assert.deepEqual([dropped, ...broken.splice(0)], [1, ['no wire']]);
  tab.call('catalogue.installed');
  assert.deepEqual(await tab.hears(), ['failed']);
  broken.length = 0;
  t.mock.method(tab.line, 'send', line.send);
  tab.call('catalogue.installed');
  assert.deepEqual(await tab.hears(), ['closed']);
  assert.deepEqual(broken.pop(), ['no wire']);
});

test('what has to end ends, also if it cannot be written down', async (t) => {
  const { sessions, broken, options, enter, pass } = start(t);
  const all = [await enter(), await enter(), await enter()];
  options.log = () => {
    throw new Error('no room');
  };
  assert.deepEqual(await new Tab(sessions, new Key()).hears(), ['signin']);
  assert.deepEqual(broken.splice(0), [['no room']]);
  sessions.planted('Chrome');
  assert.deepEqual(sessions.guests(), []);
  for (const { tab, key } of all) {
    assert.deepEqual(await tab.hears(), ['end new-key', 'closed']);
    assert.deepEqual(await new Tab(sessions, key).hears(), ['end new-key', 'closed']);
  }
  const { tab } = await enter();
  await pass(30 * MINUTE);
  assert.ok((await tab.hears()).includes('end idle'));
  assert.deepEqual(sessions.guests(), []);
  assert.ok(broken.length > 6 && broken.every(([what]) => what === 'no room'));
});

test('one that cannot be ended does not keep the others', async (t) => {
  const { sessions, broken, enter } = start(t);
  const all = [await enter(), await enter(), await enter()];
  t.mock.method(all[0].tab.line, 'end', () => {
    throw new Error('no wire');
  });
  sessions.endAll('off');
  for (const { tab } of all.slice(1)) assert.deepEqual(await tab.hears(), ['end off', 'closed']);
  assert.deepEqual(sessions.guests(), []);
  assert.deepEqual(broken, [['no wire']]);
});

test('nor does an app that cannot be told of an error', async (t) => {
  const { store, options, enter } = start(t);
  options.broke = options.log = () => {
    throw new Error('no window');
  };
  const { tab } = await enter();
  store.first = () => Promise.reject(new Error('no disk'));
  tab.call('catalogue.browse');
  assert.deepEqual(await tab.hears(), ['failed']);
});

test('nothing that a waiting page sends lets it in', async (t) => {
  const { sessions, store, asked, signIn } = start(t);
  const names = ['catalogue.browse', 'session.approve', 'yes', 'ops.result', 'session.end'];
  for (const [first, second] of names.map((name, n) => [name, names[(n + 1) % names.length]])) {
    const key = new Key();
    const tab = signIn(key);
    await tab.hears();
    tab.call(first);
    tab.call(second, { yes: true, code: key.code });
    assert.deepEqual(await tab.hears(), ['not-allowed', 'not-allowed']);
    asked.at(-1)!.say(true);
    assert.deepEqual(await tab.hears(), ['ready']);
    sessions.endAll('ended');
  }
  const tab = signIn(new Key());
  await tab.hears();
  for (let n = 0; n < 3; n++) tab.call('catalogue.browse');
  assert.deepEqual(await tab.hears(), ['not-allowed', 'not-allowed', 'closed'], 'the third closes it');
  assert.ok(asked.at(-1)!.over.aborted);
  assert.deepEqual(store.asked, []);
});

test('no answer in a minute is a no', async (t) => {
  const { sessions, asked, signIn, pass } = start(t);
  const tab = signIn(new Key());
  await tab.hears();
  await pass(MINUTE - 1);
  assert.deepEqual(await tab.hears(), []);
  await pass(1);
  assert.deepEqual(await tab.hears(), ['end no-answer', 'closed']);
  assert.ok(asked[0].over.aborted, 'the question goes');
  asked[0].say(true);
  await settle();
  assert.deepEqual(sessions.guests(), []);
  // A late yes is not kept for the next time.
  const { key } = { key: new Key() };
  await signIn(key).hears();
  assert.equal(asked.length, 2);
});

test('after three without a yes nobody is asked for a while', async (t) => {
  const { sessions, asked, signIn, enter, pass } = start(t);
  const friend = await enter();
  const no = async () => {
    const tab = signIn(new Key());
    await settle();
    asked.at(-1)!.say(false);
    return tab.hears();
  };
  // Long enough ago is not counted.
  await no();
  await pass(10 * MINUTE);
  await no();
  const waits = [signIn(new Key()), signIn(new Key()), signIn(new Key())];
  await settle();
  assert.equal(asked.length, 4);
  // A page that goes away and comes back would else ask again and again.
  waits[0].leave();
  await settle();
  assert.equal(asked.length, 5);
  await pass(MINUTE);
  assert.deepEqual((await waits[1].hears()).slice(1), ['end no-answer', 'closed']);
  assert.deepEqual((await waits[2].hears()).slice(1), ['end try-later', 'closed'], 'one that waited already');
  assert.equal(asked.length, 5);

  const late = signIn(new Key());
  assert.deepEqual(await late.hears(), ['end try-later', 'closed']);
  await signIn(friend.key).session();
  await pass(15 * MINUTE - 1);
  assert.deepEqual(await signIn(new Key()).hears(), ['end try-later', 'closed']);
  assert.equal(asked.length, 5);
  await pass(1);
  await enter();
  assert.equal(sessions.guests().length, 2);
});

test('a page that is loaded again while its question is there counts once', async (t) => {
  const { asked, leaves, signIn, pass } = start(t);
  const key = new Key();
  for (let n = 0; n < 2; n++) await leaves(key);
  // Each other one counts, and so does the person's own no to this one.
  await leaves(new Key());
  const tab = signIn(key);
  await settle();
  asked.at(-1)!.say(false);
  assert.deepEqual((await tab.hears()).slice(1), ['end refused', 'closed']);
  assert.equal(asked.length, 4);
  assert.deepEqual(await signIn(new Key()).hears(), ['end try-later', 'closed']);
  assert.equal(asked.length, 4);
  // The last time counts, not the first.
  await pass(15 * MINUTE);
  await leaves(key);
  await pass(6 * MINUTE);
  await leaves(key);
  await pass(6 * MINUTE);
  for (let n = 0; n < 2; n++) await leaves(new Key());
  assert.deepEqual(await signIn(new Key()).hears(), ['end try-later', 'closed']);
});

test('the question about one browser cannot come and go for ever', async (t) => {
  const { asked, leaves, signIn, enter, pass } = start(t);
  const key = new Key();
  for (let n = 0; n < 3; n++) {
    await leaves(key);
    await pass(MINUTE);
  }
  assert.equal(asked.length, 3);
  assert.ok(asked.every(({ over }) => over.aborted));
  assert.deepEqual(await signIn(key).hears(), ['end try-later', 'closed']);
  // The others are asked about.
  await enter();
  assert.equal(asked.length, 4);
  await pass(7 * MINUTE - 1);
  assert.deepEqual(await signIn(key).hears(), ['end try-later', 'closed']);
  await pass(1);
  await enter(key);
  assert.equal(asked.length, 5);
});

test('a browser that goes away before it is its turn is not asked about', async (t) => {
  const { asked, signIn } = start(t);
  const [one, two, three] = [signIn(new Key()), signIn(new Key()), signIn(new Key())];
  await settle();
  two.leave();
  await settle();
  asked[0].say(true);
  await one.session();
  await settle();
  assert.equal(asked.length, 2);
  asked[1].say(true);
  await three.session();
});

test('a browser with two pages is asked about once', async (t) => {
  const { asked, signIn } = start(t);
  const key = new Key();
  const one = signIn(key);
  await settle();
  const two = signIn(key);
  await settle();
  asked[0].say(true);
  await settle();
  assert.equal(asked.length, 1);
  // The last of them has the session. The other does not take it back by itself.
  assert.deepEqual((await one.hears()).slice(1), ['ready', 'end elsewhere', 'closed']);
  assert.deepEqual((await two.hears()).slice(1), ['ready']);
});

test('a session is good with its own key only, and every other gets the same answer', async (t) => {
  const { sessions, enter } = start(t);
  const { key, tab, session } = await enter();
  const other = await enter();
  const tries: [string, Key, string][] = [
    ['another key', new Key(), session],
    ['a browser that is let in', other.key, session],
    ['no such session', key, token('guess')],
    ['its hash', key, token(session)],
  ];
  for (const [what, its, text] of tries)
    assert.deepEqual(await new Tab(sessions, its, { session: text }).hears(), ['end expired', 'closed'], what);
  assert.deepEqual(await tab.hears(), [], 'and the page itself goes on');

  // A connection that was lost: the new one takes its place.
  const again = new Tab(sessions, key, { session });
  assert.equal(await again.session(), session);
  assert.deepEqual(await tab.hears(), ['closed']);
  again.call('catalogue.browse');
  assert.deepEqual(await again.hears(), ['answer']);
  assert.equal(sessions.guests().length, 2);
});

test('four browsers at most, and a fifth is not asked about', async (t) => {
  const { sessions, asked, signIn, enter } = start(t);
  const four = [await enter(), await enter(), await enter(), await enter()];
  assert.equal(asked.length, 4);
  assert.deepEqual(await signIn(new Key()).hears(), ['end try-later', 'closed']);
  assert.equal(asked.length, 4);
  // One that loads its page again and again takes no more room.
  let last = four[0].tab;
  for (let n = 0; n < 6; n++) {
    const next = signIn(four[0].key);
    await next.session();
    assert.deepEqual(await last.hears(), ['end elsewhere', 'closed']);
    last = next;
  }
  assert.equal(sessions.guests().length, 4);
  const old = new Tab(sessions, four[0].key, { session: four[0].session });
  assert.deepEqual(await old.hears(), ['end expired', 'closed']);

  last.call('session.end');
  await settle();
  const [two, one] = [signIn(new Key()), signIn(new Key())];
  await settle();
  asked.at(-1)!.say(true);
  await two.session();
  await settle();
  asked.at(-1)!.say(true);
  assert.deepEqual((await one.hears()).slice(1), ['end try-later', 'closed'], 'the place went while it waited');
  assert.equal(sessions.guests().length, 4);
});

test('a page that is not let in does not stay for longer than a sign-in takes', async (t) => {
  const { sessions, enter, pass } = start(t);
  const { tab } = await enter();
  const [page, gone] = [new Tab(sessions, new Key()), new Tab(sessions, new Key())];
  assert.deepEqual(await page.hears(), ['signin']);
  await pass(5 * MINUTE - 1);
  gone.leave();
  assert.deepEqual(await page.hears(), []);
  await pass(1);
  assert.deepEqual(await page.hears(), ['end idle', 'closed']);
  assert.deepEqual(await gone.hears(), ['signin', 'closed']);
  assert.deepEqual(await tab.hears(), [], 'one with a session does');
});

test('a session ends after half an hour without use', async (t) => {
  const { sessions, enter, pass } = start(t);
  const { key, tab, session } = await enter();
  await pass(24 * MINUTE);
  tab.call('catalogue.browse');
  assert.deepEqual(await tab.hears(), ['answer']);
  await pass(25 * MINUTE - 1);
  assert.deepEqual(await tab.hears(), []);
  await pass(1);
  assert.deepEqual(await tab.hears(), ['session.ending']);
  // To connect again is no use of it.
  const again = new Tab(sessions, key, { session });
  await again.session();
  await pass(5 * MINUTE - 1);
  assert.deepEqual(await again.hears(), []);
  await pass(1);
  assert.deepEqual(await again.hears(), ['end idle', 'closed']);
  assert.deepEqual(await new Tab(sessions, key, { session }).hears(), ['end expired', 'closed']);
});

test('the answer to a call that took long is a use, too', async (t) => {
  const { store, enter, pass } = start(t);
  const { tab } = await enter();
  let go!: () => void;
  store.first = (what) => (what === 'stop' ? new Promise<void>((done) => (go = done)) : Promise.resolve());
  await pass(24 * MINUTE);
  tab.call('catalogue.stop', { id: 'journal' }, op(1));
  await pass(20 * MINUTE);
  assert.deepEqual(await tab.hears(), [], 'so is the call');
  go();
  assert.deepEqual(await tab.hears(), ['installed.changed', 'op.done', 'answer']);
  await pass(24 * MINUTE);
  assert.deepEqual(await tab.hears(), []);
});

test('a session ends after twelve hours, whatever is done', async (t) => {
  const { enter, pass } = start(t);
  const { tab } = await enter();
  const heard: unknown[] = [];
  for (let time = 0; time < 12 * 60 - 20; time += 20) {
    await pass(20 * MINUTE);
    tab.call('catalogue.browse');
    heard.push(...(await tab.hears()));
  }
  assert.ok(heard.every((one) => one === 'answer'));
  await pass(15 * MINUTE);
  assert.deepEqual(await tab.hears(), ['session.ending']);
  tab.call('catalogue.browse');
  assert.deepEqual(await tab.hears(), ['answer']);
  await pass(5 * MINUTE - 1);
  assert.deepEqual(await tab.hears(), []);
  await pass(1);
  assert.deepEqual(await tab.hears(), ['end expired', 'closed']);
});

test('a computer that slept does not bring a session back', async (t) => {
  const { sessions, store, enter } = start(t);
  const [one, two] = [await enter(), await enter()];
  // The time goes on, and the timers do not.
  t.mock.timers.setTime(Date.UTC(2026, 0, 1));
  const now = Date.now();
  t.mock.method(Date, 'now', () => now + 31 * MINUTE);
  one.tab.call('catalogue.browse');
  assert.deepEqual(await one.tab.hears(), ['end idle', 'closed']);
  assert.deepEqual(await new Tab(sessions, two.key, { session: two.session }).hears(), ['end expired', 'closed']);
  assert.deepEqual(store.asked, []);
});

test('nobody is told of a session that ended while the computer slept, or that it will end', async (t) => {
  const { sessions, store, enter, pass } = start(t);
  const [one, two, three] = [await enter(), await enter(), await enter()];
  const now = Date.now;
  t.mock.method(Date, 'now', () => now() + 31 * MINUTE);
  one.tab.call('catalogue.stop', { id: 'journal' }, op(1));
  assert.deepEqual(await one.tab.hears(), ['end idle', 'closed']);
  assert.deepEqual(store.asked, []);
  await pass(25 * MINUTE);
  assert.deepEqual(await two.tab.hears(), ['end idle', 'closed'], 'not that it has five minutes');
  assert.deepEqual(await three.tab.hears(), ['end idle', 'closed']);
  assert.deepEqual(sessions.guests(), []);
});

test('a session that is over is not among those that are let in, and hears nothing', async (t) => {
  const { sessions, enter, pass } = start(t);
  const one = await enter();
  await pass(20 * MINUTE);
  const two = await enter();
  const now = Date.now;
  t.mock.method(Date, 'now', () => now() + 15 * MINUTE);
  two.tab.call('catalogue.stop', { id: 'journal' }, op(1));
  assert.deepEqual(await one.tab.hears(), ['end idle', 'closed'], 'not what changed');
  assert.deepEqual(
    sessions.guests().map(({ code }) => code),
    [two.key.code]
  );
  t.mock.method(Date, 'now', () => now() + 60 * MINUTE);
  assert.deepEqual(sessions.guests(), []);
});

test('nothing is kept of what a session did once it is over', async (t) => {
  const forget = t.mock.method(Calls.prototype, 'forget');
  const { sessions, enter } = start(t);
  const { key } = await enter();
  assert.equal(forget.mock.callCount(), 0);
  sessions.end(key.code);
  assert.equal(forget.mock.callCount(), 1);
});

test('a session that is at two places at once ends, and does not go from one to the other for ever', async (t) => {
  const { sessions, enter, pass } = start(t);
  const { key, session } = await enter();
  const again = () => new Tab(sessions, key, { session });
  for (let round = 0; round < 2; round++) {
    for (let n = 0; n < 5; n++) assert.deepEqual(await again().hears(), ['ready']);
    await pass(MINUTE);
  }
  // Nor is one that lost its connection first.
  for (let n = 0; n < 9; n++) {
    const tab = again();
    assert.deepEqual(await tab.hears(), ['ready']);
    tab.leave();
    await settle();
  }
  let last = again();
  await settle();
  // With the first of those nine, these are four.
  for (let n = 0; n < 3; n++) last = again();
  assert.deepEqual(await last.hears(), ['ready']);
  const one = again();
  assert.deepEqual(await one.hears(), ['ready']);
  assert.deepEqual(await again().hears(), ['end elsewhere', 'closed']);
  assert.deepEqual(await one.hears(), ['end elsewhere', 'closed']);
  assert.deepEqual(sessions.guests(), []);
});

test('a page that signs out is answered first, and keeps its yes', async (t) => {
  const { sessions, asked, signIn, enter } = start(t);
  const { key, tab, session } = await enter();
  tab.call('session.end');
  assert.deepEqual(await tab.hears(), ['answer', 'end signed-out', 'closed']);
  assert.deepEqual(sessions.guests(), []);
  assert.deepEqual(await new Tab(sessions, key, { session }).hears(), ['end expired', 'closed']);
  await signIn(key).session();
  assert.equal(asked.length, 1);
});

test('a browser that is sent away needs a new yes', async (t) => {
  const { sessions, asked, signIn, enter } = start(t);
  const [one, two] = [await enter(), await enter()];
  assert.deepEqual(sessions.guests()[0], { browser: 'Chrome', code: one.key.code, since: new Date(Date.now()) });
  sessions.end(one.key.code);
  assert.deepEqual(await one.tab.hears(), ['end ended', 'closed']);
  assert.deepEqual(await two.tab.hears(), []);
  const back = signIn(one.key);
  assert.deepEqual(await back.hears(), [`wait ${one.key.code}`]);
  assert.equal(asked.length, 3);

  for (const why of ['ended', 'off'] as const) {
    const [here, waits] = [await enter(two.key), signIn(new Key())];
    await settle();
    // One that has a yes and no page open now.
    sessions.endAll(why);
    assert.ok((await here.tab.hears()).includes(`end ${why}`));
    assert.ok((await waits.hears()).includes(`end ${why}`), 'one that waits, too');
    assert.deepEqual(sessions.guests(), []);
  }
});

test('a yes that comes as the browser is sent away does not count', async (t) => {
  const { sessions, asked, signIn, pass } = start(t);
  // However far the answer has come by then.
  for (let steps = 0; steps < 12; steps++) {
    const key = new Key();
    signIn(key);
    await settle();
    const before = asked.length;
    asked.at(-1)!.say(true);
    for (let n = 0; n < steps; n++) await null;
    sessions.endAll('off');
    await settle();
    assert.deepEqual(sessions.guests(), []);
    await pass(10 * MINUTE);
    const again = signIn(key);
    assert.deepEqual(await again.hears(), [`wait ${key.code}`], `after ${steps}`);
    assert.equal(asked.length, before + 1);
    again.leave();
    await pass(10 * MINUTE);
  }
});

test('a yes that comes too early does not count, and the question is put again in the same minute', async (t) => {
  const { sessions, asked, signIn, pass } = start(t);
  const key = new Key();
  const tab = signIn(key);
  assert.deepEqual(await tab.hears(), [`wait ${key.code}`]);
  await pass(40_000);
  asked[0].say('early');
  assert.deepEqual(await tab.hears(), []);
  assert.deepEqual(sessions.guests(), []);
  assert.deepEqual([asked.length, asked[1].code], [2, key.code]);
  await pass(20_000);
  assert.ok(asked[1].over.aborted, 'the minute did not begin again');
  assert.deepEqual(await tab.hears(), ['end no-answer', 'closed']);
  asked[1].say('early');
  await settle();
  assert.equal(asked.length, 2, 'it is over');

  const other = signIn(new Key());
  await settle();
  asked[2].say('early');
  await settle();
  asked[3].say(true);
  assert.deepEqual((await other.hears()).at(-1), 'ready');
});

test('each time that the question is put counts towards the three for one browser', async (t) => {
  const { sessions, asked, signIn, pass } = start(t);
  const key = new Key();
  const tab = signIn(key);
  await settle();
  for (let n = 0; n < 3; n++) {
    assert.equal(asked.length, n + 1);
    asked[n].say('early');
    await settle();
  }
  assert.equal(asked.length, 3);
  assert.deepEqual((await tab.hears()).slice(-2), ['end try-later', 'closed']);
  assert.deepEqual(await signIn(key).hears(), ['end try-later', 'closed']);
  assert.equal(asked.length, 3);
  assert.deepEqual(sessions.guests(), []);
  // Another browser is still asked about, and after ten minutes this one, too.
  await signIn(new Key()).hears();
  assert.equal(asked.length, 4);
  asked[3].say(false);
  await pass(10 * MINUTE);
  await signIn(key).hears();
  assert.equal(asked.length, 5);
});

test('while a browser is let in, a sign-out is noticed within a minute', async (t) => {
  for (const [is, what] of [
    [null, 'nobody'],
    [{ subject: 'person-2', signIn: 'first' }, 'somebody else'],
    [{ subject: 'person-1', signIn: 'second' }, 'the same person, signed in again'],
    [new Unsure(), 'one that does not say which sign-in it is'],
  ] as const)
    await t.test(what, async (t) => {
      const { sessions, asked, computer, signIn, enter, pass } = start(t);
      const [one, idle] = [await enter(), await enter()];
      idle.tab.call('session.end');
      await idle.tab.hears();
      const [begins, looks] = [new Tab(sessions, new Key()), computer.looks];
      await begins.hears();
      await pass(EVERY);
      assert.equal(computer.looks, looks + 1);
      assert.deepEqual(await one.tab.hears(), [], 'nothing changed');

      await pass(EVERY / 2);
      const waits = signIn(new Key());
      await waits.hears();
      computer.is = is;
      await pass(EVERY / 2);
      assert.deepEqual(await one.tab.hears(), ['end signed-out', 'closed']);
      assert.deepEqual(await waits.hears(), ['end signed-out', 'closed']);
      assert.ok(asked.at(-1)!.over.aborted, 'the question goes');
      assert.deepEqual(await begins.hears(), [], 'who is not signed in yet can go on');
      assert.deepEqual(sessions.guests(), []);
      // No yes is left, not even of one that has no page open.
      if (is instanceof Error) computer.is = { subject: 'person-1', signIn: 'first' };
      const before = asked.length;
      for (const { key } of [one, idle]) {
        assert.deepEqual(await signIn(key).hears(), [`wait ${key.code}`]);
        asked.at(-1)!.say(false);
        await settle();
      }
      assert.equal(asked.length, before + 2);
    });
});

test('who was at a sign-in as the computer signed out begins again', async (t) => {
  const { sessions, computer, state, enter, pass } = start(t);
  await enter();
  const key = new Key();
  new Tab(sessions, key).leave();
  computer.is = null;
  await pass(EVERY);
  assert.deepEqual(await new Tab(sessions, key, { code: 'good', state }).hears(), ['end try-later', 'closed']);
});

test('a browser that signs in is let in for the sign-in that is there now', async (t) => {
  const { sessions, asked, computer, signIn, enter } = start(t);
  const { key, tab } = await enter();
  computer.is = { subject: 'person-1', signIn: 'second' };
  // Nobody has looked since. It is this one that notices, and it is not sent away for that.
  const again = signIn(key);
  assert.deepEqual(await again.hears(), [`wait ${key.code}`]);
  assert.deepEqual(await tab.hears(), ['end signed-out', 'closed']);
  asked.at(-1)!.say(true);
  assert.deepEqual(await again.hears(), ['ready']);
  assert.equal(sessions.guests().length, 1);
});

test('no browser is let in if the computer does not say which sign-in it is', async (t) => {
  const { sessions, asked, computer, signIn } = start(t);
  computer.is = new Unsure();
  assert.deepEqual(await signIn(new Key()).hears(), ['end try-later', 'closed']);
  assert.deepEqual([asked, sessions.guests()], [[], []]);
});

test('nobody looks while no browser is let in', async (t) => {
  const { computer, enter, pass } = start(t);
  await pass(10 * MINUTE);
  assert.equal(computer.looks, 0);
  const { tab } = await enter();
  await pass(EVERY);
  assert.equal(computer.looks, 2);
  tab.call('session.end');
  await tab.hears();
  await pass(EVERY);
  await pass(EVERY);
  assert.equal(computer.looks, 2);
  await enter();
  await pass(EVERY);
  assert.equal(computer.looks, 4, 'and again once one is');
});

test('one silence says nothing, and five in a row are a sign-out', async (t) => {
  const { sessions, asked, computer, signIn, enter, pass } = start(t);
  const { key, tab } = await enter();
  const signed = computer.is;
  assert.deepEqual([EVERY, SILENCES], [60_000, 5]);
  const silent = async (times: number) => {
    computer.is = new Error('no answer');
    for (let n = 0; n < times; n++) await pass(EVERY);
  };
  await silent(SILENCES - 1);
  computer.is = signed;
  await pass(EVERY);
  await silent(SILENCES - 1);
  assert.deepEqual(await tab.hears(), []);
  await silent(1);
  assert.deepEqual(await tab.hears(), ['end signed-out', 'closed']);
  assert.deepEqual(sessions.guests(), []);
  computer.is = signed;
  assert.deepEqual(await signIn(key).hears(), [`wait ${key.code}`], 'its yes is gone, too');
  asked.at(-1)!.say(false);
});

test('nothing is changed before it is certain that the computer is still signed in', async (t) => {
  const { store, computer, broken, enter } = start(t);
  const { digest, id, version } = journal;
  const calls: [string, Call['args']][] = [
    ['catalogue.install', { id, version, digest }],
    ['catalogue.open', { id }],
    ['catalogue.stop', { id }],
  ];
  const done = () => store.asked.map(([what]) => what).filter((what) => !/browse|installed/.test(String(what)));
  const signed = computer.is;
  let n = 0;
  for (const [name, args] of calls) {
    const { tab } = await enter();
    const looks = computer.looks;
    tab.call('catalogue.installed');
    await tab.hears();
    assert.equal(computer.looks, looks, 'only looking needs none of it');

    computer.is = new Error('no answer');
    tab.call(name, args, op(++n));
    assert.deepEqual(await tab.hears(), ['op.done', 'unavailable'], name);
    assert.deepEqual([done(), broken.pop()![0]], [[], 'no answer']);

    computer.is = signed;
    tab.call(name, args, op(++n));
    assert.ok((await tab.hears()).includes('answer'), name);
    assert.deepEqual(done(), [name.split('.')[1]]);
    store.asked.length = 0;

    computer.is = { subject: 'person-1', signIn: name };
    tab.call(name, args, op(++n));
    assert.deepEqual(await tab.hears(), ['end signed-out', 'closed'], name);
    assert.deepEqual(done(), []);
    computer.is = signed;
  }
});

test('it is said each time that others are let in', async (t) => {
  const { sessions, changes, enter, pass } = start(t);
  const { key } = await enter();
  assert.equal(changes.all, 1);
  await enter();
  assert.equal(changes.all, 2);
  sessions.end(key.code);
  assert.equal(changes.all, 3);
  await pass(30 * MINUTE);
  assert.deepEqual([changes.all, sessions.guests()], [4, []]);
});

test('a key that another account signs in with needs a new yes', async (t) => {
  const { sessions, asked, signIn, enter } = start(t);
  const { key, tab } = await enter();
  tab.call('session.end');
  await tab.hears();
  assert.deepEqual(await signIn(key, 'other').hears(), ['end other-account', 'closed']);
  assert.deepEqual(sessions.guests(), []);
  assert.deepEqual(await signIn(key).hears(), [`wait ${key.code}`]);
  assert.equal(asked.length, 2);
});

test('a key that another account signs in with loses all that it was given', async (t) => {
  const { sessions, asked, log, signIn, enter } = start(t);
  const { key, tab, session } = await enter();
  sessions.end(key.code);
  await tab.hears();
  // One has a session, one waits for a sign-in, and one is asked about.
  const other = await enter();
  const waits = new Tab(sessions, key);
  const shown = signIn(key);
  await shown.hears();
  assert.deepEqual(await signIn(key, 'other').hears(), ['end other-account', 'closed']);
  assert.ok((await waits.hears()).includes('end other-account'));
  assert.deepEqual(await shown.hears(), ['end other-account', 'closed']);
  assert.ok(asked.at(-1)!.over.aborted);
  assert.ok(log.some((line) => line.includes(`${key.code} no answer`)));

  assert.deepEqual(await signIn(other.key, 'other').hears(), ['end other-account', 'closed']);
  assert.deepEqual(await other.tab.hears(), ['end other-account', 'closed']);
  assert.deepEqual(sessions.guests(), []);
  for (const its of [{ key, session }, other])
    assert.deepEqual(await new Tab(sessions, its.key, { session: its.session }).hears(), ['end expired', 'closed']);

  // The person did not say no, however often that is.
  for (let n = 0; n < 3; n++) {
    const next = new Key();
    assert.deepEqual(await signIn(next).hears(), [`wait ${next.code}`]);
    await signIn(next, 'other').hears();
  }
  await enter();
});

test('a session goes to the page that brings the code, and to no other with the same key', async (t) => {
  const { sessions, state, enter } = start(t);
  const { key, tab } = await enter();
  tab.call('session.end');
  await tab.hears();
  // It has the key and the yes, and even began the sign-in.
  const planted = new Tab(sessions, key);
  assert.deepEqual(await planted.hears(), ['signin']);
  const page = new Tab(sessions, key, { code: 'good', state });
  await page.session();
  assert.deepEqual(await planted.hears(), []);
  planted.call('catalogue.browse');
  assert.deepEqual(await planted.hears(), ['not-allowed']);
});

test('once another program left a worker, every key that was known is over for good', async (t) => {
  const { sessions, asked, log, signIn, enter } = start(t);
  const [one, two] = [await enter(), await enter()];
  const waits = new Key();
  const waiting = signIn(waits);
  // Its page is at the account site, and this one was asked about and said no to.
  const [away, no] = [new Key(), new Key()];
  new Tab(sessions, away).leave();
  await settle();
  asked.at(-1)!.say(false);
  await settle();
  const refused = signIn(no);
  await settle();
  asked.at(-1)!.say(false);
  await settle();
  const count = asked.length;
  sessions.planted('Firefox');
  for (const tab of [one.tab, two.tab]) assert.deepEqual(await tab.hears(), ['end new-key', 'closed']);
  assert.ok((await waiting.hears()).includes('end refused') && (await refused.hears()).includes('end refused'));
  assert.deepEqual(sessions.guests(), []);
  assert.ok(log.includes('2026-01-01T00:00:00.000Z Firefox - worker of another program (this computer)'));
  // Whatever it brings, and however often.
  for (const key of [one.key, two.key, waits, away, no])
    for (const its of [undefined, { session: one.session }, { code: 'good', state: token('state') }])
      assert.deepEqual(await new Tab(sessions, key, its).hears(), ['end new-key', 'closed']);
  assert.equal(asked.length, count, 'nobody is asked about it');
  // The browser has a new one, for which there has to be a yes.
  const { key } = await enter();
  assert.equal(asked.length, count + 1);
  assert.equal(sessions.guests()[0].code, key.code);
});

test('a question that is open goes when another program left a worker', async (t) => {
  const { sessions, asked, signIn } = start(t);
  const key = new Key();
  const tab = signIn(key);
  await settle();
  sessions.planted('Chrome');
  assert.ok(asked[0].over.aborted);
  asked[0].say(true);
  assert.deepEqual((await tab.hears()).slice(-2), ['end new-key', 'closed']);
  assert.deepEqual(sessions.guests(), []);
});

test('a key whose code is being looked at is over, too', async (t) => {
  const { sessions, asked, state } = start(t);
  const key = new Key();
  await new Tab(sessions, key).hears();
  const tab = new Tab(sessions, key, { code: 'good', state });
  sessions.planted('Chrome');
  assert.deepEqual(await tab.hears(), ['end new-key', 'closed']);
  assert.deepEqual(await new Tab(sessions, key).hears(), ['end new-key', 'closed']);
  assert.equal(asked.length, 0);
});

test('the person is told of a worker once, however often a browser asks for it', async (t) => {
  const { sessions, asked, broken, options, log, state, enter } = start(t);
  const told: { browser: string; seen(): void; failed(error: Error): void }[] = [];
  options.tell = (browser) => new Promise((seen, failed) => told.push({ browser, seen, failed }));
  const lines = () => log.filter((line) => line.includes('worker of another program')).length;
  sessions.planted('Safari');
  sessions.planted('Safari');
  await settle();
  assert.deepEqual([told.length, told[0].browser, lines()], [1, 'Safari', 1]);
  // Until they saw it nobody is let in, and nobody is asked about.
  const fresh = new Key();
  for (const its of [undefined, { code: 'good', state }])
    assert.deepEqual(await new Tab(sessions, fresh, its).hears(), ['end new-key', 'closed']);
  assert.deepEqual([asked.length, told.length, lines()], [0, 1, 1]);
  told[0].seen();
  await settle();
  await enter();
  sessions.planted('Chrome');
  assert.deepEqual([told.length, lines()], [2, 2]);
  told[1].failed(new Error('no window'));
  await settle();
  assert.deepEqual(broken.pop(), ['no window']);
  // They did not see it, so it is told again to whoever comes next.
  assert.deepEqual(await new Tab(sessions, new Key()).hears(), ['end new-key', 'closed']);
  assert.deepEqual([told.length, lines()], [3, 2]);
  told[2].seen();
  await settle();
  await enter();
});

test('a browser that has a yes and no page open can be sent away, too', async (t) => {
  const { sessions, asked, signIn, enter } = start(t);
  const { key, tab } = await enter();
  tab.call('session.end');
  await tab.hears();
  sessions.endAll('ended');
  assert.deepEqual(await signIn(key).hears(), [`wait ${key.code}`]);
  assert.equal(asked.length, 2);
});

test('a session that ended during a call stays ended', async (t) => {
  const { log, enter } = start(t);
  const { tab } = await enter();
  tab.call('session.end');
  tab.call('session.end');
  assert.deepEqual((await tab.hears()).slice(-2), ['end signed-out', 'closed']);
  assert.equal(log.filter((line) => line.includes('session over')).length, 1);
});

test('a page that asks three times for what is not there is ended', async (t) => {
  const { sessions, store, asked, log, signIn, enter } = start(t);
  const { key, tab, session } = await enter();
  tab.call('host.shell');
  tab.call('catalogue.browse');
  tab.call('store.uninstall');
  assert.deepEqual((await tab.hears()).sort(), ['answer', 'not-allowed', 'not-allowed']);
  // It does not start again at none by connecting again.
  const again = new Tab(sessions, key, { session });
  await again.session();
  again.call('constructor');
  assert.deepEqual(await again.hears(), ['not-allowed', 'end ended', 'closed']);
  assert.deepEqual(store.asked, [['browse']]);
  assert.ok(log.some((line) => line.endsWith(`${key.code} calls that are not there`)));
  assert.deepEqual(await signIn(key).hears(), [`wait ${key.code}`], 'and it needs a new yes');
  assert.equal(asked.length, 2);
});

test('each session hears of its own calls, and all of what changed', async (t) => {
  const { sessions, enter } = start(t);
  const [one, two] = [await enter(), await enter()];
  one.tab.call('catalogue.stop', { id: 'journal' }, op(1));
  assert.deepEqual(await one.tab.hears(), ['installed.changed', 'op.done', 'answer']);
  assert.deepEqual(await two.tab.hears(), ['installed.changed']);
  two.tab.call('ops.result', { op: op(1) });
  assert.deepEqual(await two.tab.hears(), ['unknown']);
  const again = new Tab(sessions, one.key, { session: one.session });
  await again.session();
  again.call('ops.result', { op: op(1) });
  assert.deepEqual(await again.hears(), ['answer']);
});

/** Pages with a ticket, or without one. */
function opened(t: TestContext) {
  const its = start(t, way);
  const come = (key: Key, open?: string, what?: Hello['with']) =>
    new Tab(its.sessions, key, what, (hello) => ({ ...hello, ...(open && { open }) }));
  /** One whose page a browser was given. */
  const made = () => {
    const ticket = its.sessions.ticket();
    its.sessions.delivered(ticket);
    return ticket;
  };
  const enter = async (key = new Key(), ticket = made()) => {
    assert.deepEqual(await come(key, ticket).hears(), ['signin']);
    const tab = come(key, ticket, { code: 'good', state: its.state });
    await settle();
    its.asked.at(-1)!.say(true);
    return { key, ticket, tab, session: await tab.session() };
  };
  return { ...its, made, come, enter };
}
const NOT_OPENED = ['end open-from-app', 'closed'];

test('a page that was not opened from Appliance gets nothing, whatever else it has', async (t) => {
  const { sessions, asked, log, state, come, enter } = opened(t);
  const { key, ticket, tab, session } = await enter();
  const before = new Sessions({
    way,
    store: new Recorder(),
    signIn: null!,
    account: signedIn(),
    changed: null!,
    ask: null!,
    tell: null!,
    log: () => undefined,
    broke: nobody.broke,
  });
  const other = await enter();
  const without: [string, string | undefined][] = [
    ['none', undefined],
    ['one that nobody made', token('guess').slice(0, 21) + 'A'],
    ['one from before Appliance started again', before.ticket()],
    ['one of another browser', other.ticket],
  ];
  log.length = 0;
  for (const [what, open] of without)
    for (const its of [undefined, { code: 'good', state }, { session }]) {
      const page = come(key, open, its);
      page.call('catalogue.browse');
      assert.deepEqual(await page.hears(), NOT_OPENED, `${what}, with ${Object.keys(its ?? {})}`);
    }
  assert.deepEqual(new Set(log.map((line) => line.split(`${key.code} `)[1])), new Set(['not opened from Appliance']));
  assert.equal(log.length, 12);
  assert.equal(asked.length, 2);
  assert.equal(sessions.guests().length, 2);
  assert.deepEqual(await tab.hears(), [], 'and the page that was goes on');
  // The page is loaded again, or its connection was lost.
  assert.equal(await come(key, ticket, { session }).session(), session);
});

test('a key that is over is not let in by a ticket, its own or a new one', async (t) => {
  const { sessions, asked, state, made, come, enter } = opened(t);
  const [one, two] = [await enter(), new Key()];
  // Of this one there is nothing but the ticket: it did not come back from the account site.
  const ticket = made();
  await come(two, ticket, { code: 'other', state: token('guess') }).hears();
  sessions.planted('Chrome');
  await settle();
  for (const [key, own] of [
    [one.key, one.ticket],
    [two, ticket],
  ] as const)
    for (const open of [own, made()])
      for (const its of [undefined, { code: 'good', state }])
        assert.deepEqual(await come(key, open, its).hears(), ['end new-key', 'closed']);
  assert.equal(asked.length, 1);
  await enter();
});

test('no ticket is left once another program left a worker', async (t) => {
  const { sessions, made, come, enter } = opened(t);
  const { ticket } = await enter();
  const tickets = [ticket, made(), sessions.ticket()];
  sessions.planted('Chrome');
  await settle();
  // Its page may have been read, and the keys that it could bring are new ones.
  for (const one of tickets) assert.deepEqual(await come(new Key(), one).hears(), NOT_OPENED);
  await enter();
});

test('whoever has a ticket whose page nobody was given is another program', async (t) => {
  const { sessions, asked, log, options, made, come, enter } = opened(t);
  const told: { browser: string; seen(): void }[] = [];
  options.tell = (browser) => new Promise((seen) => told.push({ browser, seen }));
  const { key, tab } = await enter();
  const [ticket, other] = [sessions.ticket(), made()];
  const came = new Key();
  log.length = 0;
  const page = come(came, ticket);
  page.call('catalogue.browse');
  assert.deepEqual(await page.hears(), ['end new-key', 'closed']);
  assert.deepEqual(await tab.hears(), ['end new-key', 'closed']);
  assert.ok(log.some((line) => line.endsWith('Chrome - worker of another program (this computer)')));
  assert.deepEqual([told.length, told[0].browser, asked.length], [1, 'Chrome', 1]);
  assert.deepEqual(await come(new Key(), made()).hears(), ['end new-key', 'closed']);
  told[0].seen();
  await settle();
  assert.deepEqual(await come(new Key(), other).hears(), NOT_OPENED);
  for (const over of [key, came]) assert.deepEqual(await come(over, made()).hears(), ['end new-key', 'closed']);
  await enter();
  // One that is not there at all is only a bookmark.
  sessions.delivered(token('guess').slice(0, 21) + 'A');
  assert.deepEqual(await come(new Key(), token('guess').slice(0, 21) + 'A').hears(), NOT_OPENED);
  assert.equal(told.length, 1);
});

test('a key that was over is one like any other once Appliance started again', async (t) => {
  const before = opened(t);
  const { key, ticket, session } = await before.enter();
  before.sessions.planted('Chrome');
  t.mock.timers.reset();
  const { asked, state, sessions, made, come } = opened(t);
  // Nothing that it has from before is good.
  for (const its of [undefined, { session }, { code: 'good', state }])
    assert.deepEqual(await come(key, ticket, its).hears(), NOT_OPENED);
  const now = made();
  assert.deepEqual(await come(key, now, { session }).hears(), ['end expired', 'closed']);
  assert.deepEqual(await come(key, now, { code: 'good', state }).hears(), ['end try-later', 'closed']);
  assert.deepEqual(await come(key, now).hears(), ['signin']);
  const tab = come(key, now, { code: 'good', state });
  assert.deepEqual(await tab.hears(), [`wait ${key.code}`]);
  assert.deepEqual([asked.length, sessions.guests()], [1, []]);
  asked[0].say(true);
  await tab.session();
});

test('a ticket is for the first browser that shows its key with it', async (t) => {
  const { sessions, made, come } = opened(t);
  const [one, two] = [new Key(), new Key()];
  const ticket = made();
  const nobody = new Tab(sessions, one, undefined, (hello) => ({ ...hello, key: two.jwk, open: ticket }));
  assert.deepEqual(await nobody.hears(), ['closed'], 'it has not shown the key');
  assert.deepEqual(await come(two, ticket).hears(), ['signin'], 'so the ticket is still there');
  assert.deepEqual(await come(one, ticket).hears(), NOT_OPENED);
  assert.deepEqual(await come(two, ticket).hears(), ['signin']);
});

test('a ticket that nobody used ends after ten minutes, and one that was used stays', async (t) => {
  const { made, come, pass } = opened(t);
  const [used, late, unused] = [made(), made(), made()];
  const key = new Key();
  assert.deepEqual(await come(key, used).hears(), ['signin']);
  await pass(10 * MINUTE - 1);
  assert.deepEqual(await come(new Key(), late).hears(), ['signin']);
  await pass(1);
  assert.deepEqual(await come(new Key(), unused).hears(), NOT_OPENED);
  await pass(48 * 60 * MINUTE);
  assert.deepEqual(await come(key, used).hears(), ['signin']);
});

test('there are eight tickets at most, and those of pages that are open go last', async (t) => {
  const { made, come } = opened(t);
  // Of one browser, as eight of it could not be told from those of others.
  const key = new Key();
  const make = (count: number) => Array.from({ length: count }, () => made());
  const uses = async (ticket: string) => {
    const tab = come(key, ticket);
    return { tab, works: (await tab.hears())[0] === 'signin' };
  };
  const works = async (ticket: string) => {
    const { tab, works } = await uses(ticket);
    tab.leave();
    await settle();
    return works;
  };
  const [first, second, third, ...rest] = make(8);
  const open = await uses(third);
  for (const ticket of [first, second, first]) assert.ok(await works(ticket));
  // Those two that were used and are closed make room, the one from longest ago first.
  const pressedTwice = make(1);
  assert.ok(await works(first));
  assert.ok(!(await works(second)));
  pressedTwice.push(...make(1));
  assert.ok(!(await works(first)));
  for (const ticket of pressedTwice) await uses(ticket);
  const [ninth] = make(1);
  assert.ok(!(await works(rest[0])), 'then the oldest that nobody used');
  for (const ticket of [...rest.slice(1), ninth]) assert.ok((await uses(ticket)).works);
  // All eight are of pages that are open.
  assert.ok(open.tab.open);
  make(1);
  assert.ok(!(await works(third)), 'then the one from longest ago');
});

test('a page that is open keeps its ticket when there are too many that nobody used', async (t) => {
  const { made, come } = opened(t);
  const key = new Key();
  const used = made();
  await come(key, used).hears();
  const [first] = Array.from({ length: 8 }, () => made());
  assert.deepEqual(await come(key, first).hears(), NOT_OPENED);
  assert.deepEqual(await come(key, used).hears(), ['signin']);
});

test('a ticket that is over takes no room', async (t) => {
  const { made, come, pass } = opened(t);
  const key = new Key();
  const used = made();
  const tab = come(key, used);
  await tab.hears();
  for (let n = 0; n < 7; n++) made();
  tab.leave();
  await pass(10 * MINUTE);
  made();
  assert.deepEqual(await come(key, used).hears(), ['signin']);
});

test('a sign-in knows the ticket that its page was opened with', async (t) => {
  const { sessions, account, state, made, come } = opened(t);
  const told: unknown[] = [];
  account.begin = async (_key, ticket, fresh) => (told.push(ticket, ...(fresh ? ['fresh'] : [])), null);
  account.finish = async (_key, _its, ticket) => (told.push(ticket), 'not good');
  const key = new Key();
  const [one, two] = [made(), made()];
  await come(key, one).hears();
  await come(key, two, { code: 'good', state }).hears();
  assert.deepEqual(told, [one, two]);

  // The person wants to be somebody else.
  await new Tab(sessions, key, undefined, (hello) => ({ ...hello, open: one, fresh: true })).hears();
  assert.deepEqual(told.slice(2), [one, 'fresh']);
});

test('a browser is called by one of these names, whatever it says it is', () => {
  const mac = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit';
  const [chrome, safari] = [
    `${mac}/537.36 (KHTML, like Gecko) Chrome/140.0.0.0`,
    `${mac}/605.1.15 (KHTML, like Gecko)`,
  ];
  assert.equal(browserOf(`${chrome} Safari/537.36`), 'Chrome');
  assert.equal(browserOf(`${chrome} Safari/537.36 Edg/140.0.0.0`), 'Edge');
  assert.equal(browserOf(`${chrome} Safari/537.36 OPR/120.0`), 'A browser');
  assert.equal(browserOf(`${safari} Version/26.0 Safari/605.1.15`), 'Safari');
  assert.equal(browserOf('Mozilla/5.0 (X11; Linux x86_64; rv:140.0) Gecko/20100101 Firefox/140.0'), 'Firefox');
  for (const other of [undefined, '', 'curl/8', 'your own computer. Press Allow', 'Safari/1'])
    assert.equal(browserOf(other), 'A browser');
});

test('over the wires: from hello to a call, and the log holds no secret', async (t) => {
  const port = await freePort();
  const here = thisComputer(port);
  const log: Entry[] = [];
  const store = new Recorder();
  const code = 'the-code-of-the-account-site';
  const state = token('the state');
  const sessions = new Sessions({
    way: here,
    store,
    signIn: {
      begin: async () => ({ url: `https://account.example/?state=${state}`, state }),
      finish: async (_key, its) => (its.code === code ? 'good' : 'not good'),
      forget: () => [],
    },
    account: signedIn(),
    ask: async () => true,
    tell: async () => undefined,
    changed: () => undefined,
    log: (entry) => log.push(entry),
    broke: nobody.broke,
  });
  await serve(t, { way: here, welcome: sessions.welcome, planted: sessions.planted, delivered: sessions.delivered });
  const key = new Key();
  const ticket = sessions.ticket();
  assert.equal((await get(here, `/?open=${ticket}`, goes))?.status, 200);
  const first = new Page(here);
  first.send(key.hello((await first.next('challenge')).nonce, undefined, here.origin, ticket));
  assert.match((await first.next('signin')).url, /^https:/);
  first.socket.close();

  const page = new Page(here);
  const { nonce } = await page.next('challenge');
  const hello = key.hello(nonce, { code, state }, here.origin, ticket);
  page.send(hello);
  assert.equal((await page.next('wait')).fingerprint, key.code);
  const { session } = await page.next('ready');
  page.send({ is: 'call', id: 7, name: 'catalogue.installed', args: {} });
  assert.ok('value' in (await page.next('result')));

  // The same hello again, from somebody who heard it.
  const thief = new Page(here);
  await thief.next('challenge');
  thief.send(hello);
  assert.equal(await thief.closed, 1000);

  const bookmark = new Page(here);
  bookmark.send(key.hello((await bookmark.next('challenge')).nonce, { session }, here.origin));
  assert.equal((await bookmark.next('end')).why, 'open-from-app');

  const agent = 'Mozilla/5.0 (X11; Linux x86_64; rv:140.0) Gecko/20100101 Firefox/140.0';
  await get(here, '/worker.js', { 'Service-Worker': 'script', 'User-Agent': agent });
  assert.equal((await page.next('end')).why, 'new-key');
  assert.equal(log.find(({ what }) => what === 'worker of another program')?.browser, 'Firefox');

  const written = log.map((entry) => lineOf(entry, new Date())).join('\n');
  assert.deepEqual(
    log.map(({ what }) => what),
    [
      ...['sent to sign in', 'asked for a yes', 'yes', 'session', 'bad proof', 'not opened from Appliance'],
      ...['session over', 'worker of another program'],
    ]
  );
  for (const secret of [
    code,
    state,
    session,
    token(session),
    ticket,
    nonce,
    hello.proof,
    key.name,
    key.jwk.x,
    'account.example',
  ])
    assert.ok(!written.includes(secret));
});
