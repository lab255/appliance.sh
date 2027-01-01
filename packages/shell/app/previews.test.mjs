// What the system makes of the page of a project's server in a Mac app that
// scripts/package.mjs made, which is at [::1]: see src/desktop-pages.ts.
//
//   APP=<Appliance.app> node --test app/previews.test.mjs
//
// The app's own Info.plist decides what it may load, and none of the tests of the
// sources has that. This needs nothing of this package, and opens no window.

import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { copyFileSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { release, tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { connect } from 'node:net';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { Page } from '../src/desktop-pages.ts';

const { APP: app } = process.env;
if (!app) throw new Error('Which app? APP=<Appliance.app>');
const made = mkdtempSync(join(tmpdir(), 'appliance-previews-'));
const loads = join(made, 'Loads.app/Contents/MacOS/loads');
/** All that it asked for, with the cookies it gave. */
const heard = [];
/** Every way to set a cookie: for the one that says it, and for all that could be made to get it. */
const DOMAINS = ['', 'localhost', '.localhost', 'appliance.localhost', '127.0.0.1', '::1', '[::1]'];
const cookies = DOMAINS.map((domain, n) => `${n}=1; path=/${domain && `; domain=${domain}`}`);
const servers = ['::1', '127.0.0.1'].map((address) => ({
  address,
  server: createServer((from, to) => {
    heard.push({ host: from.headers.host, path: from.url, cookie: from.headers.cookie ?? '' });
    if (from.url === '/sets')
      to.setHeader(
        'set-cookie',
        cookies.map((cookie) => `server${cookie}`)
      );
    if (from.url === '/reads') {
      // The page tells what its script is given.
      to.setHeader('set-cookie', 'server=1; path=/').setHeader('content-type', 'text/html');
      const saw = 'document.cookie; document.cookie = "own=1"; new Image().src = `/saw?${document.cookie}`';
      return void to.end(`<script>${saw}</script>`);
    }
    const script = cookies.map((cookie) => `document.cookie = ${JSON.stringify(`script${cookie}`)}`).join(';');
    to.setHeader('content-type', 'text/html').end(from.url === '/sets' ? `<script>${script}</script>` : '<p>Here');
  }),
}));
const port = (address) => servers.find((each) => each.address === address).server.address().port;
const load = async (...urls) =>
  (await promisify(execFile)(loads, urls, { timeout: 120_000 })).stdout.trim().split('\n');

before(async () => {
  // In an app that has the same Info.plist, so that the same is allowed.
  mkdirSync(join(loads, '..'), { recursive: true });
  copyFileSync(join(app, 'Contents/Info.plist'), join(loads, '../../Info.plist'));
  execFileSync('swiftc', [fileURLToPath(new URL('loads.swift', import.meta.url)), '-o', loads]);
  for (const { address, server } of servers) await once(server.listen(0, address), 'listening');
});
after(() => {
  for (const { server } of servers) server.close();
  rmSync(made, { recursive: true, force: true });
});

test('the pages of projects and of installed apps load, and no plain page of the web does', async () => {
  const refused = 'NSURLErrorDomain -1022';
  const all = {
    [`http://[::1]:${port('::1')}/`]: 'loaded',
    [`http://127.0.0.1:${port('127.0.0.1')}/`]: 'loaded',
    // Refused before anything is asked of the network.
    'http://example.com/': refused,
    'http://localhost.example.com/': refused,
  };
  const said = await load(...Object.keys(all));
  assert.deepEqual(Object.fromEntries(Object.keys(all).map((url, n) => [url, said[n]])), all);
});

test('no installed app gets a cookie of a project, nor a project one of an app', async () => {
  const [project, app, named] = [
    `http://[::1]:${port('::1')}`,
    `http://127.0.0.1:${port('127.0.0.1')}`,
    // macOS 26 is the first to know this name. An older one never gets to the server.
    `http://notes.appliance.localhost:${port('127.0.0.1')}`,
  ];
  const got = (url) => heard.filter(({ host, path }) => `http://${host}${path}` === url).map(({ cookie }) => cookie);
  await load(`${project}/sets`, `${app}/one`, `${named}/one`, `${project}/one`);
  assert.deepEqual([...got(`${app}/one`), ...new Set(got(`${named}/one`))].filter(Boolean), []);
  assert.equal(got(`${app}/one`).length, 1);
  assert.match(got(`${project}/one`)[0], /server0=1.*|script0=1/, 'it did set some');

  await load(`${app}/sets`, `${named}/sets`, `${project}/two`, `${app}/two`, `${named}/two`);
  assert.deepEqual(got(`${project}/two`), ['']);
  assert.match(got(`${app}/two`)[0], /server0=1/, 'it did set some');
  if (parseInt(release()) >= 25) assert.match(got(`${named}/two`)[0] ?? 'never there', /server0=1/, 'and so did this');
});

test('a script at [::1] does not see the cookies that the server set', async () => {
  const project = `http://[::1]:${port('::1')}`;
  heard.length = 0;
  await load(`${project}/reads`, `${project}/reads`, `${project}/one`);
  // So says the card's settings: see cookiesHelp in src/words.ts.
  const saw = heard.filter(({ path }) => path.startsWith('/saw')).map(({ path }) => path);
  assert.deepEqual(saw, ['/saw?own=1', '/saw?own=1']);
  assert.equal(heard.at(-1).cookie, 'own=1; server=1', 'the server gets both');
});

test('the page of a project has no other server of this computer in it, whatever it tries', async (t) => {
  const other = createServer((from, to) => {
    reached.add(from.url.slice(1));
    to.setHeader('content-type', 'text/html').end('<p>Another');
  });
  await once(other.listen(0, '127.0.0.1'), 'listening');
  const away = (way) => `http://127.0.0.1:${other.address().port}/${way}`;
  const reached = new Set();
  const own = [];
  const framing = (way) => `<iframe src="${away(way)}"></iframe>`;
  /** What the page does, each in its own way. */
  const pages = {
    '/frames': `<iframe src="/own"></iframe>${framing('frame')}<iframe src="/hop"></iframe>
      <iframe src="data:text/html,${encodeURIComponent(framing('data'))}"></iframe>
      <iframe srcdoc="${framing('srcdoc').replaceAll('"', '&quot;')}"></iframe>
      <object data="${away('object')}" type="text/html"></object><embed src="${away('embed')}" type="text/html">
      <script>
        const made = document.body.appendChild(document.createElement('iframe'));
        made.src = URL.createObjectURL(new Blob([${JSON.stringify(framing('blob'))}], { type: 'text/html' }));
        const blank = document.body.appendChild(document.createElement('iframe'));
        blank.contentDocument.write(${JSON.stringify(framing('written'))});
        blank.contentDocument.close();
      </script>`,
    '/own': '<p>Its own',
    // A worker that is there answers for the server from the next page on.
    '/begins': `<img src="/waits"><script>
      const say = (how) => fetch('/worker-' + how);
      if (!navigator.serviceWorker) say('unknown');
      else navigator.serviceWorker.register('/worker.js').then(() => navigator.serviceWorker.ready)
        .then(() => say('there'), () => say('refused'));</script><p>Goes on`,
    '/later': '<p>From the server',
  };
  const worker = `onactivate = (e) => e.waitUntil(clients.claim());
    onfetch = (e) => { if (e.request.mode === 'navigate') e.respondWith(
      new Response(${JSON.stringify(framing('worker'))}, { headers: { 'content-type': 'text/html' } })); };`;
  let waits;
  const server = createServer((from, to) => {
    own.push(from.url);
    if (from.url === '/hop') return void to.writeHead(302, { location: away('hop') }).end();
    if (from.url === '/worker.js') return void to.setHeader('content-type', 'text/javascript').end(worker);
    if (from.url === '/waits') return void (waits = to);
    if (from.url.startsWith('/worker-')) waits?.end();
    to.setHeader('content-type', 'text/html').end(pages[from.url] ?? '');
  });
  await once(server.listen(0, '::1'), 'listening');
  const upstream = server.address().port;
  const told = new Set();
  const page = new Page(
    { host: `localhost:${upstream}`, connect: async () => connect(upstream, '::1') },
    undefined,
    undefined,
    (document, server) => server && told.add(`${document} http://${server}/`)
  );
  t.after(() => {
    page.close();
    for (const each of [server, other]) each.close(() => undefined).closeAllConnections();
  });
  const all = ['/frames', '/begins', '/later'];

  // Without the page server of Appliance each of them gets there, so the ways are real ones.
  await load(...all.map((path) => `http://[::1]:${upstream}${path}`));
  const ways = ['blob', 'data', 'embed', 'frame', 'hop', 'object', 'srcdoc', 'worker', 'written'];
  assert.deepEqual([...reached].sort(), ways);
  assert.ok(own.includes('/worker-there') && !own.includes('/later'), 'the worker answered');
  own.length = 0;
  reached.clear();

  const { origin } = new URL(await page.start('/', 'shop', 'mac'));
  await load(...all.map((path) => origin + path));
  assert.deepEqual([...reached], []);
  assert.deepEqual([...told], [`/frames ${away('')}`], 'the card can say which it was');
  assert.ok(own.includes('/own'), 'its own frame is there');
  assert.ok(own.includes('/worker-refused') && own.includes('/later'), 'and a page without its worker goes on');
});
