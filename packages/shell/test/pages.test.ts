// Pages of a server inside an appliance, through the relay and the proxy.
// The stand-in's machine is this computer, so its localhost is ours.

import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { createServer, request, type IncomingMessage, type Server } from 'node:http';
import { connect, createServer as createSocket, type AddressInfo } from 'node:net';
import { networkInterfaces, tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { DesktopHost } from '../src/desktop-host.ts';
import { direct, Injector, Page, published } from '../src/desktop-pages.ts';
import type { PageComments } from '../src/host.ts';
import { newBoard, type Note, type Spot } from '../src/model.ts';
import { REFERENCE, systemOf, type Marks } from '../src/tokens.ts';

const cli = [process.execPath, fileURLToPath(new URL('./appliance-stand-in.mjs', import.meta.url))];
const MAC = systemOf(navigator.platform) === 'mac';
const BIG = 'é'.repeat(300_000);
let home: string;
let host: DesktopHost;
let app: Server;
let at: string;
let page: string;
let heard: IncomingMessage['headers'];

const kept: { text: string; spot: Spot }[] = [];
let tell: (notes: Note[]) => void = () => undefined;
let watching = 0;
let marks: Marks = {};
const comments: PageComments = {
  add: async (text, spot) => kept.push({ text, spot }) > 0,
  watch(heard) {
    watching += 1;
    tell = heard;
    heard([]);
    return () => void (watching -= 1);
  },
};
const post = (body: string, headers: Record<string, string> = {}) =>
  fetch(new URL('/.appliance/comments', page), {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin: new URL(page).origin, ...headers },
    body,
  }).then((r) => r.status);
const SPOT: Spot = { page: '/', element: '#buy', shows: '<button id="buy">Buy' };

before(async () => {
  app = createServer((from, to) => {
    heard = from.headers;
    if (from.url === '/moved') return void to.writeHead(302, { location: `http://${from.headers.host}/there` }).end();
    if (from.url === '/big') return void to.writeHead(200, { 'content-type': 'text/plain' }).end(BIG);
    if (from.url === '/echo') return void from.pipe(to);
    to.writeHead(200, { 'content-type': 'text/html', 'content-security-policy': "script-src 'nonce-abc'" });
    to.write('<!doctype html><html><he');
    setTimeout(() => to.end('ad lang="en"><title>Shop</title></head><body>£3</body></html>'), 20);
  });
  app.on('upgrade', (from, socket) => {
    const accept = createHash('sha1').update(
      `${from.headers['sec-websocket-key']}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`
    );
    socket.write(
      `HTTP/1.1 101 Switching Protocols\r\nupgrade: websocket\r\nconnection: Upgrade\r\nsec-websocket-accept: ${accept.digest('base64')}\r\n\r\n`
    );
    socket.write(Buffer.from([0x81, 2, 0x68, 0x69]));
  });
  await new Promise<void>((resolve) => app.listen(0, '127.0.0.1', resolve));
  at = `http://localhost:${(app.address() as AddressInfo).port}`;
  home = await realpath(await mkdtemp(join(tmpdir(), 'appliance-shell-pages-')));
  process.env.HOME = process.env.USERPROFILE = home;
  host = new DesktopHost({ cli, home, marks: () => marks });
  await host.change('shop', () => newBoard('Corner Shop'));
  await new Promise<void>((resolve) =>
    host.start('shop', { write: () => undefined, status: (s) => s.is === 'done' && resolve() })
  );
  page = await host.page('shop', 'site', `${at}/start?a=1`, comments);
});
after(async () => {
  host.close();
  app.closeAllConnections();
  app.close();
  // Windows keeps a folder until the shell in it has ended, soon after this. If it never does, this fails.
  await rm(home, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
});

test('a page comes from inside the appliance, with our script first in its head', async () => {
  assert.equal(new URL(page).pathname + new URL(page).search, '/start?a=1');
  const text = await (await fetch(page, { headers: { accept: 'text/html' } })).text();
  assert.equal(
    text,
    '<!doctype html><html><head lang="en"><script src="/.appliance/comments.js" nonce="abc"></script><title>Shop</title></head><body>£3</body></html>'
  );
  assert.equal(`http://${heard.host}`, at);
  const script = await (await fetch(new URL('/.appliance/comments.js', page))).text();
  // It stands alone: what it needs is in it.
  assert.doesNotThrow(() => new Function(script));
});

test('the marks in a page are as blue as the ones on its card, also after another accent is chosen', async () => {
  const drawn = async () => {
    const script = await (await fetch(new URL('/.appliance/comments.js', page))).text();
    return ['mark', 'on-mark'].map((role) => new Set(script.match(new RegExp(`--alu-${role}:#[\\da-f]+`, 'g'))));
  };
  // Windows as it comes, then an accent of the person's own.
  const accents: Marks[] = [
    { mark: '#4cc2ffff', onMark: '#000000ff' },
    { mark: '#7a1f3dff', onMark: '#ffffffff' },
  ];
  for (marks of accents)
    assert.deepEqual(await drawn(), [
      new Set([`--alu-mark:${marks.mark}`]),
      new Set([`--alu-on-mark:${marks.onMark}`]),
    ]);
  // Where the system can't be asked, each has its own, as the web version does.
  marks = {};
  assert.ok((await drawn())[0].has(`--alu-mark:${REFERENCE.windows.accent}`));
});

test('everything else passes unchanged, large or both ways', async () => {
  assert.equal(await (await fetch(new URL('/big', page))).text(), BIG);
  assert.equal(await (await fetch(new URL('/echo', page), { method: 'POST', body: BIG })).text(), BIG);
  const moved = await fetch(new URL('/moved', page), { redirect: 'manual' });
  assert.equal(moved.headers.get('location'), new URL('/there', page).href);
});

test('a page’s live updates work', async () => {
  const socket = new WebSocket(page.replace('http', 'ws'));
  const said = await new Promise((resolve, reject) => {
    socket.onmessage = (event) => resolve(event.data);
    socket.onerror = reject;
  });
  assert.equal(said, 'hi');
  assert.equal(`http://${heard.host}`, at);
  socket.close();
});

test('comments go from the page to the shell, and are shown on the page', async () => {
  assert.equal(await post(JSON.stringify({ text: ' Bigger ', spot: SPOT })), 204);
  assert.deepEqual(kept, [{ text: 'Bigger', spot: SPOT }]);
  const stream = (await fetch(new URL('/.appliance/comments', page))).body!.pipeThrough(new TextDecoderStream());
  const reader = stream.getReader();
  assert.equal((await reader.read()).value, 'data: []\n\n');
  tell([{ id: 'note', on: 'block.site', text: 'Bigger', spot: SPOT }]);
  assert.match((await reader.read()).value!, /"text":"Bigger"/);
  await reader.cancel();
  for (let n = 0; watching && n < 100; n++) await new Promise((r) => setTimeout(r, 10));
  assert.equal(watching, 0);
});

test('other sites can neither comment nor read', async () => {
  const good = JSON.stringify({ text: 'x', spot: SPOT });
  assert.equal(await post(good, { origin: 'https://example.com' }), 403);
  assert.equal(await post(good, { 'content-type': 'text/plain' }), 415);
  assert.equal(await post(JSON.stringify({ text: 'x', spot: { ...SPOT, more: 1 } })), 400);
  assert.equal(await post(JSON.stringify({ text: 'x'.repeat(20_000), spot: SPOT })), 413);
  // A name of theirs that leads to this computer.
  const status = await new Promise((resolve, reject) =>
    request(page, { headers: { host: 'evil.example' } }, (r) => resolve(r.resume().statusCode))
      .on('error', reject)
      .end()
  );
  assert.equal(status, 421);
  assert.equal(kept.length, 1);
});

test('a server that is not up yet is waited for', async () => {
  const other = await host.page('shop', 'other', 'http://localhost:1/', comments);
  const answer = await fetch(other);
  assert.equal(answer.status, 502);
  assert.match(await answer.text(), /Nothing answers at localhost:1 yet\..*tries again/s);
});

test('an installed app opens by its name, another site as it is', async () => {
  process.env.JOURNAL_URL = `${at.replace('localhost', '127.0.0.1')}/`;
  const journal = await host.page('shop', 'journal', 'app:journal', comments);
  assert.match(await (await fetch(journal)).text(), /comments\.js/);
  process.env.JOURNAL_URL = 'http://example.com/';
  await assert.rejects(host.page('shop', 'journal', 'app:journal', comments), /no address on this computer/);
  assert.equal(await host.page('shop', 'site2', 'https://example.com/', comments), 'https://example.com/');
});

test('the page of an installed app only points: Appliance’s own box is where a comment is written', async () => {
  process.env.JOURNAL_URL = `${at.replace('localhost', '127.0.0.1')}/`;
  const pointed: Spot[] = [];
  let opens = true;
  const journal = await host.page('shop', 'journal', 'app:journal', {
    point: (spot) => opens && pointed.push(spot) > 0,
    watch: () => () => undefined,
  });
  const say = (body: object) =>
    fetch(new URL('/.appliance/comments', journal), {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: new URL(journal).origin },
      body: JSON.stringify(body),
    }).then((r) => r.status);
  const spot = { page: '/entries/3', element: 'main > my-words:nth-child(2) > p' };
  const refused = [
    { text: 'x', spot },
    { spot, text: '' },
    { spot, on: 'app.journal' },
    { spot, on: 'desktop' },
    { spot: { ...spot, shows: 'x' } },
    ...['main#words', 'p.words', '[title=words]', 'p, words', 'p words', '', '*'.repeat(501)].map((element) => ({
      spot: { ...spot, element },
    })),
    ...['/?words', '/#words', 'words', '/some words', `/${'x'.repeat(201)}`].map((page) => ({
      spot: { ...spot, page },
    })),
  ];
  for (const body of refused) assert.equal(await say(body), 400, JSON.stringify(body));
  assert.deepEqual(pointed, []);
  assert.equal(await say({ spot }), 204);
  assert.deepEqual(pointed, [{ page: '/entries/3', element: 'main > *:nth-child(2) > p', shows: '' }]);
  opens = false;
  assert.equal(await say({ spot }), 409);
  const script = await (await fetch(new URL('/.appliance/comments.js', journal))).text();
  assert.match(script, /"\/\.appliance\/comments", true\)/);
});

test('without comments a page is as it came, and takes none', async () => {
  const bare = await host.page('shop', 'bare', `${at}/start`);
  const text = await (await fetch(bare, { headers: { accept: 'text/html' } })).text();
  assert.ok(text.includes('£3') && !text.includes('comments.js'));
  const say = (path: string, method = 'GET') =>
    fetch(new URL(path, bare), {
      method,
      headers: { 'content-type': 'application/json', origin: new URL(bare).origin },
      ...(method === 'POST' ? { body: JSON.stringify({ text: 'x', spot: SPOT, on: 'desktop' }) } : {}),
    }).then((r) => r.status);
  assert.deepEqual(
    [
      await say('/.appliance/comments', 'POST'),
      await say('/.appliance/comments'),
      await say('/.appliance/comments.js'),
    ],
    [404, 404, 404]
  );
  // Another project's page takes them as before.
  const before = kept.length;
  assert.equal(await post(JSON.stringify({ text: 'x', spot: SPOT, on: 'desktop' })), 204);
  assert.deepEqual(kept.splice(before), [{ text: 'x', spot: SPOT }]);
});

test('closing a preview closes its port', async () => {
  host.stop('shop', 'site');
  await assert.rejects(fetch(page));
});

test('a page without a head gets the script after its doctype', () => {
  const into = (text: string) => {
    const injector = new Injector('<S>');
    return `${injector.push(Buffer.from(text)) ?? ''}${injector.end() ?? ''}`;
  };
  assert.equal(into('<!doctype html><p>hé'), '<!doctype html><S><p>hé');
  assert.equal(into('<p>'), '<S><p>');
  assert.equal(into('<header>x</header>'), '<S><header>x</header>');
});

test('goes straight to the engine where it has a way in, and says when nothing answers', async () => {
  // On Windows such a socket is a named pipe.
  const path = process.platform === 'win32' ? `\\\\.\\pipe\\${basename(home)}` : join(home, 'ports.sock');
  const engine = createSocket((from) => {
    from.once('data', (line) => {
      const port = Number(/^tcp (\d+)\n$/.exec(String(line))![1]);
      const there = connect(port, '127.0.0.1');
      // The server may speak in the same breath as the `ok`.
      there.on('connect', () => from.write('ok\nfirst')).on('error', () => from.end());
      from.pipe(there).pipe(from);
    });
    from.on('error', () => undefined);
  });
  await new Promise<void>((resolve) => engine.listen(path, resolve));
  try {
    const line = (await direct(path, Number(new URL(at).port)))!;
    line.write('GET /echo HTTP/1.1\r\nhost: x\r\nconnection: close\r\ncontent-length: 2\r\n\r\nhi');
    let heard = '';
    for await (const chunk of line) heard += String(chunk);
    assert.match(heard, /^firstHTTP\/1\.1 200[^]*hi/);
    await assert.rejects(direct(path, 1), /Nothing answers at localhost:1 yet/);
    assert.equal(await direct(join(home, 'none.sock'), 80), null);
  } finally {
    engine.close();
  }
});

test('a page of a project is where no installed app is, and on a Mac at an address that nobody is asked for', async () => {
  assert.match(new URL(page).hostname, MAC ? /^\[::1\]$/ : /^(shop\.localhost|127\.0\.0\.1)$/);
  process.env.JOURNAL_URL = `${at.replace('localhost', '127.0.0.1')}/`;
  assert.equal(new URL(await host.page('shop', 'app', 'app:journal', comments)).hostname, '127.0.0.1');
  for (const [system, where] of [
    ['mac', /^http:\/\/\[::1\]:\d+\/x$/],
    ['windows', /^http:\/\/(shop\.localhost|127\.0\.0\.1):\d+\/x$/],
    ['linux', /^http:\/\/(shop\.localhost|127\.0\.0\.1):\d+\/x$/],
  ] as const) {
    const one = new Page(published(Number(new URL(at).port)), undefined);
    assert.match(await one.start('/x', 'shop', system), where);
    one.close();
  }
});

test('the network does not reach a page of a project, nor does another address of this computer', async (t) => {
  const own = Object.values(networkInterfaces()).flatMap((all) => all ?? []);
  if (!own.some(({ address }) => address === '::1')) return t.skip('this computer has no ::1');
  const one = new Page(published(Number(new URL(at).port)), undefined);
  const url = new URL(await one.start('/', 'shop', 'mac'));
  const answers = (host: string) =>
    new Promise<boolean>((resolve) => {
      const there = connect({ host, port: Number(url.port), timeout: 2000 });
      const end = (is: boolean) => (there.destroy(), resolve(is));
      there
        .on('connect', () => end(true))
        .on('error', () => end(false))
        .on('timeout', () => end(false));
    });
  try {
    assert.ok(await answers('::1'));
    for (const { address, scopeid, family } of own) {
      if (address === '::1') continue;
      const zone =
        process.platform === 'win32'
          ? scopeid
          : Object.entries(networkInterfaces()).find(([, all]) => all?.some((its) => its.address === address))![0];
      const host = family === 'IPv6' && scopeid ? `${address}%${zone}` : address;
      assert.equal(await answers(host), false, `it answers at ${host}`);
    }
  } finally {
    one.close();
  }
});
