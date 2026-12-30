// The page that Appliance hands out, in a real browser: how it gets in, what it
// can do there, and what it does when it is thrown out.

import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test, type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
// @ts-expect-error plain JavaScript
import { PARTS, ready, skipped } from '../scripts/aluminium.mjs';
import { KEPT_IN } from '../src/serve/api.ts';
import { openDoor } from '../src/serve/door.ts';
import { readFiles, type Files } from '../src/serve/files.ts';
import { Sessions, type SessionsOptions, type SignIn } from '../src/serve/sessions.ts';
import { thisComputer } from '../src/serve/ways.ts';
import { browsers, type Tab } from './browser.ts';
import { freePort, get, journal, own, Recorder, signedIn, token } from './serving.ts';

const REQUIRED = !!process.env.SHELL_REQUIRED && process.platform === 'linux';
const chrome = browsers.Chrome as (typeof browsers)[string] | undefined;
if (REQUIRED) assert.ok(chrome, 'there has to be a Chrome here');
const skip = !chrome ? 'there is no Chrome here' : !ready('web') && skipped(PARTS.web);

let folder: string;
let files: Files;
before(async () => {
  if (skip) return;
  folder = mkdtempSync(join(tmpdir(), 'serve-page-'));
  const build = fileURLToPath(new URL('../scripts/web-files.mjs', import.meta.url));
  await promisify(execFile)(process.execPath, [build, folder]);
  files = readFiles(folder);
});
after(() => folder && rmSync(folder, { recursive: true, force: true }));

/** Appliance with a page to hand out, an account site that is one page, and a browser. */
async function start(t: TestContext, options: Partial<SessionsOptions> = {}) {
  /** What the site does: send the browser back with a code, or without. */
  const site = { says: 'code=good', visits: 0 };
  const begun = new Set<string>();
  const way = thisComputer(await freePort());
  const other = createServer((request, response) => {
    const state = new URL(request.url!, 'http://site').searchParams.get('state');
    // Any program on this computer can ask at a port. Only the page has one of these.
    if (!state || !begun.has(state)) return void response.writeHead(404).end();
    site.visits++;
    const Location = `${way.origin}/signin/return?${site.says}&state=${state}`;
    response.writeHead(302, { Location }).end();
  }).listen(0, '127.0.0.1');
  await new Promise((done) => other.once('listening', done));
  t.after(() => {
    other.close();
    other.closeAllConnections();
  });
  const { port } = other.address() as { port: number };
  const store = new Recorder();
  const signIn: SignIn & { fresh: unknown[]; is: Awaited<ReturnType<SignIn['finish']>> } = {
    fresh: [],
    is: 'good',
    async begin(_key, _ticket, fresh) {
      signIn.fresh.push(fresh);
      const state = token(String(Math.random()));
      begun.add(state);
      return { url: `http://127.0.0.1:${port}/?state=${state}`, state };
    },
    finish: async (_key, { code }) => (code === 'good' ? signIn.is : 'not good'),
    forget: () => [],
  };
  const asked: { code: string; say(is: boolean): void }[] = [];
  const sessions = new Sessions({
    ...{ way, store, signIn, account: signedIn(), changed: () => undefined },
    ask: ({ code }) => new Promise((say) => asked.push({ code, say })),
    log: () => undefined,
    tell: async () => undefined,
    broke: () => undefined,
    ...options,
  });
  const broke = (error: unknown) => assert.fail(error as Error);
  const { welcome, planted, delivered } = sessions;
  const listen = (its = files) => openDoor({ way, files: its, welcome, planted, delivered, broke });
  const doors = [await listen()];
  t.after(() => Promise.all(doors.map((door) => door.close())));
  const tab = await chrome!(t);
  const open = () => tab.go(`${way.origin}/?open=${sessions.ticket()}`);
  const enter = async () => {
    await open();
    await until(tab, 'the question', 'Allow this browser on your computer');
    asked.at(-1)!.say(true);
    await until(tab, 'the Catalogue', 'Journal');
  };
  return { way, site, store, signIn, asked, sessions, doors, listen, tab, open, enter };
}

/** In the capitals of any system. */
const same = `(a, b) => a.trim().toLowerCase() === b.toLowerCase()`;
const find = (text: string) => `[...document.querySelectorAll('#app *, [aria-live] *')].filter((e) =>
  e.checkVisibility() && [e.childElementCount ? '' : e.textContent, e.getAttribute('aria-label') ?? ''].some((is) => (${same})(is, ${JSON.stringify(text)}))).at(-1)`;
const says = (tab: Tab, text: string) => tab.run<boolean>(`!!${find(text)}`).catch(() => false);
const all = (tab: Tab) => tab.run<string>(`document.body.innerText`).catch((error) => String(error));
async function until(tab: Tab, what: string, text: string, is = true): Promise<void> {
  for (const end = Date.now() + 20_000; Date.now() < end; await new Promise((done) => setTimeout(done, 50)))
    if ((await says(tab, text)) === is) return;
  assert.fail(`never: ${what}\n${await all(tab)}\n${tab.faults.join('\n')}`);
}
async function press(tab: Tab, label: string): Promise<void> {
  await until(tab, `a button “${label}”`, label);
  // Others are off while something is being done.
  const isOff = `!!${find(label)}.closest(':disabled, [aria-disabled=true]')`;
  while (await tab.run(isOff)) await new Promise((done) => setTimeout(done, 20));
  // Nobody presses what is not painted yet.
  await tab.run('new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(() => done(null))))');
  const at = `(() => { const { x, y, width, height } = ${find(label)}.getBoundingClientRect(); return [x + width / 2, y + height / 2]; })()`;
  await tab.press!(...(await tab.run<[number, number]>(at)));
}
const showsUp = (tab: Tab, title: string) => until(tab, title, title);

/** An expression that does this with what the page keeps its key in. */
const inKept = (work: string, version = 1, store = 'keys') => `new Promise((done, failed) => {
  const asked = indexedDB.open('${KEPT_IN}', ${version});
  asked.onerror = () => failed(asked.error);
  asked.onupgradeneeded = () => ${store ? `asked.result.createObjectStore('${store}')` : '{}'};
  asked.onsuccess = async () => { const kept = asked.result; try { done(await (${work})(kept)); } catch (error) { failed(error); } finally { kept.close(); } };
})`;
/** Of the key that is kept. The page is done with it by then if it was at it before. */
const ofKey = (tab: Tab, what: string) =>
  tab.run(
    inKept(`(kept) => new Promise((done) => {
      kept.transaction('keys').objectStore('keys').get('own').onsuccess = ({ target: { result: key } }) => done(${what});
    })`)
  );

test('a browser gets in, and nothing that the page does is against its policy', { skip }, async (t) => {
  const { way, tab, sessions, enter, asked, site, signIn } = await start(t);
  // As a page that was in this tab before could have left it.
  await tab.first!(`window.name = 'left'`);
  await enter();
  assert.deepEqual([site.visits, asked.length, signIn.fresh], [1, 1, [undefined]]);
  assert.equal(await tab.run('window.name'), '');
  const address = await tab.run<string>('location.href');
  assert.match(address, new RegExp(`^${way.origin}/\\?open=[\\w-]{22}$`));
  assert.equal(await tab.run('sessionStorage.length + localStorage.length'), 0);
  assert.equal(await tab.run('document.cookie'), '');
  assert.equal(await tab.run('document.querySelectorAll("style, iframe").length'), 0);

  // Loaded again it signs in again, which the person does not notice, and is not asked about.
  const [{ since }] = sessions.guests();
  await tab.run('location.reload()');
  await new Promise((done) => setTimeout(done, 100));
  await showsUp(tab, 'Journal');
  assert.deepEqual([site.visits, asked.length, sessions.guests().length], [2, 1, 1]);
  assert.ok(sessions.guests()[0].since > since);
  // A code is good for once, but there is no reason to keep it.
  assert.ok(!(await tab.run<string>('location.href')).includes('code'));
  assert.deepEqual(tab.faults, []);
});

test('a page reads nothing that another program can have left, but its key', { skip }, async (t) => {
  const { tab, enter } = await start(t);
  await tab.first!(`
    window.touched = [];
    for (const name of ['localStorage', 'caches', 'cookieStore']) {
      const { get } = Object.getOwnPropertyDescriptor(window, name);
      Object.defineProperty(window, name, { get() { touched.push(name); return get.call(window); } });
    }
    for (const [of, names] of [[IDBFactory, ['open', 'databases', 'deleteDatabase']], [ServiceWorkerContainer, ['getRegistrations', 'getRegistration', 'register']], [Storage, ['getItem', 'key']]])
      for (const name of names) {
        const does = of.prototype[name];
        of.prototype[name] = function (...its) { touched.push([name, ...its].join(' ')); return does.apply(this, its); };
      }
  `);
  await enter();
  const all = await tab.run<string[]>('window.touched');
  // It looks for a worker before anything else, and only to put it out.
  assert.equal(all[0], 'getRegistrations');
  assert.deepEqual([...new Set(all)].sort(), ['getItem appliance.sign-in', 'getRegistrations', 'open appliance 1']);
  // It is in the tab only.
  assert.equal(await tab.run(`window.touched.length = 0, localStorage && window.touched.join()`), 'localStorage');
});

test('nothing can read out the key of the browser', { skip }, async (t) => {
  const { tab, enter, sessions } = await start(t);
  await enter();
  const kept = await tab.run<Record<string, string>>(`(async () => {
    const done = (request) => new Promise((resolve, reject) => { request.onsuccess = () => resolve(request.result); request.onerror = reject; });
    const [{ name }] = await indexedDB.databases();
    const db = await done(indexedDB.open(name));
    const all = await done(db.transaction([...db.objectStoreNames]).objectStore(db.objectStoreNames[0]).getAll());
    db.close();
    const said = { stores: db.objectStoreNames.length, keys: all.length, extractable: all[0].privateKey.extractable };
    for (const as of ['jwk', 'pkcs8']) said[as] = await crypto.subtle.exportKey(as, all[0].privateKey).then(() => 'read', (error) => error.name);
    return said;
  })()`);
  assert.deepEqual(kept, {
    stores: 1,
    keys: 1,
    extractable: false,
    jwk: 'InvalidAccessError',
    pkcs8: 'InvalidAccessError',
  });
  assert.equal(sessions.guests().length, 1);
});

test('the Catalogue is used from there, and shows nothing that a browser may not do', { skip }, async (t) => {
  const { tab, enter, store } = await start(t);
  await tab.first!(`window.opened = []; window.open = (...its) => (window.opened.push(its), null);`);
  store.owned = [own('notes', { running: true }), own('weather', { opens: false })];
  await enter();
  const none = async () => {
    for (const never of [
      'Uninstall…',
      'Add from a file',
      'Open an app file…',
      'Build your own',
      'Plugins',
      'Workspace',
      'Take back',
    ])
      assert.ok(!(await says(tab, never)), never);
    // Nor are they asked for.
    assert.doesNotMatch(await all(tab), /plugins/i);
  };
  await none();
  await press(tab, 'Installed');
  await showsUp(tab, 'Stop notes');
  await none();
  // Its page says where to see what it may do, and does not ask.
  await press(tab, 'notes');
  await showsUp(tab, 'What it may do is shown and changed in Appliance on your computer.');
  await none();
  await press(tab, 'Back');
  await press(tab, 'Stop notes');
  await until(tab, 'that it was stopped', 'Stop notes');
  await press(tab, 'Open notes');
  await showsUp(tab, 'notes is ready');
  const app = ['http://127.0.0.1:8081/', '_blank', 'noopener,noreferrer'];
  assert.deepEqual(await tab.run('window.opened'), [app], 'it was opened right after the press');
  // A browser does not say whether it let a tab open.
  await press(tab, 'Open notes');
  assert.deepEqual(await tab.run('window.opened.length'), 2);
  await press(tab, 'Settings');
  await showsUp(tab, 'Sign out');
  await none();

  await press(tab, 'Browse');
  store.question = { about: 'needs', name: 'Journal', needs: [] };
  await press(tab, 'Journal, Someone · Known publisher. A diary.');
  await press(tab, 'Get');
  await showsUp(tab, 'Go on in Appliance on your computer');
  await none();
  store.question = null;
  await press(tab, 'Get');
  await until(tab, 'that it can be done', 'Go on in Appliance on your computer', false);
  assert.deepEqual(
    store.asked.filter(([what]) => !['browse', 'installed'].includes(what as string)),
    [['stop', 'notes'], ['open', 'notes'], ...Array(2).fill(['install', journal.source, { digest: journal.digest }])]
  );
  await press(tab, 'Settings');
  await press(tab, 'Sign out');
  await showsUp(tab, 'You are signed out');
  assert.deepEqual(tab.faults, []);
});

test('whoever is not let in is told why, and what to do', { skip }, async (t) => {
  const { way, tab, site, signIn, asked, sessions, open } = await start(t);
  // A bookmark, or a page that sends the browser here.
  await tab.go(`${way.origin}/`);
  await showsUp(tab, 'Open this page from Appliance');
  assert.equal(site.visits, 0);

  site.says = 'error=access_denied';
  await open();
  await showsUp(tab, 'You didn’t sign in');
  assert.equal(site.visits, 1);
  site.says = 'code=good';
  await press(tab, 'Sign in');
  await showsUp(tab, 'Allow this browser on your computer');
  await showsUp(tab, asked[0].code);
  asked[0].say(false);
  await showsUp(tab, 'This browser was not allowed');
  signIn.is = 'another account';
  await press(tab, 'Ask again');
  await showsUp(tab, 'That is another account');
  signIn.is = 'good';
  await press(tab, 'Use another account');
  await showsUp(tab, 'Allow this browser on your computer');
  assert.deepEqual(signIn.fresh, [undefined, undefined, undefined, true]);
  asked[1].say(true);
  await showsUp(tab, 'Journal');
  sessions.end(asked[1].code);
  await showsUp(tab, 'This browser was disconnected');
  assert.ok(!(await says(tab, 'Journal')));
  assert.deepEqual(tab.faults, []);
});

test('a code that another page sent the browser here with goes nowhere', { skip }, async (t) => {
  const { way, tab, enter, asked, signIn } = await start(t);
  await enter();
  const finish = t.mock.method(signIn, 'finish');
  await tab.go(`${way.origin}/signin/return?code=stolen&state=${token('of somebody else')}`);
  await showsUp(tab, 'Open this page from Appliance');
  assert.equal(finish.mock.callCount(), 0);
  assert.equal(await tab.run('location.search'), '');
  assert.equal(asked.length, 1);
});

test(
  'a page that the account site sends back with nothing of use does not go there again by itself',
  { skip },
  async (t) => {
    const { tab, open, site, asked, signIn, sessions } = await start(t);
    const stays = async (what: string) => {
      site.visits = 0;
      await open();
      await showsUp(tab, 'You can’t be let in right now');
      await new Promise((done) => setTimeout(done, 1000));
      assert.equal(site.visits, 1, what);
    };
    for (const says of ['', 'code=', 'code=a%20b', `code=${'a'.repeat(2049)}`]) {
      site.says = says;
      await stays(says.slice(0, 20));
    }
    site.says = 'code=good';
    // Its code is gone, and nobody hears what became of it.
    const { finish } = signIn;
    signIn.finish = async () => {
      for (const { line } of (sessions as unknown as { visitors: Set<{ line: { drop(): void } }> }).visitors)
        line.drop();
      return 'not good';
    };
    await stays('it breaks');
    signIn.finish = finish;
    await press(tab, 'Try again');
    await showsUp(tab, 'Allow this browser on your computer');
    assert.deepEqual([site.visits, asked.length], [2, 1]);
  }
);

test('a page goes on after its connection broke, and is loaded again after an update', { skip }, async (t) => {
  const { tab, enter, doors, listen, sessions, site } = await start(t);
  await enter();
  await press(tab, 'Installed');
  await showsUp(tab, 'Open notes');
  // As when the network is gone, and not as when it is turned off.
  const cut = async () => {
    for (const { line } of (sessions as unknown as { visitors: Set<{ line: { drop(): void } }> }).visitors) line.drop();
    await doors.pop()!.close();
  };
  await cut();
  await showsUp(tab, 'Appliance can’t be reached');
  assert.ok(await says(tab, 'Open notes'), 'what it shows stays');
  doors.push(await listen());
  await until(tab, 'that it is back', 'Appliance can’t be reached', false);
  assert.ok(await says(tab, 'Open notes'));
  assert.equal(site.visits, 1);

  await cut();
  await tab.run('window.old = true');
  doors.push(await listen({ ...files, build: 'build-2' }));
  await showsUp(tab, 'Appliance was updated');
  // It was, once. The files here are still the old ones, which another time does not change.
  assert.equal(await tab.run('window.old'), undefined);
  assert.equal(await tab.run('performance.getEntriesByType("navigation")[0].type'), 'reload');
  await tab.run('window.old = true');
  await new Promise((done) => setTimeout(done, 500));
  assert.equal(await tab.run('window.old'), true);
  assert.ok(await says(tab, 'Reload'));
});

test('a page whose key is over says so, and the next one has another', { skip }, async (t) => {
  const { way, tab, enter, asked, sessions, open } = await start(t);
  await enter();
  await get(way, '/worker.js', { 'Service-Worker': 'script' });
  await showsUp(tab, 'Another program was in this browser');
  assert.equal(await ofKey(tab, '!!key'), false);
  await open();
  await showsUp(tab, 'Allow this browser on your computer');
  assert.notEqual(asked[1].code, asked[0].code);
  asked[1].say(true);
  await showsUp(tab, 'Journal');
  assert.equal(sessions.guests()[0].code, asked[1].code);
  assert.deepEqual(tab.faults, []);
});

test('a worker of another program is put out, and with it the key that it could use', { skip }, async (t) => {
  const { way, tab, enter, sessions, asked, doors, listen, open } = await start(t);
  await enter();
  await doors.pop()!.close();
  // For a moment there is another program at this address. Its worker lets everything through, so nothing can be seen of it.
  const other = createServer((request, response) => {
    const isWorker = request.url === '/worker.js';
    response.writeHead(200, { 'Content-Type': isWorker ? 'text/javascript' : 'text/html' });
    response.end(isWorker ? 'onfetch = () => {};' : '<!doctype html><title>Other</title>');
  }).listen(way.port, '127.0.0.1');
  await new Promise((done) => other.once('listening', done));
  await tab.go(`${way.origin}/plant`);
  await tab.run(
    `navigator.serviceWorker.register('/worker.js').then(() => navigator.serviceWorker.ready).then(() => null)`
  );
  other.closeAllConnections();
  await new Promise((done) => other.close(done));
  doors.push(await listen());
  await open();
  await showsUp(tab, 'Allow this browser on your computer');
  assert.equal(await tab.run('navigator.serviceWorker.getRegistrations().then((all) => all.length)'), 0);
  assert.notEqual(asked[1].code, asked[0].code);
  assert.ok(!sessions.guests().some(({ code }) => code === asked[1].code));
});

const WIPE = `new Promise((done, failed) => { const gone = indexedDB.deleteDatabase('${KEPT_IN}'); gone.onsuccess = () => done(null); gone.onblocked = failed; })`;
/** Each with the right name next to it, unless it is given another. */
const put = (value: string) => `async (kept) => {
  const made = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign', 'verify']);
  let value = ${value};
  if (value.publicKey?.extractable) value = { x: (await crypto.subtle.exportKey('jwk', value.publicKey)).x, ...value };
  const all = kept.transaction('keys', 'readwrite').objectStore('keys');
  await new Promise((done) => (all.put(value, 'own').onsuccess = done));
  return null;
}`;
const other = (how: string, can = false, uses = `['sign', 'verify']`) =>
  `await crypto.subtle.generateKey(${how}, ${can}, ${uses})`;
const P256 = `{ name: 'ECDSA', namedCurve: 'P-256' }`;

test('whatever is where the key is kept, the browser gets in with one of its own', { skip }, async (t) => {
  const { tab, enter, open, sessions, asked } = await start(t);
  const left = {
    'no key': inKept(put('{}')),
    'a word': inKept(put(`'x'`)),
    'halves of two': inKept(put(`{ privateKey: made.privateKey, publicKey: (${other(P256)}).publicKey }`)),
    'another kind': inKept(put(other(`{ name: 'ECDSA', namedCurve: 'P-384' }`))),
    'one that can be read out': inKept(put(other(P256, true))),
    'one with the name of another': inKept(put(`{ ...made, x: 'x' }`)),
    'a public half that cannot be read': inKept(
      put(
        `{ privateKey: made.privateKey, publicKey: await crypto.subtle.importKey('raw', await crypto.subtle.exportKey('raw', made.publicKey), ${P256}, false, ['verify']) }`
      )
    ),
    'a newer database': inKept('async () => null', 2),
    'a database with nothing in it': inKept('async () => null', 1, ''),
  };
  await enter();
  const codes = [asked.at(-1)!.code];
  for (const [what, leave] of Object.entries(left)) {
    sessions.endAll('ended');
    await tab.run(WIPE);
    await tab.run(leave);
    await enter();
    codes.push(asked.at(-1)!.code);
    assert.equal(new Set(codes).size, codes.length, what);
    assert.equal(await ofKey(tab, 'key.privateKey.extractable'), false, what);
    // It is kept, so the next page is known.
    await open();
    await showsUp(tab, 'Journal');
    assert.equal(asked.length, codes.length, what);
  }
});

test('a tab whose key is over leaves the one that another tab has by now', { skip }, async (t) => {
  const { way, tab, enter, asked, open } = await start(t);
  await enter();
  const [first] = asked;
  await tab.run(inKept(put('made')));
  await get(way, '/worker.js', { 'Service-Worker': 'script' });
  await showsUp(tab, 'Another program was in this browser');
  assert.equal(await ofKey(tab, '!!key'), true);
  await open();
  await showsUp(tab, 'Allow this browser on your computer');
  assert.notEqual(asked[1].code, first.code);
});

/** What the page waits ten seconds for, it waits one for. */
const SOONER = `const wait = setTimeout; window.setTimeout = (does, ms, ...its) => wait(does, ms === 10000 ? 1000 : ms, ...its);`;

test('a page says so if something holds on to where the key is kept', { skip }, async (t) => {
  const { tab, open, asked } = await start(t);
  await tab.first!(SOONER);
  const hold = (version: number, then = '') =>
    `indexedDB.open('${KEPT_IN}', ${version}).onsuccess = ({ target }) => { window.held = target.result; ${then} };`;
  // The second is on its way out, and nobody gets at it until then.
  for (const held of [hold(2), hold(2, `indexedDB.deleteDatabase('${KEPT_IN}');`)]) {
    await tab.first!(held);
    await open();
    await showsUp(tab, 'Connecting to Appliance…');
    await showsUp(tab, 'This browser can’t be used');
  }
  assert.equal(asked.length, 0);
});

test('a slow browser keeps its key', { skip }, async (t) => {
  const { tab, enter, open, asked } = await start(t);
  await enter();
  await tab.first!(`
    const { set } = Object.getOwnPropertyDescriptor(IDBRequest.prototype, 'onsuccess');
    Object.defineProperty(IDBOpenDBRequest.prototype, 'onsuccess', {
      set(does) { set.call(this, (event) => setTimeout(() => does.call(this, event), sessionStorage.slow ?? 0)); },
    });
  `);
  await tab.run('sessionStorage.slow = 4000');
  await open();
  await showsUp(tab, 'Journal');
  // So slow that it is given up. The key is there the next time.
  await tab.first!(SOONER);
  await tab.run('sessionStorage.slow = 60000');
  await open();
  await showsUp(tab, 'This browser can’t be used');
  await tab.run('sessionStorage.clear()');
  await open();
  await showsUp(tab, 'Journal');
  assert.equal(asked.length, 1);
});

test('a page waits for one that is only a moment longer at the key', { skip }, async (t) => {
  const { tab, enter } = await start(t);
  await tab.first!(
    `if (location.search.startsWith('?open=')) indexedDB.open('${KEPT_IN}', 2).onsuccess = ({ target }) => setTimeout(() => target.result.close(), 500);`
  );
  await enter();
});

test('a worker that cannot be put out does not keep the page from starting', { skip }, async (t) => {
  const { tab, open } = await start(t);
  for (const never of ['async () => false', '() => new Promise(() => {})']) {
    await tab.first!(`navigator.serviceWorker.getRegistrations = async () => [{ unregister: ${never} }];`);
    await open();
    if (never.includes('Promise')) await showsUp(tab, 'Connecting to Appliance…');
    // The key goes each time, so nobody gets in. But the page says something, and is not loaded again for ever.
    await showsUp(tab, 'Open this page from Appliance');
    await tab.run('window.old = true');
    await new Promise((done) => setTimeout(done, 1500));
    assert.equal(await tab.run('window.old'), true);
  }
});
