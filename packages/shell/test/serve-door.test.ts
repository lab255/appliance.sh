import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer, connect, Server, Socket, type ListenOptions } from 'node:net';
import { networkInterfaces } from 'node:os';
import { test, type TestContext } from 'node:test';
import { WebSocket } from 'ws';
import { MAX_MESSAGE, SOCKET, type Call } from '../src/serve/api.ts';
import { headersOf, MOST, MOST_NEW, openDoor, PortTaken } from '../src/serve/door.ts';
import { readFiles } from '../src/serve/files.ts';
import { MAX_UNREAD, type Line, type Welcome } from '../src/serve/socket.ts';
import { PORT, thisComputer, type Way } from '../src/serve/ways.ts';
import { LAST_WORKER } from '../src/serve/worker.ts';
import {
  freePort,
  get,
  hello,
  knock,
  nobody,
  Page,
  send,
  serve,
  writePage,
  type Answer,
  type Listed,
  goes,
} from './serving.ts';
import { words } from '../src/words.ts';

const call: Call = { is: 'call', id: 1, name: 'catalogue.browse', args: {} };

test('the address is this one, as the sign-in returns to it', () => {
  assert.equal(PORT, 43105);
  assert.deepEqual(thisComputer(), {
    name: 'this computer',
    addresses: ['127.0.0.1', '::1'],
    port: 43105,
    host: 'localhost:43105',
    origin: 'http://localhost:43105',
    needsTicket: true,
  });
});

test('the page and its files are handed out', async (t) => {
  const { way } = await serve(t);
  for (const path of ['/', '/signin/return', '/signin/return?code=a&state=b']) {
    const answer = await get(way, path);
    assert.equal(answer?.status, 200, path);
    assert.equal(answer.headers['content-type'], 'text/html; charset=utf-8');
    assert.match(answer.body, /<title>Appliance/);
  }
  const code = await get(way, '/assets/main-1a2b.js');
  assert.equal(code?.headers['content-type'], 'text/javascript; charset=utf-8');
  assert.equal(code.body, 'export {};');
  assert.equal((await get(way, '/assets/core-3c4d.wasm'))?.headers['content-type'], 'application/wasm');

  const head = await get(way, '/', {}, 'HEAD');
  assert.equal(head?.status, 200);
  assert.equal(head.headers['content-length'], '39');
  assert.equal(head.body, '');
});

test('no other path is there, however it is written', async (t) => {
  const { way } = await serve(t);
  const paths = [
    ...['/desktop.html', '/files.json', '/not-listed.txt', '/assets', '/assets/', '/signin', '/signin/return/', SOCKET],
    ...[
      '/../not-listed.txt',
      '/assets/../not-listed.txt',
      '/assets/%2e%2e/not-listed.txt',
      '/%2e%2e/%2e%2e/etc/passwd',
    ],
    ...['//', '//assets/main-1a2b.js', '/assets//main-1a2b.js', '/assets\\main-1a2b.js', '/assets/main-1a2b.js%00'],
    ...['/./', '/%2F', '/ASSETS/main-1a2b.js', '/assets/%6dain-1a2b.js', '/__proto__', '/constructor', '*', '/;/'],
  ];
  for (const path of paths) {
    const answer = await get(way, path);
    assert.equal(answer?.status, 404, path);
    assert.equal(answer.body, '', path);
  }
  assert.notEqual((await get(way, '/assets/main-1a2b.js\0'))?.status, 200);
  for (const method of ['POST', 'PUT', 'DELETE', 'OPTIONS', 'PATCH', 'TRACE']) {
    const answer = await get(way, '/', {}, method);
    assert.equal(answer?.status, 405, method);
    assert.equal(answer.headers.allow, 'GET, HEAD');
    assert.equal(answer.body, '');
  }
});

test('a request for another host gets nothing', async (t) => {
  const { way } = await serve(t);
  const { host, port } = way;
  const others = [
    ...[`127.0.0.1:${port}`, `[::1]:${port}`, 'localhost', `localhost:${port + 1}`, `${host}.`, `localhost.:${port}`],
    ...[`app.localhost:${port}`, 'a.example', '', `${host}, ${host}`, `a@${host}`, `LOCALHOST:${port}`, `${host}/`],
  ];
  const nothing = (answer: Answer | null, what: string) => {
    assert.ok(answer, what);
    assert.notEqual(answer.status, 200, what);
    assert.notEqual(answer.status, 101, what);
    assert.equal(answer.body, '', what);
  };
  for (const other of [...others, null]) {
    nothing(await get(way, '/', { Host: other }), `${other}`);
    nothing(await knock(way, { Host: other }), `${other}, to connect`);
  }
  const twice = `Host: ${host}\r\nHost: ${host}\r\n`;
  nothing(await send(way, `GET / HTTP/1.1\r\n${twice}Connection: close\r\n\r\n`), 'twice');
  nothing(await send(way, `GET / HTTP/1.1\r\nHost: a.example\r\n${twice}Connection: close\r\n\r\n`), 'three times');
  nothing(await send(way, 'GET / HTTP/1.0\r\n\r\n'), 'an old one without');
  nothing(await get(way, `http://${host}/`), 'an absolute request line');
  nothing(await get(way, 'http://a.example/'), 'a request for a proxy');
  const connects = `GET ${SOCKET} HTTP/1.1\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nOrigin: ${way.origin}\r\n`;
  const its = 'Sec-WebSocket-Version: 13\r\nSec-WebSocket-Key: AAAAAAAAAAAAAAAAAAAAAA==\r\n\r\n';
  assert.equal((await send(way, `${connects}Host: ${host}\r\n${its}`))?.status, 101);
  const refused = await send(way, `${connects}${twice}${its}`);
  assert.equal(refused?.status, 421, 'twice, to connect');
  assert.equal(refused.headers.connection, 'close');
  assert.equal(await send(way, `CONNECT ${host} HTTP/1.1\r\nHost: ${host}\r\n\r\n`), null);
});

test('only the page itself can open the connection', async (t) => {
  const { way } = await serve(t);
  const { host, port } = way;
  assert.equal((await knock(way))?.status, 101);
  const others = [
    ...[
      null,
      '',
      'null',
      `http://localhost:${port + 1}`,
      `http://127.0.0.1:${port}`,
      `http://127.0.0.1:${port + 1}`,
      `http://[::1]:${port}`,
      `https://${host}`,
      `${host}`,
    ],
    ...[
      'http://localhost',
      `http://${host}/`,
      `http://${host}.`,
      'https://a.example',
      `http://${host}, http://${host}`,
    ],
    ...[`HTTP://${host}`, `http://a.example/http://${host}`],
  ];
  for (const Origin of others) assert.equal((await knock(way, { Origin }))?.status, 403, String(Origin));
  assert.equal((await knock(way, { origin: way.origin }))?.status, 403, 'twice');

  for (const path of ['/', `${SOCKET}/`, `${SOCKET}?a`, '/api/v2/socket', `//${SOCKET}`, `http://${host}${SOCKET}`])
    assert.equal((await knock(way, {}, path))?.status, 404, path);
  const ways: Record<string, string | null>[] = [
    { Upgrade: 'h2c' },
    { 'Sec-WebSocket-Version': '7' },
    { 'Sec-WebSocket-Version': null },
    { 'Sec-WebSocket-Key': 'short' },
    { 'Sec-WebSocket-Protocol': ',,' },
  ];
  for (const wrong of ways) assert.equal((await knock(way, wrong))?.status, 400, JSON.stringify(wrong));
  assert.equal((await knock(way, {}, SOCKET, 'POST'))?.status, 400);
});

test('one that is gone before it is refused does no harm', async (t) => {
  const { way } = await serve(t);
  const headers = 'Connection: Upgrade\r\nUpgrade: websocket\r\nOrigin: http://a.example';
  const gone = () =>
    new Promise((done) => {
      const socket = connect({ host: '127.0.0.1', port: way.port }).on('error', () => undefined);
      socket.on('close', done);
      socket.write(`GET ${SOCKET} HTTP/1.1\r\nHost: ${way.host}\r\n${headers}\r\n\r\n`, () => socket.resetAndDestroy());
    });
  for (let n = 0; n < 20; n++) await Promise.all(Array.from({ length: 10 }, gone));
  assert.equal((await get(way, '/'))?.status, 200);
});

test('every answer has these headers, and none sets a cookie', async (t) => {
  const { way } = await serve(t);
  const { host } = way;
  const wanted = {
    'content-security-policy':
      "default-src 'none'; script-src 'self' 'wasm-unsafe-eval'; style-src 'self'; img-src 'self'; font-src 'self'; " +
      `connect-src 'self' ws://${host}; frame-src 'none'; worker-src 'none'; ` +
      "frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
    'x-frame-options': 'DENY',
    'referrer-policy': 'no-referrer',
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
    'cross-origin-opener-policy': 'same-origin',
    'cross-origin-resource-policy': 'same-origin',
    'origin-agent-cluster': '?1',
  };
  assert.deepEqual(
    Object.keys(headersOf(way)).map((name) => name.toLowerCase()),
    Object.keys(wanted)
  );
  const answers: [string, number, Promise<Answer | null>][] = [
    ['the page', 200, get(way, '/')],
    ['a file', 200, get(way, '/assets/main-1a2b.js')],
    ['only the head', 200, get(way, '/', {}, 'HEAD')],
    ['no such path', 404, get(way, '/a')],
    ['no such method', 405, get(way, '/', {}, 'POST')],
    ['another host', 421, get(way, '/', { Host: 'a.example' })],
    ['no host', 421, get(way, '/', { Host: null })],
    ['asked to go on', 405, get(way, '/', { Expect: '100-continue', 'Content-Length': '1' }, 'POST')],
    ['expected more', 200, get(way, '/', { Expect: 'a' })],
    ['not a request', 400, send(way, 'hello\r\n\r\n')],
    ['two lengths', 400, get(way, '/', { 'Content-Length': '1', 'Transfer-Encoding': 'chunked' }, 'POST')],
    ['too long', 431, get(way, '/', { Cookie: 'a'.repeat(1200 * 1024) })],
    ['connected', 101, knock(way)],
    ['another origin', 403, knock(way, { Origin: 'null' })],
    ['connects elsewhere', 404, knock(way, {}, '/')],
    ['connects to another host', 421, knock(way, { Host: 'a.example' })],
    ['connects in another way', 400, knock(way, { 'Sec-WebSocket-Version': '7' })],
  ];
  for (const [what, status, asked] of answers) {
    const answer = await asked;
    assert.equal(answer?.status, status, what);
    for (const [name, value] of Object.entries(wanted)) assert.equal(answer.headers[name], value, `${what}: ${name}`);
    assert.ok(!('set-cookie' in answer.headers), what);
    for (const name of Object.keys(answer.headers)) assert.doesNotMatch(name, /^access-control-/, what);
  }
});

test('cookies that others left change nothing', async (t) => {
  const { way } = await serve(t);
  const plain = await get(way, '/');
  const Cookie = `a=${'b'.repeat(1024 * 1024 - 2)}`;
  const full = await get(way, '/', { Cookie });
  delete plain!.headers.date;
  delete full!.headers.date;
  assert.deepEqual(full, plain);
  assert.equal((await knock(way, { Cookie }))?.status, 101);
});

const addresses = Object.values(networkInterfaces()).flatMap((all) => all ?? []);
/** Not every computer has the second address. */
const hasTwo = addresses.some(({ address }) => address === '::1');

test('it is the same at either address that a browser may try', { skip: !hasTwo }, async (t) => {
  const { way } = await serve(t);
  const request = `GET / HTTP/1.1\r\nHost: ${way.host}\r\nConnection: close\r\n\r\n`;
  for (const address of ['127.0.0.1', '::1']) {
    const answer = await send(way, request, address);
    assert.equal(answer?.status, 200, address);
    assert.match(answer.body, /<title>Appliance/);
    const page = new Page(way, address === '::1' ? 6 : 4);
    await page.next('challenge');
    page.socket.close();
  }
});

test('the second address is not needed if this computer does not have it', async (t) => {
  const way = thisComputer(await freePort());
  const files = readFiles(writePage(t));
  const { listen } = Server.prototype;
  t.mock.method(Server.prototype, 'listen', function (this: Server, ...[its, ...rest]: Parameters<typeof listen>) {
    const { host } = its as ListenOptions;
    // Kept for examples, so no computer has it.
    return listen.apply(this, [{ ...(its as ListenOptions), host: host === '::1' ? '2001:db8::1' : host }, ...rest]);
  });
  const door = await openDoor({ way, files, ...nobody });
  assert.equal((await get(way, '/'))?.status, 200);
  await door.close();
  for (const addresses of [['::1'], ['::1', '127.0.0.1']])
    await assert.rejects(openDoor({ way: { ...way, addresses }, files, ...nobody }), { code: 'EADDRNOTAVAIL' });
});

test('it hands out nothing before it has both addresses, and has both or none', async (t) => {
  const way = thisComputer(await freePort());
  const files = readFiles(writePage(t));
  const { listen } = Server.prototype;
  /** What happens at the second one, once the first is there. */
  let second!: (server: Server) => void;
  const reached = new Promise<Server>((resolve) => (second = resolve));
  t.mock.method(Server.prototype, 'listen', function (this: Server, ...its: Parameters<typeof listen>) {
    return (its[0] as { host: string }).host === '::1' ? (second(this), this) : listen.apply(this, its);
  });
  const opened = openDoor({ way, files, ...nobody });
  const server = await reached;
  // Also if something below is not so, or it would be open for good.
  t.after(() => server.listenerCount('error') && server.emit('error', new Error('over')));
  opened.catch(() => undefined);
  const early = connect({ host: '127.0.0.1', port: way.port });
  const said: string[] = [];
  early.on('data', (some) => said.push(String(some))).on('error', () => undefined);
  early.write(`GET / HTTP/1.1\r\nHost: ${way.host}\r\n\r\n`);
  // The browser hears it at once, and can try again.
  await new Promise((closed) => early.on('close', closed));
  assert.deepEqual(said, []);

  // Another program was faster.
  server.emit('error', Object.assign(new Error('in use'), { code: 'EADDRINUSE' }));
  await assert.rejects(opened, PortTaken);
  await assert.rejects(once(connect({ host: '127.0.0.1', port: way.port }), 'connect'));
});

test('it does not start if the second address fails in another way', async (t) => {
  const way = thisComputer(await freePort());
  const files = readFiles(writePage(t));
  const { listen } = Server.prototype;
  t.mock.method(Server.prototype, 'listen', function (this: Server, ...its: Parameters<typeof listen>) {
    if ((its[0] as { host: string }).host !== '::1') return listen.apply(this, its);
    this.emit('error', Object.assign(new Error('not allowed'), { code: 'EACCES' }));
    return this;
  });
  await assert.rejects(openDoor({ way, files, ...nobody }), { code: 'EACCES' });
  await assert.rejects(once(connect({ host: '127.0.0.1', port: way.port }), 'connect'));
});

test('whoever asks for the script of a worker gets one that ends itself, always the same', async (t) => {
  let planted = 0;
  const { way, door } = await serve(t, { planted: () => planted++ });
  const asks = async (path: string, more: Record<string, string> = {}) => {
    const before = planted;
    const answer = await get(way, path, { 'Service-Worker': 'script', ...more });
    assert.equal(answer?.status, 200, path);
    const { headers, body } = answer;
    assert.equal(body, LAST_WORKER);
    assert.equal(headers['content-type'], 'text/javascript; charset=utf-8');
    assert.equal(headers['cache-control'], 'no-store');
    assert.equal(headers['x-content-type-options'], 'nosniff');
    // With the first it could be for more than it was. With the second Firefox keeps it.
    for (const name of ['service-worker-allowed', 'clear-site-data']) assert.ok(!(name in headers), name);
    assert.equal(planted, before + 1, 'and whoever is let in hears of it');
  };
  // Also where there is a file: it could be made to work as one.
  for (const path of ['/worker.js', '/', '/assets/main-1a2b.js', '/a/b?c=d']) await asks(path);
  await asks('/worker.js', { 'User-Agent': 'Firefox/162.0', Referer: `${way.origin}/a` });
  const isOther = async (path: string, its?: string, method?: string) => {
    const answer = await get(way, path, its === undefined ? {} : { 'Service-Worker': its }, method);
    assert.ok(!answer!.body.includes('unregister') && answer!.headers['clear-site-data'] !== '"storage"', path);
    return answer!.status;
  };
  // A browser asks for some paths by itself, and a page of anybody can have it ask for one.
  assert.deepEqual([await isOther('/favicon.ico'), await isOther('/worker.js'), await isOther('/')], [404, 404, 200]);
  // Nor is it enough to look like the browser that asks for a worker.
  for (const [method, its] of [
    ['GET', 'scripts'],
    ['GET', ''],
    ['POST', 'script'],
    ['HEAD', 'script'],
  ])
    await isOther('/', its, method);

  // A page of anybody would do it again and again, if it was let.
  const preflight = {
    Origin: 'https://a.example',
    'Access-Control-Request-Method': 'GET',
    'Access-Control-Request-Headers': 'service-worker',
  };
  for (const on of [true, false]) {
    door.turn(on);
    for (const path of ['/', '/worker.js', SOCKET]) {
      const headers = Object.keys((await get(way, path, preflight, 'OPTIONS'))!.headers);
      assert.ok(!headers.some((name) => /^access-control-|^clear-site-data$/.test(name)), `${path}: ${headers}`);
    }
  }
  assert.equal(planted, 5);
  // It is off now.
  await asks('/worker.js');
});

test('what a browser has from before goes when it is opened from Appliance, or comes from the sign-in', async (t) => {
  const { way, door } = await serve(t);
  const clears = async (path: string) => (await get(way, path))!.headers['clear-site-data'];
  // Not what it keeps for the page: its key is there.
  for (const path of [`/?open=${'a'.repeat(22)}`, '/?open=', '/signin/return', '/signin/return?code=a&state=b'])
    assert.equal(await clears(path), '"cache"', path);
  for (const path of ['/', '/?', '/?a&open=b', '/?opened=a', '/?a?open=b', '/assets/main-1a2b.js?open=a', '/a?open=a'])
    assert.equal(await clears(path), undefined, path);
  door.turn(false);
  assert.equal(await clears('/?open=a'), undefined);
});

test('a ticket is delivered only if the browser itself goes to its page', async (t) => {
  const delivered: string[] = [];
  const { way, door } = await serve(t, { delivered: (ticket) => void delivered.push(ticket) });
  const ticket = 'a'.repeat(22);
  const asks = async (change: Record<string, string>, path = `/?open=${ticket}`, method?: string) => {
    await get(way, path, { ...goes, ...change }, method);
    return delivered.splice(0);
  };
  assert.deepEqual(await asks({}), [ticket]);
  // As workers pass it on in Chrome and in Firefox, and as a browser asks ahead for one.
  const others: Record<string, string>[] = [
    { 'Sec-Fetch-Dest': 'empty' },
    { 'Sec-Fetch-Mode': 'same-origin', 'Sec-Fetch-Dest': 'empty' },
    { 'Sec-Fetch-Mode': 'cors' },
    { 'Service-Worker-Navigation-Preload': 'true' },
    { 'Sec-Fetch-Dest': 'iframe' },
    { 'Service-Worker': 'script' },
  ];
  for (const change of others) assert.deepEqual(await asks(change), [], JSON.stringify(change));
  assert.deepEqual(await asks({}, undefined, 'HEAD'), []);
  for (const path of [
    '/',
    `/?a&open=${ticket}`,
    `/signin/return?open=${ticket}`,
    `/assets/main-1a2b.js?open=${ticket}`,
  ])
    assert.deepEqual(await asks({}, path), [], path);
  door.turn(false);
  assert.deepEqual(await asks({}), []);
});

test('a browser that does not say what it asks for is told that it is too old', async (t) => {
  const { way } = await serve(t);
  const body = async (path: string, change: Record<string, string> = {}) => (await get(way, path, change))!.body;
  const old = await body('/?open=a');
  assert.ok(old.includes(words.remote.tooOld) && !old.includes('<script'));
  // Some said the one before the other.
  assert.equal(await body('/?open=a', { 'Sec-Fetch-Mode': 'navigate' }), old);
  assert.notEqual(await body('/?open=a', goes), old);
  assert.notEqual(await body('/'), old);
});

/** A connection that says nothing, once it is there, and whether it is still open a little later. */
async function silent(way: Way, host: string) {
  const socket = connect({ host, port: way.port }).on('error', () => undefined);
  await once(socket, 'connect');
  const closed = once(socket, 'close').then(() => false);
  return { socket, isOpen: () => Promise.race([closed, new Promise((done) => setTimeout(() => done(true), 100))]) };
}

test('so many connections can be open and no more, at both addresses together', async (t) => {
  const { way } = await serve(t);
  const hosts = hasTwo ? way.addresses : ['127.0.0.1'];
  const all: Awaited<ReturnType<typeof silent>>[] = [];
  for (let n = 0; n < MOST; n++) all.push(await silent(way, hosts[n % hosts.length]));
  t.after(() => all.forEach(({ socket }) => socket.destroy()));
  for (const host of hosts) assert.equal(await (await silent(way, host)).isOpen(), false, host);
  assert.deepEqual(await Promise.all(all.map((one) => one.isOpen())), Array(MOST).fill(true), 'the others stay');
  all[0].socket.destroy();
  await new Promise((done) => setTimeout(done, 50));
  assert.equal((await get(way, '/'))?.status, 200);
});

test('whoever holds them all and does no more with them keeps nobody out for long', async (t) => {
  const holds = async (name: string, method = '', headers = '', again = '') => {
    const { way } = await serve(t, { requestWithin: 400 });
    const page = new Page(way);
    await page.next('challenge');
    page.send(hello);
    const sockets = Array.from({ length: MOST }, () => connect({ host: '127.0.0.1', port: way.port }));
    t.after(() => sockets.forEach((socket) => socket.destroy()));
    const first = method && `${method} / HTTP/1.1\r\nHost: ${way.host}\r\n${headers}`;
    for (const socket of sockets) socket.on('error', () => undefined).write(first);
    const timer = setInterval(() => again && sockets.forEach((one) => one.writable && one.write(again)), 20);
    t.after(() => clearInterval(timer));
    assert.equal(await get(way, '/a'), null, `${name}: all are held`);
    const until = Date.now() + 20_000;
    while (Date.now() < until && !(await get(way, '/a'))) await new Promise((done) => setTimeout(done, 50));
    assert.equal((await get(way, '/a'))?.status, 404, name);
    assert.equal(page.socket.readyState, WebSocket.OPEN, `${name}: a page that is connected stays`);
  };
  await Promise.all([
    holds('nothing'),
    holds('headers without an end', 'GET', '', 'a: b\r\n'),
    holds('a request without an end', 'POST', 'Content-Length: 999999\r\n\r\n', 'a'),
  ]);
});

// Windows can take all of an answer at once. Then it is Node that ends the connection, after some seconds without use.
test('an answer that nobody reads is given up', { skip: process.platform === 'win32' }, async (t) => {
  const body = Buffer.alloc(16 * 1024 * 1024);
  const files = { build: 'build-1', at: new Map([['/', { type: 'application/wasm', body }]]) };
  const { way } = await serve(t, { files, requestWithin: 100 });
  // One only: what is not read takes room that all programs on this computer share.
  const socket = connect({ host: '127.0.0.1', port: way.port }).on('error', () => undefined);
  t.after(() => socket.destroy());
  socket.write(`GET / HTTP/1.1\r\nHost: ${way.host}\r\n\r\n`);
  await new Promise((done) => setTimeout(done, 1500));
  let got = 0;
  socket.on('data', (some) => (got += some.length));
  await new Promise((closed) => socket.on('close', closed));
  assert.ok(got < body.length, `${got} bytes came`);
});

test('only a few of them can be for a page that has not said hello', async (t) => {
  const { way } = await serve(t);
  const pages = Array.from({ length: MOST_NEW }, () => new Page(way));
  t.after(() => pages.forEach(({ socket }) => socket.terminate()));
  for (const page of pages) await page.next('challenge');
  const refused = async () => assert.equal(await knock(way), null);
  await refused();
  assert.equal((await get(way, '/'))?.status, 200, 'the page itself still comes');
  // One that did is not counted, and neither is one that went.
  const comes = async () => {
    const until = Date.now() + 20_000;
    // The server can hear a moment later that one went.
    for (;;) {
      const page = new Page(way);
      const is = await page.next('challenge').catch(() => null);
      if (is) return pages.push(page);
      assert.ok(Date.now() < until, 'no room');
      await new Promise((done) => setTimeout(done, 20));
    }
  };
  pages[0].send(hello);
  await comes();
  await refused();
  pages[1].socket.close();
  await comes();
  await refused();
});

test('turned off, it holds the port and nothing is there', async (t) => {
  const { way, door } = await serve(t, { on: false });
  const isOff = async () => {
    for (const path of ['/', '/signin/return', '/assets/main-1a2b.js', '/a']) {
      const answer = await get(way, path);
      assert.equal(answer?.status, 404, path);
      assert.equal(answer.headers['x-frame-options'], 'DENY');
      assert.equal(answer.body, '');
    }
    assert.equal((await knock(way))?.status, 404);
    await assert.rejects(openDoor({ way, files: readFiles(writePage(t)), ...nobody }), PortTaken);
  };
  await isOff();
  door.turn(true);
  assert.equal((await get(way, '/'))?.status, 200);
  const page = new Page(way);
  await page.next('challenge');
  door.turn(false);
  assert.equal((await page.next('end')).why, 'off');
  assert.equal(await page.closed, 1000);
  await isOff();
});

test('where Appliance asks for itself gets what any unknown path gets, and is noted for Appliance only', async (t) => {
  for (const on of [true, false]) {
    const { way, door } = await serve(t, { on });
    const number = 'A'.repeat(22);
    const asks = (path: string) =>
      new Promise<[from: number, said: string]>((done, failed) => {
        const socket = connect({ host: '127.0.0.1', port: way.port });
        const said: string[] = [];
        let from = 0;
        socket.on('connect', () => {
          from = socket.localPort!;
          socket.write(`GET ${path} HTTP/1.1\r\nHost: ${way.host}\r\nConnection: close\r\n\r\n`);
        });
        socket.on('data', (some) => said.push(String(some))).on('error', failed);
        socket.on('close', () => done([from, said.join('').replace(/^Date: .*$/m, '')]));
      });
    const [, unknown] = await asks('/unknown?n=1');
    assert.match(unknown, /^HTTP\/1\.1 404 /);
    assert.equal((await asks(`/here?n=${number}`))[1], unknown);
    assert.deepEqual(door.seen(number), [], 'not expected');

    door.expect(number);
    const [from, said] = await asks(`/here?n=${number}`);
    assert.equal(said, unknown);
    for (const other of [`/here?n=${'B'.repeat(22)}`, '/here', '/here?', `/here/?n=${number}`, `/other?n=${number}`])
      assert.equal((await asks(other))[1], unknown, other);
    assert.deepEqual(door.seen(number), [{ address: '127.0.0.1', from }]);
    assert.deepEqual(door.seen(number), [], 'once');
  }
});

test('it is looked out for only a few seconds', async (t) => {
  const { way, door } = await serve(t);
  t.mock.timers.enable({ apis: ['setTimeout'] });
  door.expect('A');
  t.mock.timers.tick(5000);
  t.mock.timers.reset();
  await get(way, '/here?n=A');
  assert.deepEqual(door.seen('A'), []);
});

test('it takes exactly these addresses, for itself alone', async (t) => {
  const asked: unknown[] = [];
  const { listen } = Server.prototype;
  t.mock.method(Server.prototype, 'listen', function (this: Server, ...its: Parameters<typeof listen>) {
    if (typeof its[0] === 'object') asked.push(its[0]);
    return listen.apply(this, its);
  });
  const way = thisComputer(await freePort());
  asked.length = 0;
  const { door } = await serve(t, { way });
  const { port } = way;
  assert.deepEqual(
    asked,
    way.addresses.map((host) => ({ host, port, exclusive: true }))
  );
  assert.deepEqual(door.has, hasTwo ? way.addresses : ['127.0.0.1']);
  // Not even one that would share it.
  const other = createServer();
  await assert.rejects(once(other.listen({ host: '127.0.0.1', port, reusePort: true }), 'listening'), {
    code: /EADDRINUSE|ENOTSUP/,
  });
});

test('if it loses an address by itself, that is said', async (t) => {
  const servers: Server[] = [];
  const { listen } = Server.prototype;
  t.mock.method(Server.prototype, 'listen', function (this: Server, ...its: Parameters<typeof listen>) {
    servers.push(this);
    return listen.apply(this, its);
  });
  const way = thisComputer(await freePort());
  servers.length = 0;
  let lost = 0;
  const errors: unknown[] = [];
  const broke = (error: unknown) => void errors.push(error);
  const { door } = await serve(t, { way, broke, lost: () => void lost++ });
  servers[0].emit('error', new Error('no more files'));
  assert.deepEqual([lost, errors.length, door.has.includes('127.0.0.1')], [1, 1, true]);
  await new Promise((done) => servers[0].close(done));
  assert.deepEqual([lost, door.has.includes('127.0.0.1')], [2, false]);
  await door.close();
  assert.equal(lost, 2, 'not when it is closed');
});

test('it does not start on a port that is taken', async (t) => {
  const files = readFiles(writePage(t));
  const all: ListenOptions[] = [{ host: '127.0.0.1' }, { host: '0.0.0.0' }];
  if (hasTwo) all.push({ host: '::1' }, { host: '::' }, { host: '::', ipv6Only: true });
  for (const its of all) {
    const what = JSON.stringify(its);
    const way = thisComputer(await freePort());
    const other = createServer((socket) => socket.on('error', () => undefined).end('another program'));
    t.after(() => other.close());
    other.listen({ ...its, port: way.port });
    await once(other, 'listening');
    const listening = () => process.getActiveResourcesInfo().filter((one) => one === 'TCPServerWrap').length;
    const before = listening();
    await assert.rejects(openDoor({ way, files, ...nobody }), PortTaken, what);
    // Nor on any other instead, and the one that has it goes on.
    assert.ok(listening() <= before, what);
    await new Promise((done) => other.close(done));
    await (await openDoor({ way, files, ...nobody })).close();
  }
});

test('a port that does not answer whether it is taken is', async (t) => {
  const way = thisComputer(await freePort());
  t.mock.method(Socket.prototype, 'connect', function (this: Socket) {
    return this;
  });
  await assert.rejects(openDoor({ way, files: readFiles(writePage(t)), ...nobody }), PortTaken);
});

test('of two that start at once, one has the port', async (t) => {
  const way = thisComputer(await freePort());
  const files = readFiles(writePage(t));
  const two = [1, 2].map(() => openDoor({ way, files, ...nobody }));
  const [one, other] = (await Promise.allSettled(two)).sort((a, b) => a.status.localeCompare(b.status));
  assert.ok(one.status === 'fulfilled' && other.status === 'rejected');
  assert.ok(other.reason instanceof PortTaken);
  await one.value.close();
});

test('no other computer reaches it', async (t) => {
  const { way } = await serve(t);
  const reaches = (host: string) =>
    new Promise<boolean>((resolve) => {
      const socket = connect({ host, port: way.port, timeout: 1000 });
      const done = (is: boolean) => (socket.destroy(), resolve(is));
      socket
        .on('connect', () => done(true))
        .on('error', () => done(false))
        .on('timeout', () => done(false));
    });
  assert.ok(await reaches('127.0.0.1'));
  for (const { address, scopeid } of addresses)
    if (!way.addresses.includes(address) && !scopeid)
      assert.ok(!(await reaches(address)), 'an address of this computer');
});

test('a file that is not the one that was listed stops it', async (t) => {
  assert.equal(readFiles(writePage(t)).build, 'build-1');
  assert.deepEqual([...readFiles(writePage(t)).at.keys()].sort(), [
    '/',
    '/assets/core-3c4d.wasm',
    '/assets/main-1a2b.js',
    '/signin/return',
  ]);
  const [HTML, sha256] = ['text/html; charset=utf-8', '0'.repeat(64)];
  const with1 = (change: object) => (files: Listed[]) => files.map((f, n) => (n === 1 ? { ...f, ...change } : f));
  const wrong: [string, (files: Listed[]) => unknown, RegExp][] = [
    ['another file', with1({ sha256 }), /not the file it was/],
    ['one that is not there', with1({ path: 'assets/gone.js' }), /ENOENT/],
    ['outside the folder', with1({ path: '../a.js' }), /not a list/],
    ['outside, by way of it', with1({ path: 'assets/../../a.js' }), /not a list/],
    ['another folder', with1({ path: 'not-listed.txt' }), /not a list/],
    ['a second page', with1({ type: HTML }), /not to be/],
    ['another type', with1({ type: 'text/plain' }), /not a list/],
    ['a page that is none', (all) => all.map((f) => ({ ...f, type: 'image/png' })), /not to be/],
    ['no page', (files) => files.slice(1), /not listed/],
    ['one twice', (files) => [...files, files[1]], /twice/],
    ['no list', () => ({}), /not a list/],
  ];
  for (const [what, change, why] of wrong) assert.throws(() => readFiles(writePage(t, change)), why, what);
});

test('each connection starts with its own number', async (t) => {
  const heard: unknown[] = [];
  const { way } = await serve(t, {
    welcome: (said, nonce, line) => {
      heard.push([said, nonce]);
      return { call: (id) => line.send({ is: 'result', id, value: null }), gone: () => heard.push('gone') };
    },
  });
  const [one, two] = [new Page(way), new Page(way)];
  const { nonce, ...rest } = await one.next('challenge');
  assert.deepEqual(rest, { is: 'challenge', api: 1, build: 'build-1' });
  assert.equal(Buffer.from(nonce, 'base64url').length, 32);
  assert.notEqual((await two.next('challenge')).nonce, nonce);

  one.send(hello);
  one.send(call);
  assert.deepEqual(await one.next('result'), { is: 'result', id: 1, value: null });
  assert.deepEqual(heard, [[hello, nonce]]);
  assert.equal(one.socket.extensions, '', 'nothing is compressed');
  one.socket.close();
  await one.closed;
  while (heard.length < 2) await new Promise((done) => setTimeout(done, 5));
  assert.deepEqual(heard.slice(1), ['gone']);
});

test('a page that does not start with hello is closed', async (t) => {
  const heard: string[] = [];
  const { way } = await serve(t, {
    welcome: () => (heard.push('hello'), { call: () => heard.push('call'), gone() {} }),
    helloWithin: 300,
  });
  const says = async (...messages: (string | Buffer)[]) => {
    const page = new Page(way);
    await page.next('challenge');
    for (const message of messages) page.socket.send(message);
    const code = await page.closed;
    assert.deepEqual(page.said, []);
    return [code, heard.splice(0)];
  };
  const [first, asks] = [JSON.stringify(hello), JSON.stringify(call)];
  assert.deepEqual(await says(), [1000, []], 'says nothing');
  assert.deepEqual(await says(asks), [1000, []], 'asks at once');
  for (const wrong of ['', '{}', 'null', '[', JSON.stringify({ ...hello, more: 1 }), Buffer.from(first)])
    assert.deepEqual(await says(wrong, first, asks), [1000, []], String(wrong));
  // Later too: this is no page of ours.
  assert.deepEqual(await says(first, first, asks), [1000, ['hello']], 'says hello twice');
  assert.deepEqual(await says(first, '{}', asks), [1000, ['hello']], 'says something else');
  const stale = JSON.stringify({ ...hello, build: 'build-2' });
  assert.deepEqual(await says(first, stale, asks), [1000, ['hello']], 'says it is of another build now');
  assert.deepEqual(await says(first, asks, Buffer.from(asks), asks), [1000, ['hello', 'call']], 'in bytes');
});

test('a page that says hello in time stays', async (t) => {
  const { way } = await serve(t, { helloWithin: 200 });
  const page = new Page(way);
  await page.next('challenge');
  page.send(hello);
  await new Promise((done) => setTimeout(done, 500));
  assert.equal(page.socket.readyState, WebSocket.OPEN);
});

test('a page of another build is told so, whatever else it says', async (t) => {
  const { way } = await serve(t, { welcome: () => assert.fail('it was let in') });
  for (const other of [
    { ...hello, build: 'build-2' },
    { ...hello, api: 2 },
    { is: 'hello', api: 2, more: [] },
  ]) {
    const page = new Page(way);
    page.said.push(await page.next('challenge'));
    page.said.length = 0;
    page.send(other);
    assert.deepEqual(await page.next('end'), { is: 'end', why: 'stale' });
    assert.equal(await page.closed, 1000);
  }
});

test('a call is looked at before it is passed on', async (t) => {
  const got: unknown[] = [];
  const { way } = await serve(t, { welcome: () => ({ call: (...its) => got.push(its), gone() {} }) });
  const page = new Page(way);
  await page.next('challenge');
  page.send(hello);
  const deep = `${'['.repeat(30_000)}${']'.repeat(30_000)}`;
  page.send(call);
  page.socket.send(JSON.stringify({ ...call, id: 2 }).replace('{}', deep));
  page.socket.send(JSON.stringify({ ...call, id: 3, name: 'shell' }).replace('{}', deep));
  while (got.length < 3) await new Promise((done) => setTimeout(done, 5));
  assert.deepEqual(got, [
    [1, { name: call.name, args: {} }],
    [2, 'bad-request'],
    [3, 'not-allowed'],
  ]);
});

test('what goes wrong for one page ends its connection, and nothing else', async (t) => {
  const errors: unknown[] = [];
  const oops = (what: string) => () => {
    throw new Error(what);
  };
  const visit: ReturnType<Welcome> = { call: oops('call'), gone: oops('gone') };
  let welcome: Welcome = () => visit;
  const servers: Server[] = [];
  const { listen } = Server.prototype;
  const listens = t.mock.method(Server.prototype, 'listen', function (this: Server, ...its: Parameters<typeof listen>) {
    servers.push(this);
    return listen.apply(this, its);
  });
  const { way } = await serve(t, {
    welcome: (...its) => welcome(...its),
    planted: oops('planted'),
    broke: (error) => errors.push((error as Error).message),
  });
  listens.mock.restore();
  const comes = async (...messages: unknown[]) => {
    const page = new Page(way);
    await page.next('challenge');
    for (const message of messages) page.send(message);
    return page;
  };
  const other = await comes();
  assert.equal(await (await comes(hello, call, call)).closed, 1000);
  while (errors.length < 2) await new Promise((done) => setTimeout(done, 5));
  assert.deepEqual(errors.splice(0), ['call', 'gone']);
  welcome = oops('welcome');
  assert.equal(await (await comes(hello, hello)).closed, 1000);
  assert.deepEqual(errors.splice(0), ['welcome']);

  const planted = await get(way, '/a', { 'Service-Worker': 'script' });
  assert.equal(planted?.body, LAST_WORKER);
  assert.deepEqual(errors.splice(0), ['planted']);
  // As when the computer has no room for one more connection.
  for (const n of [1, 2]) servers.at(-1)!.emit('error', new Error(`accept ${n}`));
  assert.deepEqual(errors, ['accept 1', 'accept 2']);
  assert.equal(other.socket.readyState, WebSocket.OPEN);
  assert.equal((await get(way, '/'))?.status, 200);
});

test('nor does it end anything else if the app cannot be told', async (t) => {
  const { way } = await serve(t, {
    welcome() {
      throw new Error('no visit');
    },
    broke() {
      throw new Error('no window');
    },
  });
  const other = new Page(way);
  await other.next('challenge');
  const page = new Page(way);
  await page.next('challenge');
  page.send(hello);
  assert.equal(await page.closed, 1000);
  assert.equal(other.socket.readyState, WebSocket.OPEN);
  assert.equal((await get(way, '/'))?.status, 200);
});

/** A page, and the wire that it reads from. */
async function wired(t: TestContext, way: Way) {
  const page = new Page(way);
  t.after(() => page.socket.terminate());
  await page.next('challenge');
  return Object.assign(page, { wire: (page.socket as unknown as { _socket: Socket })._socket });
}
/** Wait until this is so, or not for ever. */
async function until(is: () => unknown) {
  const end = Date.now() + 20_000;
  while (!is() && Date.now() < end) await new Promise((done) => setTimeout(done, 5));
  assert.ok(is());
}
const big = (id: number, size: number) => ({ is: 'result', id, value: 'a'.repeat(size) }) as const;
/** Windows takes two writes of any size before one has to wait here, and what is sent at once can be one write. */
async function fill(line: Line) {
  for (const id of [1, 2, 3, 4]) {
    line.send(big(id, 1.5 * MAX_UNREAD));
    await new Promise((done) => setTimeout(done, 20));
  }
}

test('a page that reads gets all of it, however much is sent at once, and is cut off once it stops', async (t) => {
  let its!: Line;
  const heard: number[] = [];
  let gone = 0;
  const { way } = await serve(t, {
    welcome: (_hello, _nonce, line) => ((its = line), { call: (id) => heard.push(id), gone: () => gone++ }),
    requestWithin: 1000,
  });
  const page = await wired(t, way);
  page.send(hello);
  await until(() => its);
  const sizes = [...Array(6).fill(900 * 1024), MAX_UNREAD + 1, 2 * MAX_UNREAD];
  sizes.forEach((size, id) => its.send(big(id, size)));
  await until(() => page.said.length === sizes.length);
  assert.deepEqual(
    page.said.map((one) => 'value' in one && (one.value as string).length),
    sizes
  );
  await new Promise((done) => setTimeout(done, 1500));
  page.send(call);
  await until(() => heard.length);
  assert.equal(gone, 0);

  page.wire.pause();
  await fill(its);
  await until(() => gone);
});

test('a page that does not read is not heard until it does', async (t) => {
  let its!: Line;
  const heard: number[] = [];
  // It has all the time that a real one has: a busy computer can make a short one pass before it reads again.
  const { way } = await serve(t, {
    welcome: (_hello, _nonce, line) => ((its = line), { call: (id) => heard.push(id), gone() {} }),
  });
  const page = await wired(t, way);
  page.send(hello);
  await until(() => its);
  page.wire.pause();
  await fill(its);
  page.send(call);
  await new Promise((done) => setTimeout(done, 200));
  assert.deepEqual(heard, [], 'or it could ask for more and more');
  page.wire.resume();
  await until(() => heard.length);
  assert.equal(page.socket.readyState, WebSocket.OPEN);
});

test('a page that goes on not reading is cut off', async (t) => {
  let its!: Line;
  let gone = 0;
  const { way } = await serve(t, {
    welcome: (_hello, _nonce, line) => ((its = line), { call() {}, gone: () => gone++ }),
    requestWithin: 600,
  });
  const page = await wired(t, way);
  page.send(hello);
  await until(() => its);
  page.wire.pause();
  await fill(its);
  await until(() => gone);
});

test('only a page that takes nothing is cut off, whatever else is sent to it', async (t) => {
  const lines: Line[] = [];
  let gone = 0;
  const { way } = await serve(t, {
    welcome: (_hello, _nonce, line) => (lines.push(line), { call() {}, gone: () => gone++ }),
    requestWithin: 2000,
  });
  const slow = await wired(t, way);
  slow.send(hello);
  await until(() => lines.length === 1);
  slow.wire.pause();
  slow.socket.on('message', () => slow.wire.pause());
  lines[0].send(big(0, 2 * MAX_UNREAD));
  // It takes one of them in each half of the time that it has, and there is always one more.
  for (let n = 1; n <= 4; n++) {
    lines[0].send(big(n, 2 * MAX_UNREAD));
    await new Promise((done) => setTimeout(done, 1000));
    slow.wire.resume();
    await until(() => slow.said.length >= n);
  }
  assert.equal(gone, 0);
  slow.socket.terminate();
  await until(() => gone === 1);

  const deaf = await wired(t, way);
  deaf.send(hello);
  await until(() => lines.length === 2);
  deaf.wire.pause();
  await fill(lines[1]);
  const more = setInterval(() => lines[1].send(big(9, 1)), 50);
  t.after(() => clearInterval(more));
  await until(() => gone === 2);
});

test('a page that does not close is cut off', async (t) => {
  const { way } = await serve(t, { helloWithin: 200 });
  // All there can be before their hello. None of them answers that it is over.
  for (let n = 0; n < MOST_NEW; n++) (await wired(t, way)).wire.pause();
  assert.equal(await knock(way), null);
  const end = Date.now() + 20_000;
  let back = await knock(way);
  while (!back && Date.now() < end) {
    await new Promise((done) => setTimeout(done, 50));
    back = await knock(way);
  }
  assert.equal(back?.status, 101);
});

test('a message can only be so long', async (t) => {
  const got: number[] = [];
  const { way } = await serve(t, {
    welcome: () => ({ call: (id) => got.push(id), gone() {} }),
  });
  const page = new Page(way);
  await page.next('challenge');
  page.send(hello);
  const room = MAX_MESSAGE - JSON.stringify({ ...call, args: '' }).length;
  page.send({ ...call, args: 'a'.repeat(room) });
  page.send({ ...call, id: 2, args: 'a'.repeat(room + 1) });
  assert.equal(await page.closed, 1009);
  assert.deepEqual(got, [1]);
});

test('after the end nothing more is said or heard', async (t) => {
  let its: Line;
  const heard: string[] = [];
  const { way } = await serve(t, {
    welcome: (_hello, _nonce, line) => {
      its = line;
      return { call: () => heard.push('call'), gone: () => heard.push('gone') };
    },
  });
  const page = new Page(way);
  await page.next('challenge');
  page.send(hello);
  page.send(call);
  while (!heard.length) await new Promise((done) => setTimeout(done, 5));
  its!.end('idle');
  its!.end('ended');
  its!.send({ is: 'signin', url: 'https://a.example/', state: hello.key.x });
  page.send(call);
  assert.equal(await page.closed, 1000);
  assert.deepEqual(page.said, [{ is: 'end', why: 'idle' }]);
  while (heard.length < 2) await new Promise((done) => setTimeout(done, 5));
  assert.deepEqual(heard, ['call', 'gone']);
});

test('closed, it says so to every page and leaves the port', async (t) => {
  const { way, door } = await serve(t);
  const pages = [new Page(way), new Page(way)];
  for (const page of pages) await page.next('challenge');
  pages[1].send(hello);
  // One that has not asked for anything yet, and one that never answers.
  const idle = connect({ host: way.addresses[0], port: way.port });
  await once(idle, 'connect');
  await new Promise((done) => setTimeout(done, 50));
  idle.on('error', () => undefined);
  const deaf = new Page(way);
  await deaf.next('challenge');
  (deaf.socket as unknown as { _socket: { pause(): void } })._socket.pause();

  const began = performance.now();
  await door.close();
  assert.ok(performance.now() - began < 3000);
  for (const page of pages) {
    assert.deepEqual(await page.next('end').catch(() => page.said), { is: 'end', why: 'off' });
    assert.equal(await page.closed, 1000);
  }
  await assert.rejects(once(connect({ host: way.addresses[0], port: way.port }), 'connect'));
  await (await openDoor({ way, files: readFiles(writePage(t)), ...nobody })).close();
});
