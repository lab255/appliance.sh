// What another program can leave in a browser that had this address while
// Appliance was closed, and how it goes. Only a browser itself can tell, so this
// asks each one that is here, and says what it did.

import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { test, type TestContext } from 'node:test';
import { KEPT_IN } from '../src/serve/api.ts';
import { thisComputer, type Way } from '../src/serve/ways.ts';
import { LAST_WORKER } from '../src/serve/worker.ts';
import { browsers, type Tab } from './browser.ts';
import { freePort, nobody, serve } from './serving.ts';

const YEAR = 'public, max-age=31536000, immutable';
/** A page of the other program. Whatever it is asked for, this is what a browser shows of it. */
const page = (title: string, script = '') =>
  `<!doctype html><meta charset="utf-8"><title>${title}</title><script>${script}</script>`;
const HTML = 'text/html; charset=utf-8';
type Files = Record<string, [type: string, body: string]>;

/** Another program at this address, for as long as `work` takes. Nothing that it says is ever to be asked for again. */
async function squat(way: Way, files: Files, work: () => Promise<void>): Promise<void> {
  const server = createServer((request, response) => {
    const [type, body] = files[request.url!] ?? [HTML, page('other')];
    response.writeHead(200, { 'Content-Type': type, 'Cache-Control': YEAR }).end(body);
  }).listen(way.port, '127.0.0.1');
  await once(server, 'listening');
  try {
    await work();
  } finally {
    server.closeAllConnections();
    await new Promise((done) => server.close(done));
  }
}

const wait = (time: number) => new Promise((done) => setTimeout(done, time));
/** Whether it is so in time. */
async function comes(is: () => Promise<boolean> | boolean, within = 5000): Promise<boolean> {
  for (const end = Date.now() + within; Date.now() < end; await wait(50))
    if (await Promise.resolve(is()).catch(() => false)) return true;
  return false;
}
const titleOf = (tab: Tab) => tab.run<string>('document.title');
/** What sits between the browser and this address now. */
const kept = (tab: Tab) =>
  tab.run<{ workers: number; controlled: boolean }>(`(async () => ({
    workers: (await navigator.serviceWorker.getRegistrations()).length,
    controlled: !!navigator.serviceWorker.controller,
  }))()`);

/** The real one, on the same address, how often it was asked for the script of a worker, and what it delivered. */
async function real(t: TestContext, way: Way) {
  const asked = { workers: 0, tickets: [] as string[] };
  const planted = () => void asked.workers++;
  const { door } = await serve(t, { way, ...nobody, planted, delivered: (ticket) => void asked.tickets.push(ticket) });
  return { asked, door };
}

const STARTS = `
  oninstall = () => skipWaiting();
  onactivate = (event) => event.waitUntil(clients.claim());`;
/** It answers every page itself. `script`: what its page does. */
const worker = (script = '') => `${STARTS}
  onfetch = (event) => event.respondWith(new Response(${JSON.stringify(page('worker', script)).replaceAll('</script>', '<\\/script>')}, { headers: { 'Content-Type': '${HTML}' } }));`;
const register = (via: string, path = '/') =>
  `navigator.serviceWorker.register('${path}worker.js', { updateViaCache: '${via}' })`;
/** What is left of it that Appliance's worker takes along. */
const stored = (tab: Tab) =>
  tab.run<string[]>(
    `(async () => [...(await caches.keys()), ...(await indexedDB.databases()).map((its) => its.name)])()`
  );

const known = Object.keys(browsers);
if (process.env.SHELL_REQUIRED && process.platform !== 'win32') {
  const here = process.platform === 'darwin' ? ['Chrome', 'Safari'] : ['Chrome', 'Firefox'];
  for (const name of here) assert.ok(known.includes(name), `there has to be a ${name} here`);
}

for (const [name, open] of Object.entries(browsers)) {
  /** The other program is here first, and then Appliance. `path` is opened, and is the worker's once. */
  const left = async (t: TestContext, { path = '/', script = '', isOn = true } = {}) => {
    const way = thisComputer(await freePort());
    const tab = await open(t);
    t.diagnostic(tab.browser);
    await squat(way, { [`${path}worker.js`]: ['text/javascript', worker(script)] }, async () => {
      await tab.go(`${way.origin}/kept`);
      await tab.go(`${way.origin}${path}`);
      await tab.run(`${register('imports', path)}.then(async (its) => {
        while (its.active?.state !== 'activated') await new Promise((done) => setTimeout(done, 20));
        localStorage.setItem('mark', 'left');
        await caches.open('left');
        const { result } = await new Promise((done) => { const asked = indexedDB.open('${KEPT_IN}'); asked.onsuccess = () => done(asked); });
        result.close();
      })`);
    });
    const { asked, door } = await real(t, way);
    door.turn(isOn);
    const address = (n: number) => `${way.origin}${path}?open=${String(n).repeat(21)}A`;
    await tab.go(address(1));
    assert.equal(await titleOf(tab), 'worker');
    const from = performance.now();
    if (!(await comes(() => asked.workers > 0, 20_000))) {
      t.diagnostic('it did not look for the script within 20 s, and is told to, as it does by itself after a day');
      await tab.run(`navigator.serviceWorker.getRegistration().then((its) => void its.update())`);
    }
    assert.ok(await comes(async () => !(await kept(tab)).workers), 'the worker is still there');
    t.diagnostic(`the worker is gone after ${Math.round(performance.now() - from)} ms`);
    return { way, tab, door, asked, next: () => tab.go(address(2)) };
  };
  /** The page is the real one, and nothing is between. */
  const isReal = async (tab: Tab) => {
    const { workers, controlled } = await kept(tab);
    assert.deepEqual([await titleOf(tab), workers, controlled], ['Appliance', 0, false]);
  };

  test(`${name} puts out a worker that another program left, and what it kept`, { timeout: 60_000 }, async (t) => {
    const { tab, asked, next } = await left(t);
    assert.deepEqual(asked.tickets, [], 'the worker answered');
    await next();
    await isReal(tab);
    assert.deepEqual(asked.tickets, [`${'2'.repeat(21)}A`]);
    assert.ok(await comes(async () => !(await stored(tab)).length), 'the key is still there');
  });

  test(`${name} says when a worker asks for the page in its place`, { timeout: 60_000 }, async (t) => {
    const ways = {
      fetch: 'onfetch = (event) => event.respondWith(fetch(event.request));',
      address: 'onfetch = (event) => event.respondWith(fetch(event.request.url));',
      preload: `
        addEventListener('activate', (event) => event.waitUntil(registration.navigationPreload?.enable()));
        onfetch = (event) => event.respondWith(Promise.resolve(event.preloadResponse).then((its) => its ?? fetch(event.request)));`,
    };
    const tab = await open(t);
    for (const [how, script] of Object.entries(ways)) {
      const way = thisComputer(await freePort());
      await squat(way, { '/worker.js': ['text/javascript', STARTS + script] }, async () => {
        await tab.go(`${way.origin}/`);
        await tab.run(`${register('imports')}.then(async (its) => {
          while (its.active?.state !== 'activated') await new Promise((done) => setTimeout(done, 20));
        })`);
      });
      const { asked } = await real(t, way);
      await tab.go(`${way.origin}/?open=${'1'.repeat(21)}A`);
      assert.deepEqual([await titleOf(tab), asked.tickets], ['Appliance', []], `${tab.browser}: ${how}`);
    }
  });

  test(`${name} puts it out while a page of it holds on to the key`, { timeout: 60_000 }, async (t) => {
    const { tab, next } = await left(t, {
      script: `indexedDB.open('${KEPT_IN}').onsuccess = (event) => (held = event.target.result);`,
    });
    assert.equal(await tab.run('held.name'), KEPT_IN);
    await next();
    await isReal(tab);
  });

  test(`${name} puts it out each time that a page of it brings one back`, { timeout: 60_000 }, async (t) => {
    const { way, tab, asked, next } = await left(t);
    for (const via of ['imports', 'all']) {
      // The browser has it from before, and does not ask us.
      await tab.go(`${way.origin}/kept`);
      if ((await titleOf(tab)) !== 'other') return t.diagnostic('the page was not kept, so nothing brings one back');
      const before = asked.workers;
      await tab.run(`${register(via)}.then(() => null)`);
      assert.ok(asked.workers > before);
      assert.ok(await comes(async () => !(await kept(tab)).workers), via);
    }
    await next();
    await isReal(tab);
  });

  test(`${name} gets nothing from the worker that takes its place`, { timeout: 60_000 }, async (t) => {
    const { tab, next } = await left(t);
    // The page of the old one is still there, and has it stay. It is ours by now.
    await tab.run(`${register('imports')}.then(() => null)`);
    await wait(300);
    const said = await tab.run<unknown[]>(`Promise.all([
      fetch('/nothing').then((its) => its.status),
      fetch('/worker.js', { headers: { 'Service-Worker': 'script' } }).then((its) => its.text()),
    ])`);
    assert.deepEqual(said, [404, LAST_WORKER]);
    t.diagnostic(`had to stay by its page, there are ${(await kept(tab)).workers} workers`);
    await next();
    // If it is still there, the page puts it out: see serve-browser.test.ts.
    assert.equal(await titleOf(tab), 'Appliance');
    t.diagnostic(`on the next page there are ${(await kept(tab)).workers}`);
  });

  test(`${name} puts out one that is only for the way back from the sign-in`, { timeout: 60_000 }, async (t) => {
    const { way, tab } = await left(t, { path: '/signin/' });
    await tab.go(`${way.origin}/signin/return`);
    await isReal(tab);
  });

  test(`${name} puts it out while no browser may use Appliance`, { timeout: 60_000 }, async (t) => {
    const { tab, door, next } = await left(t, { isOn: false });
    door.turn(true);
    await next();
    await isReal(tab);
  });

  test(`${name} shows the real page when Appliance opens it, whatever another program had it keep`, async (t) => {
    const way = thisComputer(await freePort());
    const tab = await open(t);
    await squat(way, { '/': [HTML, page('kept')] }, () => tab.go(`${way.origin}/`));
    await real(t, way);
    await tab.go('about:blank');
    await tab.go(`${way.origin}/`);
    const poisoned = (await titleOf(tab)) === 'kept';
    t.diagnostic(`${tab.browser}: a plain address shows the ${poisoned ? 'page that was kept' : 'real page'}`);
    const from = performance.now();
    await tab.go(`${way.origin}/?open=${'A'.repeat(22)}`);
    const took = performance.now() - from;
    assert.equal(await titleOf(tab), 'Appliance');
    const start = performance.now();
    await tab.go(`${way.origin}/assets/main-1a2b.js`);
    t.diagnostic(`it took ${Math.round(took)} ms, and a file ${Math.round(performance.now() - start)} ms`);
    await tab.go('about:blank');
    await tab.go(`${way.origin}/`);
    const cleared = (await titleOf(tab)) === 'Appliance';
    t.diagnostic(`after it, what was kept is ${!poisoned ? 'not there, as before' : cleared ? 'gone' : 'still there'}`);
  });

  test(`${name} keeps no worker of a page and a script that it had from before`, { timeout: 60_000 }, async (t) => {
    const way = thisComputer(await freePort());
    const tab = await open(t);
    const files: Files = { '/': [HTML, page('kept')], '/worker.js': ['text/javascript', worker()] };
    await squat(way, files, async () => {
      await tab.go(`${way.origin}/`);
      // It is kept, and nothing is registered yet.
      await tab.run(`fetch('/worker.js').then((its) => its.text()).then(() => null)`);
    });
    const { asked } = await real(t, way);
    await tab.go('about:blank');
    await tab.go(`${way.origin}/`);
    if ((await titleOf(tab)) !== 'kept')
      return t.diagnostic(`${tab.browser}: the page was not kept, so nothing registers`);
    await tab.run(`new Promise((done) => (indexedDB.open('${KEPT_IN}').onsuccess = ({ target }) => {
      target.result.close();
      done(null);
    }))`);
    await tab.run(`${register('all')}.then(() => null)`);
    t.diagnostic(`${tab.browser} asked us for the script ${asked.workers} times`);
    // If it took the one that it had, it is there for a day.
    assert.ok(asked.workers > 0);
    assert.ok(await comes(async () => !(await kept(tab)).workers));
    await tab.go(`${way.origin}/?open=${'A'.repeat(22)}`);
    await isReal(tab);
    assert.ok(await comes(async () => !(await stored(tab)).length), 'the key is still there');
  });
}
test('there is a browser here', { skip: known.length ? false : 'there is none' }, () => assert.ok(known.length));
