import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { Unsure } from '../src/host.ts';
import { Account } from '../src/serve/account.ts';
import { readFiles } from '../src/serve/files.ts';
import { main, type Its, type Keeper, type MainOptions, type Server } from '../src/serve/main.ts';
import type { SignIn } from '../src/serve/sessions.ts';
import { thisComputer } from '../src/serve/ways.ts';
import { Talk } from '../src/talk.ts';
import { freePort, get, goes, Key, Page, Recorder, serve, signedIn, token, writePage } from './serving.ts';

/** Everybody is who they should be. */
const good: SignIn = {
  begin: async () => ({ url: 'https://account.example/', state: token('state') }),
  finish: async () => 'good',
  forget: () => [],
};

/** The server, and all that it asked of whoever started it. */
async function run(t: TestContext, change: Partial<MainOptions> = {}, does: Partial<Keeper> = {}) {
  const way = change.way ?? thisComputer(await freePort());
  const asked: [string, unknown][] = [];
  const lines: string[] = [];
  const keeper = {} as Keeper;
  for (const name of ['opened', 'closed', 'lost', 'tooOld', 'yes', 'tell', 'guests', 'broke'] as const)
    keeper[name] = ((its: never, over: never) => {
      asked.push([name, its]);
      return (does[name] as ((...its: unknown[]) => unknown) | undefined)?.(its, over);
    }) as never;
  const talk: Talk<Keeper, Server> = new Talk<Keeper, Server>(
    (message) => setImmediate(() => its.hear(message)),
    keeper
  );
  const folder = writePage(t);
  const its = main({
    ...{ way, on: true, store: new Recorder(), signIn: good, account: signedIn(), files: () => readFiles(folder) },
    send: (message) => setImmediate(() => talk.hear(message)),
    write: (line) => lines.push(line),
    ...change,
  });
  t.after(() => its.close());
  const names = () => asked.map(([name]) => name);
  /** As they were last told, with all that is on its way. */
  const guests = async () => {
    await talk.ask('takeBack', '');
    return (asked.findLast(([name]) => name === 'guests')?.[1] ?? []) as Its[];
  };
  return { way, talk, asked, names, guests, lines, its, isOpen: await its.opened };
}
/** A page that was opened with this ticket, and comes back from the sign-in. */
async function comes({ way, talk }: Pick<Awaited<ReturnType<typeof run>>, 'way' | 'talk'>, key = new Key()) {
  const ticket = (await talk.ask('ticket'))!;
  await get(way, `/?open=${ticket}`, goes);
  const page = new Page(way);
  const { nonce } = await page.next('challenge');
  page.send(key.hello(nonce, { code: 'code', state: token('state') }, way.origin, ticket));
  return { page, key, ticket };
}

test('whoever started it is asked whether a browser may come in, and can send it away', async (t) => {
  const its = await run(t, {}, { yes: () => true });
  assert.deepEqual(its.asked[0], ['opened', its.way.addresses.slice(0, (its.asked[0][1] as string[]).length)]);
  const { page, key } = await comes(its);
  await page.next('ready');
  const [, question] = its.asked.find(([name]) => name === 'yes')!;
  assert.equal((question as { code: string }).code, key.code);
  const [guest, ...others] = await its.guests();
  assert.deepEqual([guest.code, others.length], [key.code, 0]);
  assert.ok(Math.abs(Date.now() - Date.parse(guest.since)) < 60_000);

  await its.talk.ask('end', 'another code');
  assert.equal((await its.guests()).length, 1);
  await its.talk.ask('end', key.code);
  assert.equal((await page.next('end')).why, 'ended');
  assert.deepEqual(await its.guests(), []);
});

test('without a yes nobody comes in: a no, no answer, or nobody to ask', async (t) => {
  const says: Keeper['yes'][] = [
    () => false,
    () => undefined as never,
    () => 'yes' as never,
    () => {
      throw new Error('no window');
    },
  ];
  for (const yes of says) {
    const its = await run(t, {}, { yes });
    const { page } = await comes(its);
    assert.match((await page.next('end')).why, /^(refused|try-later)$/);
    assert.deepEqual(await its.guests(), []);
  }
});

test('every browser is sent away, and told why', async (t) => {
  const account = signedIn();
  const ways: [(talk: Talk<Keeper, Server>) => unknown, why: string][] = [
    [(talk) => talk.ask('end', null), 'ended'],
    [() => account.over(), 'signed-out'],
    [(talk) => talk.ask('turn', false), 'off'],
  ];
  for (const [ends, why] of ways) {
    const its = await run(t, { account }, { yes: () => true });
    const { page } = await comes(its);
    await page.next('ready');
    assert.equal((await its.guests()).length, 1);
    await ends(its.talk);
    assert.equal((await page.next('end')).why, why);
    assert.deepEqual(await its.guests(), []);
  }
});

test('it goes off by itself if the command is too old to say which sign-in it is, whoever finds that', async (t) => {
  const finds: [string, (account: Account, page: Page, its: Awaited<ReturnType<typeof run>>) => Promise<unknown>][] = [
    ['now and then', (account) => account.read().catch(() => undefined)],
    [
      'before a change',
      async (_, page) =>
        page.send({ is: 'call', id: 1, name: 'catalogue.stop', args: { id: 'journal' }, op: `${'O'.repeat(21)}A` }),
    ],
    ['at a sign-in', (_, __, its) => comes(its).then(({ page }) => page.next('end'))],
  ];
  for (const [when, find] of finds)
    await t.test(when, async (t) => {
      let isOld = false;
      const account = new Account(async () => {
        if (isOld) throw new Unsure('too old');
        return { subject: 'person-1', signIn: 'first' };
      });
      const store = new Recorder();
      const signIn: SignIn = { ...good, finish: async () => ((await account.read()) ? 'good' : 'not good') };
      const its = await run(t, { account, signIn, store }, { yes: () => true });
      const { page, key } = await comes(its);
      await page.next('ready');
      isOld = true;
      await find(account, page, its);
      assert.equal((await page.next('end')).why, 'off');
      assert.deepEqual(await its.guests(), []);
      assert.equal(its.names().filter((name) => name === 'tooOld').length, 1);
      assert.ok(!store.asked.some(([what]) => what === 'stop'), 'nothing is changed');
      assert.equal((await get(its.way, '/'))!.status, 404);
      // The yes is gone, too.
      isOld = false;
      await its.talk.ask('turn', true);
      const before = its.names().filter((name) => name === 'yes').length;
      await (await comes(its, key)).page.next('ready');
      assert.equal(its.names().filter((name) => name === 'yes').length, before + 1);
    });
});

test('off, the port is held and nothing is there, until it is turned on', async (t) => {
  const { way, talk, isOpen } = await run(t, { on: false });
  assert.equal(isOpen, true);
  assert.equal((await get(way, '/'))!.status, 404);
  await talk.ask('turn', true);
  assert.equal((await get(way, '/'))!.status, 200);
});

test('it can be turned while it opens', async (t) => {
  for (const on of [true, false]) {
    const way = thisComputer(await freePort());
    const folder = writePage(t);
    const files = () => readFiles(folder);
    const its = main({
      way,
      on: !on,
      store: new Recorder(),
      signIn: good,
      account: signedIn(),
      files,
      send() {},
      write() {},
    });
    t.after(() => its.close());
    its.hear({ ask: 'turn', id: 1, its: on });
    let said;
    while (!(said = await get(way, '/'))) await new Promise((done) => setTimeout(done, 5));
    assert.equal(said.status, on ? 200 : 404);
  }
});

test('a ticket that nothing was opened with is not good any more', async (t) => {
  const its = await run(t, {}, { yes: () => true });
  const { way, talk } = its;
  const [one, other] = [(await talk.ask('ticket'))!, (await talk.ask('ticket'))!];
  await talk.ask('takeBack', one);
  for (const [ticket, is] of [
    [one, 'end'],
    [other, 'signin'],
  ] as const) {
    await get(way, `/?open=${ticket}`, goes);
    const page = new Page(way);
    const { nonce } = await page.next('challenge');
    page.send(new Key().hello(nonce, undefined, way.origin, ticket));
    await page.next(is);
  }
});

test('when an address is lost, no ticket is good and there is no other', async (t) => {
  const { Server: HttpServer } = await import('node:http');
  const servers: InstanceType<typeof HttpServer>[] = [];
  const { listen } = HttpServer.prototype;
  const way = thisComputer(await freePort());
  t.mock.method(
    HttpServer.prototype,
    'listen',
    function (this: (typeof servers)[0], ...its: Parameters<typeof listen>) {
      servers.push(this);
      return listen.apply(this, its);
    }
  );
  const { talk, names } = await run(t, { way });
  const ticket = (await talk.ask('ticket'))!;
  const last = servers.pop()!;
  await new Promise((done) => last.close(done));
  assert.equal(await talk.ask('ticket'), null);
  assert.ok(names().includes('lost'));
  if (!servers.length) return;
  await get(way, `/?open=${ticket}`, goes);
  const page = new Page(way, 4);
  const { nonce } = await page.next('challenge');
  page.send(new Key().hello(nonce, undefined, way.origin, ticket));
  assert.equal((await page.next('end')).why, 'open-from-app');
});

test('it says that the port is taken, or what else is wrong, and does not start', async (t) => {
  const { way } = await serve(t);
  const taken = await run(t, { way });
  assert.deepEqual([taken.isOpen, taken.asked], [false, [['closed', { taken: true }]]]);
  assert.equal(await taken.talk.ask('ticket'), null);
  const files = () => {
    throw new Error('files.json is not there');
  };
  const failed = await run(t, { files });
  assert.deepEqual([failed.isOpen, failed.asked], [false, [['closed', { why: 'files.json is not there' }]]]);
});

test('what went wrong is for the person at the computer, and not for the log', async (t) => {
  const signIn = {
    ...good,
    begin: async () => {
      throw new Error('/a/folder/of/theirs');
    },
  };
  const { way, talk, asked, lines } = await run(t, { signIn });
  const ticket = (await talk.ask('ticket'))!;
  await get(way, `/?open=${ticket}`, goes);
  const page = new Page(way);
  const { nonce } = await page.next('challenge');
  page.send(new Key().hello(nonce, undefined, way.origin, ticket));
  assert.equal((await page.next('end')).why, 'try-later');
  assert.deepEqual(asked.at(-1), ['broke', { why: '/a/folder/of/theirs' }]);
  assert.doesNotMatch(lines.join('\n'), /folder/);
  assert.ok(!lines.join('\n').includes(ticket));
});
