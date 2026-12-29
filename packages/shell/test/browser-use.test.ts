import assert from 'node:assert/strict';
import { once } from 'node:events';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { connect, createServer, type Server } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn, type ChildProcess } from 'node:child_process';
import { test, type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { BrowserUse, environment, isOurs, type BrowserUseOptions, type Ours, type Use } from '../src/browser-use.ts';
import type { Its } from '../src/serve/main.ts';
import { accountOf } from '../src/desktop-account.ts';
import { Unsure } from '../src/host.ts';
import type { Door } from '../src/serve/door.ts';
import { thisComputer, type Way } from '../src/serve/ways.ts';
import { freePort, get, goes, Key, Page, serve, writePage } from './serving.ts';

const ours = (door: Door): Ours => door;
const direct = '127.0.0.1,localhost,::1,[::1]';
const PRETEND = ['--import', new URL('pretend-site.ts', import.meta.url).href];
/** Another program at this address, that passes all it gets on to the other. */
async function between(t: TestContext, host: string, port: number, to: { host: string; port: number }) {
  const server = createServer((from) => {
    const on = connect(to);
    from.pipe(on).pipe(from);
    for (const one of [from, on]) one.on('error', () => (from.destroy(), on.destroy()));
  });
  await once(server.listen({ host, port }), 'listening');
  t.after(() => server.close());
}
const hasTwo = await (async () => {
  const server = createServer().listen(0, '::1');
  const is = await Promise.race([once(server, 'listening').then(() => true), once(server, 'error').then(() => false)]);
  if (is) await new Promise((done) => server.close(done));
  return is;
})().catch(() => false);

test('it is ours if the server had each request, from the port that it was made from', async (t) => {
  const { way, door } = await serve(t);
  assert.equal(await isOurs(way, ours(door)), true);
  assert.equal(await isOurs(way, ours(door)), true, 'and again');
  // It is not said here, and it is over with the question.
  const seen: string[] = [];
  await isOurs(way, { ...door, expect: (number) => (seen.push(number), door.expect(number)) });
  assert.match(seen[0], /^[\w-]{22}$/);
  assert.deepEqual(door.seen(seen[0]), []);
});

test('a program that passes all on is not ours', async (t) => {
  const { way, door } = await serve(t);
  const port = await freePort();
  await between(t, '127.0.0.1', port, { host: '127.0.0.1', port: way.port });
  // The server is asked, answers, and says so. Only the port from which it was asked is another.
  const at: Way = { ...way, port, addresses: ['127.0.0.1'] };
  assert.equal((await get(at, '/', { Host: way.host }))!.status, 200);
  assert.equal(await isOurs(at, { ...ours(door), has: ['127.0.0.1'] }), false);
});

test('nobody else may answer at the other address of this computer', { skip: !hasTwo }, async (t) => {
  const way = thisComputer(await freePort());
  const { door } = await serve(t, { way: { ...way, addresses: ['127.0.0.1'] } });
  assert.equal(await isOurs(way, ours(door)), true, 'nobody is there');
  await between(t, '::1', way.port, { host: '127.0.0.1', port: way.port });
  assert.equal(await isOurs(way, ours(door)), false);
  // Not even if the server is made to say that it has both.
  assert.equal(await isOurs(way, { ...ours(door), has: way.addresses }), false);
});

test('nor is it ours if nobody is there, or does not answer', async (t) => {
  const way = thisComputer(await freePort());
  const nothing: Ours = { has: way.addresses, expect() {}, seen: () => [] };
  assert.equal(await isOurs(way, nothing), false);
  const silent = createServer(() => undefined);
  await once(silent.listen({ host: '127.0.0.1', port: way.port }), 'listening');
  t.after(() => silent.close());
  await assert.rejects(isOurs({ ...way, addresses: ['127.0.0.1'] }, nothing), { name: 'AbortError' });
});

test('nor if its answer has no end', async (t) => {
  const way = thisComputer(await freePort());
  const slow = createServer((socket) => {
    socket.write('HTTP/1.1 200 OK\r\n\r\n');
    const timer = setInterval(() => socket.write('.'), 50);
    socket.on('error', () => undefined).on('close', () => clearInterval(timer));
  });
  await once(slow.listen({ host: '127.0.0.1', port: way.port }), 'listening');
  t.after(() => slow.close());
  const nothing: Ours = { has: way.addresses, expect() {}, seen: () => [] };
  await assert.rejects(isOurs({ ...way, addresses: ['127.0.0.1'] }, nothing));
});

test('the server is given only what is for it', () => {
  const same = { APPLIANCE_PROFILE: 'work', APPLIANCE_CATALOGUE_URL: 'https://c.example', APPLIANCE_API_URL: 'x' };
  const network = { HTTPS_PROXY: 'p', http_proxy: 'p', all_proxy: 'p', NODE_USE_ENV_PROXY: '1' };
  const trusted = { NODE_EXTRA_CA_CERTS: '/c', SSL_CERT_FILE: '/c' };
  const all = {
    ...{ HOME: '/h', PATH: '/p', LC_ALL: 'C', APPLIANCE_CLI: '[]', APPLIANCE_VM: 'x' },
    ...{ ...same, ...network, ...trusted },
  };
  const not = {
    ...{ NODE_OPTIONS: '--import=x', NODE_PATH: '/n', NODE_TLS_REJECT_UNAUTHORIZED: '0', DYLD_INSERT_LIBRARIES: 'x' },
    ...{ APPLIANCE_TOKEN: 'secret', APPLIANCE_TRUST_MANIFEST: '1', APPLIANCE_RELEASE_TRUST_FILE: '/t' },
    SSH_AUTH_SOCK: '/s',
  };
  const { NO_PROXY, no_proxy, ...its } = environment({ ...all, ...not });
  assert.deepEqual(its, { ...all, WS_NO_BUFFER_UTIL: '1', WS_NO_UTF_8_VALIDATE: '1' });
  assert.deepEqual([NO_PROXY, no_proxy], [direct, direct]);
});

test('nothing for this computer goes through a proxy, whatever the person has there', async (t) => {
  const both = (env: NodeJS.ProcessEnv) => [environment(env).NO_PROXY, environment(env).no_proxy];
  assert.deepEqual(both({ NO_PROXY: 'a' }), [`a,${direct}`, `a,${direct}`]);
  assert.deepEqual(both({ no_proxy: 'a' }), [`a,${direct}`, `a,${direct}`]);
  assert.deepEqual(both({ NO_PROXY: 'a', no_proxy: 'b' }), [`a,${direct}`, `b,${direct}`]);
  assert.deepEqual(both({ NO_PROXY: '*' }), ['*', '*'], 'with more beside it, it would not be all');

  const { way } = await serve(t);
  const proxy = `http://127.0.0.1:${await freePort()}`;
  const env = environment({ PATH: process.env.PATH, NODE_USE_ENV_PROXY: '1', HTTP_PROXY: proxy, NO_PROXY: 'a' });
  const hosts = ['127.0.0.1', 'localhost', ...(hasTwo ? ['[::1]'] : [])];
  const asks = `
    import { get } from 'node:http';
    const byHttp = (url) => new Promise((done) => get(url, (r) => done(r.resume().statusCode)).on('error', done));
    for (const host of ${JSON.stringify([...hosts, 'elsewhere.example'])}) {
      const url = 'http://' + host + ':${way.port}/';
      const ways = [fetch(url).then(({ status }) => status, () => 'no'), byHttp(url)];
      console.log(host, (await Promise.all(ways)).map((is) => (is > 0 ? 'here' : 'no')).join());
    }`;
  const program = spawn(process.execPath, ['--input-type=module', '-e', asks], { env, stdio: ['ignore', 'pipe', 2] });
  let out = '';
  program.stdout!.on('data', (some) => (out += some));
  await once(program, 'close');
  assert.deepEqual(out.trim().split('\n'), [...hosts.map((host) => `${host} here,here`), 'elsewhere.example no,no']);
});

/** The program itself, in a home of its own. */
async function use(t: TestContext, change: Partial<BrowserUseOptions> = {}) {
  const home = mkdtempSync(join(tmpdir(), 'home-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const cli = join(home, 'cli.mjs');
  writeFileSync(cli, 'console.log(JSON.stringify({ signedIn: false }))');
  const env = { HOME: home, APPLIANCE_CLI: JSON.stringify([process.execPath, cli]) };
  const before = Object.keys(env).map((name) => [name, process.env[name]] as const);
  Object.assign(process.env, env);
  t.after(() => {
    for (const [name, value] of before)
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
  });
  const port = change.port ?? (await freePort());
  const uses: Use[] = [];
  let heard = () => {};
  const it = new BrowserUse({
    ...{ folder: change.folder ?? writePage(t), asks: { yes: async () => false, tell: async () => undefined } },
    ...change,
    port,
    node: PRETEND,
    changed() {
      if (it.use !== uses.at(-1)) uses.push(it.use);
      heard();
    },
  });
  t.after(() => it.stop());
  const until = async (use: Use) => {
    while (it.use !== use) await new Promise<void>((done) => (heard = done));
  };
  return { it, way: thisComputer(port), uses, until };
}
/** What a page is told that comes with this ticket. */
async function says(way: Way, ticket: string) {
  await get(way, `/?open=${ticket}`, goes);
  const page = new Page(way, 4);
  const { nonce } = await page.next('challenge');
  page.send(new Key().hello(nonce, undefined, way.origin, ticket));
  await Promise.race([page.closed, new Promise<void>((done) => page.socket.on('message', () => done()))]);
  const [said] = page.said;
  page.socket.close();
  return said.is === 'end' ? said.why : said.is;
}
const ticketOf = (address: string) => new URL(address).searchParams.get('open')!;
/** The server, as the system knows it. */
const childOf = (it: BrowserUse) => (it as unknown as { child: ChildProcess }).child;

test('it gives an address that lets a browser begin, and takes it back', async (t) => {
  const { it, way, uses, until } = await use(t);
  assert.equal(await it.address(), null, 'before it is used');
  it.turn(true);
  assert.equal(await it.address(), null, 'before it is there');
  await until('on');
  const [one, other] = [await it.address(), await it.address()];
  assert.match(one!, new RegExp(`^${way.origin}/\\?open=[\\w-]{22}$`));
  it.takeBack(one!);
  assert.equal(await says(way, ticketOf(one!)), 'open-from-app');
  assert.equal(await says(way, ticketOf(other!)), 'signin');

  it.turn(false);
  assert.equal(it.use, 'holding');
  assert.equal(await it.address(), null, 'while it is off');
  while ((await get(way, '/'))!.status !== 404);
  await it.stop();
  assert.equal(await get(way, '/'), null, 'the port is let go of');
  assert.deepEqual(uses, ['starting', 'on', 'holding', 'off']);
});

test('it gives none if it is another program that answers, or passes it on', async (t) => {
  const { it, way, until } = await use(t);
  it.turn(true);
  await until('on');
  assert.ok(await it.address());
  const port = await freePort();
  await between(t, '127.0.0.1', port, { host: '127.0.0.1', port: way.port });
  if (hasTwo) await between(t, '::1', port, { host: '::1', port: way.port });
  // As if a browser were sent there.
  (it as unknown as { way: Way }).way = { ...way, port };
  assert.equal(await it.address(), null);
});

test('what the person chose is kept, and off is off even if it can’t be', async (t) => {
  const kept: boolean[] = [];
  let isFull = false;
  const keep = (on: boolean) => {
    if (isFull) throw new Error('the disk is full');
    kept.push(on);
  };
  const { it, until } = await use(t, { keep });
  it.choose(true);
  await until('on');
  it.choose(false);
  assert.deepEqual([kept, it.state().on, it.use], [[true, false], false, 'holding']);
  isFull = true;
  assert.throws(() => it.choose(true), /the disk is full/);
  assert.equal(it.state().on, false);
  it.turn(true);
  assert.throws(() => it.choose(false), /the disk is full/);
  assert.deepEqual([it.state().on, it.use], [false, 'holding']);
});

test('it goes off for the next time too if the server finds the command too old', async (t) => {
  const kept: boolean[] = [];
  const { it, way, until } = await use(t, { keep: (on) => void kept.push(on) });
  it.choose(true);
  await until('on');
  assert.equal(it.state().isTooOld, false);
  childOf(it).emit('message', { ask: 'tooOld', id: 0 });
  const { on, isTooOld } = it.state();
  assert.deepEqual([on, isTooOld, kept, it.use], [false, true, [true, false], 'holding']);
  while ((await get(way, '/'))!.status !== 404) await new Promise((done) => setTimeout(done, 5));
  it.choose(true);
  assert.equal(it.state().isTooOld, false);
});

test('off from the start, it only holds the port', async (t) => {
  const { it, way, until } = await use(t);
  it.turn(false);
  await until('holding');
  assert.equal((await get(way, '/'))!.status, 404);
  it.turn(true);
  assert.ok(await it.address());
});

test('where another program has the port, there is no address, and it is not tried again', async (t) => {
  for (const host of hasTwo ? ['127.0.0.1', '::1'] : ['127.0.0.1']) {
    const port = await freePort();
    const other: Server = createServer((socket) => socket.destroy());
    await once(other.listen({ host, port }), 'listening');
    const { it, uses, until } = await use(t, { port });
    it.turn(true);
    await until('taken');
    assert.equal(await it.address(), null);
    assert.deepEqual([uses, it.problems], [['starting', 'taken'], []], host);
    await new Promise((done) => other.close(done));
    // A person can try again.
    it.turn(true);
    await until('on');
    await it.stop();
  }
});

test('without its page it says why, and is not tried again', async (t) => {
  const { it, uses, until } = await use(t, { folder: join(tmpdir(), 'not-there') });
  it.turn(true);
  await until('failed');
  // One that ends by itself is started again by then.
  await new Promise((done) => setTimeout(done, 1200));
  assert.deepEqual(uses, ['starting', 'failed']);
  assert.match(it.problems.map(({ why }) => why).join(), /files\.json/);
});

test('when an address is lost while it is asked for, it is not given', async (t) => {
  const { it, way, until } = await use(t);
  it.turn(true);
  await until('on');
  const its = it as unknown as { turns: number; takeBack(address: string): void };
  const back: string[] = [];
  const { takeBack } = its;
  its.takeBack = (address) => (back.push(ticketOf(address)), takeBack.call(it, address));
  const asked = it.address();
  const timer = setInterval(() => its.turns++);
  assert.equal(await asked, null);
  clearInterval(timer);
  assert.equal(back.length, 1);
  assert.equal(await says(way, back[0]), 'open-from-app');
});

test('when it ends by itself it is started again, and no address from before is good', async (t) => {
  const { it, way, uses, until } = await use(t);
  it.turn(true);
  await until('on');
  const before = await it.address();
  const { pid } = childOf(it);
  const all: Its[] = [{ browser: 'Chrome', code: 'K7QM-2XTR', since: new Date().toISOString() }];
  const letIn = () => {
    childOf(it).emit('message', { ask: 'guests', id: 0, its: all });
    assert.deepEqual(it.state().guests, all);
  };
  letIn();
  childOf(it).kill('SIGKILL');
  await until('starting');
  assert.deepEqual(it.state().guests, [], 'they went with it');
  assert.equal(await it.address(), null);
  await until('on');
  assert.notEqual(childOf(it).pid, pid);
  assert.deepEqual(uses, ['starting', 'on', 'starting', 'on']);
  assert.equal(await says(way, ticketOf(before!)), 'open-from-app');
  letIn();
  await it.stop();
  assert.deepEqual(it.state().guests, []);
});

test('it ends with the program that started it, however that ends, and a proxy is not in its way', async (t) => {
  const [port, nobody] = [await freePort(), await freePort()];
  const source = `
    import { BrowserUse } from ${JSON.stringify(new URL('../src/browser-use.ts', import.meta.url).href)};
    const it = new BrowserUse({ port: ${port}, folder: ${JSON.stringify(writePage(t))}, asks: {},
      changed: async () => it.use === 'on' && console.log(await it.address()) });
    it.turn(true);`;
  const program = spawn(process.execPath, ['--input-type=module', '-e', source], {
    stdio: ['ignore', 'pipe', 'inherit'],
    env: {
      ...process.env,
      NODE_USE_ENV_PROXY: '1',
      HTTP_PROXY: `http://127.0.0.1:${nobody}`,
      NO_PROXY: '',
      no_proxy: '',
    },
  });
  t.after(() => program.kill('SIGKILL'));
  const [said] = await once(program.stdout, 'data');
  assert.match(String(said), /\?open=/);
  const way = thisComputer(port);
  assert.equal((await get(way, '/'))!.status, 200);
  program.kill('SIGKILL');
  while (await get(way, '/')) await new Promise((done) => setTimeout(done, 20));
});

test('neither a ticket nor the number that it asks for itself with is written down', async (t) => {
  const folder = writePage(t);
  const port = await freePort();
  const its = JSON.stringify({ on: true, port, folder });
  const home = mkdtempSync(join(tmpdir(), 'home-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const program = fileURLToPath(new URL('../bin/serve.mjs', import.meta.url));
  const child = spawn(process.execPath, [...PRETEND, program, its], {
    stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
    env: { ...environment(), HOME: home, APPLIANCE_CLI: '["not-there"]' },
  });
  t.after(() => child.kill('SIGKILL'));
  let out = '';
  for (const stream of [child.stdout!, child.stderr!]) stream.on('data', (some) => (out += some));
  const said: Record<string, unknown>[] = [];
  child.on('message', (message: Record<string, unknown>) => {
    said.push(message);
    if ('ask' in message) child.send({ said: message.id });
  });
  const ask = async (id: number, ask: string, its?: unknown) => {
    child.send({ ask, id, its });
    while (!said.some((one) => one.said === id)) await once(child, 'message');
    return said.find((one) => one.said === id)!.value;
  };
  while (!said.some((one) => one.ask === 'opened')) await once(child, 'message');
  const way = thisComputer(port);
  const ticket = (await ask(1, 'ticket')) as string;
  const unknown = `${'T'.repeat(21)}A`;
  const number = 'N'.repeat(22);
  await ask(2, 'expect', number);
  await get(way, `/here?n=${number}`);
  assert.equal(((await ask(3, 'seen', number)) as unknown[]).length, 1);
  assert.equal(await says(way, ticket), 'signin');
  assert.equal(await says(way, unknown), 'open-from-app');
  child.disconnect();
  await once(child, 'exit');
  while (!/sent to sign in[^]*not opened from Appliance/.test(out)) await once(child.stderr!, 'data');
  for (const secret of [ticket, number, unknown]) assert.ok(!out.includes(secret));
  assert.equal(existsSync(join(home, '.appliance')), false, 'nor is anything else');
});

test('who this computer is signed in as is read from the command', async (t) => {
  const folder = mkdtempSync(join(tmpdir(), 'cli-'));
  t.after(() => rmSync(folder, { recursive: true, force: true }));
  const cli = join(folder, 'cli.mjs');
  const says = (code: string) => (writeFileSync(cli, code), accountOf([process.execPath, cli]));
  const print = (its: unknown) => says(`console.log(${JSON.stringify(JSON.stringify(its))})`);
  const signIn = 'a'.repeat(64);
  assert.deepEqual(await print({ signedIn: true, subject: 'someone', signIn }), { subject: 'someone', signIn });
  for (const its of [{}, { signIn: 1 }, { signIn: '' }])
    await assert.rejects(print({ signedIn: true, subject: 'someone', ...its }), Unsure);
  assert.equal(await print({ signedIn: false }), null);
  assert.equal(await print({ signedIn: false, subject: 'someone' }), null);
  for (const its of [{ signedIn: true }, { signedIn: true, subject: '' }, { subject: 'someone' }, [], 'no', null])
    await assert.rejects(print(its), /did not say who is signed in/);
  await assert.rejects(says('console.log("no")'), /did not say who is signed in/);
  await assert.rejects(says('console.error("no network"); process.exit(1)'), { message: 'no network' });
  await assert.rejects(accountOf(['not-there-at-all']));
  assert.deepEqual(
    await says(
      'console.log(JSON.stringify({ signedIn: true, signIn: "1", subject: process.argv.slice(2).join(" ") }))'
    ),
    { subject: 'account status --json', signIn: '1' }
  );
});
