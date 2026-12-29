import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { duplexPair } from 'node:stream';
import { test, type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import type { Applet, Prefs } from '../src/applets.ts';
import { BrowserAsks, type Does, type Keeps, type Shows, type State } from '../src/browser-asks.ts';
import { PORT, thisComputer } from '../src/serve/ways.ts';
import { talkOver } from '../src/talk.ts';
import { freePort, get, writePage } from './serving.ts';

const question = { browser: 'Chrome', code: 'K7QM-2XTR' } as const;
const settle = () => new Promise((done) => setTimeout(done, 20));

const state: State = { on: false, isTooOld: false, use: 'off', guests: [], problems: [] };
/** What it does for a window that asks for nothing. */
const nothing = (): Does => ({
  ...{
    state: () => state,
    choose: () => assert.fail(),
    address: assert.fail,
    takeBack: assert.fail,
    end: () => assert.fail(),
  },
});

/** A window that says yes, and keeps what it was asked. */
function window(asks: BrowserAsks, applet: Applet | null, shows: Partial<Shows> = {}) {
  const [here, there] = duplexPair();
  const asked: unknown[] = [];
  asks.add(there, () => applet);
  const talk = talkOver<Shows, Keeps>(here, {
    yes: (its, over) => (asked.push(its), shows.yes ? shows.yes(its, over) : true),
    tell: (its) => (asked.push(its), shows.tell?.(its)),
    now: (its) => shows.now?.(its),
  });
  const close = () => (here.destroy(), there.destroy());
  return { asked, talk, close, here };
}

test('a window with the Catalogue asks, and no other', async () => {
  const asks = new BrowserAsks(() => assert.fail('there is one'), nothing);
  const all = [window(asks, 'workspace'), window(asks, null)];
  for (const { talk } of all) await talk.ask('ready');
  assert.equal(await asks.yes(question), true);
  await asks.tell('Firefox');
  assert.deepEqual(
    all.map(({ asked }) => asked),
    [[], [question, 'Firefox']]
  );
});

test('if there is none it is opened, and asked once it is there', async () => {
  let opened = 0;
  const asks = new BrowserAsks(() => void opened++, nothing);
  await window(asks, 'workspace').talk.ask('ready');
  const [answer, told] = [asks.yes(question), asks.tell('Chrome')];
  const one = window(asks, 'catalogue');
  await settle();
  assert.deepEqual(one.asked, [], 'it can’t ask yet');
  await one.talk.ask('ready');
  assert.equal(await answer, true);
  await told;
  assert.equal(opened, 2);

  // One that opens just now is waited for.
  one.close();
  await settle();
  const next = window(asks, null);
  const later = asks.yes(question);
  await settle();
  assert.deepEqual([next.asked, opened], [[], 2]);
  await next.talk.ask('ready');
  assert.equal(await later, true);
});

test('a message can come in pieces, and two at once', async () => {
  const asks = new BrowserAsks(() => undefined, nothing);
  const [here, there] = duplexPair();
  asks.add(there, () => null);
  let said = '';
  here.setEncoding('utf8').on('data', (some) => (said += some));
  here.write('{"ask":"rea');
  await settle();
  here.write('dy","id":1}\n{"ask":"ready","id":2}\n');
  await settle();
  const lines = said.trimEnd().split('\n');
  assert.deepEqual(
    lines.filter((line) => !line.includes('"ask"')),
    ['{"said":1}', '{"said":2}']
  );
});

test('it is no yes if no window comes, or it goes away', async () => {
  const asks = new BrowserAsks(() => undefined, nothing, 50);
  await assert.rejects(asks.yes(question), { message: 'no window is there to ask in' });

  const never = () => new Promise<never>(() => {});
  const one = window(asks, null, { yes: never, tell: never });
  await one.talk.ask('ready');
  const [answer, told] = [asks.yes(question), asks.tell('Chrome')];
  await settle();
  one.close();
  await assert.rejects(answer);
  await assert.rejects(told);
  await assert.rejects(asks.yes(question), { message: 'no window is there to ask in' }, 'it is not asked again');

  const broken = window(asks, null, { yes: never });
  await broken.talk.ask('ready');
  const asked = asks.yes(question);
  broken.here.write('not a message\n');
  await assert.rejects(asked);
});

test('a question that is over goes from the window, and no window is opened for it', async () => {
  let isOver = false;
  let opened = 0;
  const asks = new BrowserAsks(() => void opened++, nothing);
  const over = new AbortController();
  const early = asks.yes(question, over.signal);
  over.abort();
  await assert.rejects(early);
  await assert.rejects(asks.yes(question, over.signal));
  assert.equal(opened, 1, 'only for the first');

  const yes: Shows['yes'] = (_its, gone) => new Promise(() => gone!.addEventListener('abort', () => (isOver = true)));
  await window(asks, null, { yes }).talk.ask('ready');
  const again = new AbortController();
  const asked = asks.yes(question, again.signal);
  await settle();
  again.abort();
  await assert.rejects(asked);
  await settle();
  assert.equal(isOver, true);
});

test('every window hears how it is, once it is there and each time that this changes', async () => {
  let now = state;
  const asks = new BrowserAsks(assert.fail, () => ({ ...nothing(), state: () => now }));
  const heard: unknown[][] = [[], []];
  const [one, other] = heard.map((all, n) =>
    window(asks, n ? 'workspace' : null, { now: (its) => void all.push(its) })
  );
  await one.talk.ask('ready');
  now = { ...state, on: true, isTooOld: false, use: 'on' };
  asks.changed();
  await settle();
  assert.deepEqual(heard, [[state, now], []]);
  await other.talk.ask('ready');
  await settle();
  assert.deepEqual(heard[1], [now]);
});

test('what a window asks for is done, and it hears if that did not work', async () => {
  const done: unknown[] = [];
  const asks = new BrowserAsks(assert.fail, () => ({
    ...nothing(),
    choose(on) {
      if (on) throw new Error('it can’t be kept');
      done.push('off');
    },
    address: async () => 'http://localhost:1/?open=x',
    takeBack: (address) => void done.push(address),
    end: (code) => void done.push(code),
  }));
  const { talk } = window(asks, null);
  assert.equal(await talk.ask('address'), 'http://localhost:1/?open=x');
  await talk.ask('takeBack', 'http://localhost:1/?open=x');
  await talk.ask('end', 'K7QM-2XTR');
  await talk.ask('end', null);
  await talk.ask('choose', false);
  await assert.rejects(talk.ask('choose', true), { message: 'it can’t be kept' });
  assert.deepEqual(done, ['http://localhost:1/?open=x', 'K7QM-2XTR', null, 'off']);
});

/** All of it, as a person opens it, with a window that does `script`. The port is another one, only in this copy. */
async function launch(t: TestContext, prefs: object, script: string, args: string[] = [], env: object = {}) {
  const root = mkdtempSync(join(tmpdir(), 'keeper-'));
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 }));
  const source = fileURLToPath(new URL('..', import.meta.url));
  for (const folder of ['src', 'bin']) cpSync(join(source, folder), join(root, folder), { recursive: true });
  mkdirSync(join(root, 'node_modules'));
  symlinkSync(join(source, 'node_modules/ws'), join(root, 'node_modules/ws'), 'junction');
  cpSync(writePage(t), join(root, 'dist/desktop'), { recursive: true });
  writeFileSync(join(root, 'package.json'), '{"type":"module"}');
  const way = thisComputer(await freePort());
  const ways = join(root, 'src/serve/ways.ts');
  const text = readFileSync(ways, 'utf8');
  assert.equal(text.split(`= ${PORT};`).length, 2);
  writeFileSync(ways, text.replace(`= ${PORT};`, `= ${way.port};`));
  // One that has much to do when it ends.
  const program = join(root, 'bin/serve.mjs');
  const slow = "process.on('disconnect', () => (console.log('the server ends'), setTimeout(end, 300)));";
  const its = readFileSync(program, 'utf8').replace("process.on('disconnect', end);", slow);
  writeFileSync(program, `${its}\nconsole.log('the server ran');`);
  writeFileSync(
    join(root, 'bin/window.mjs'),
    `import { talkWithKeeper, whenToEnd } from '../src/windows.ts';
const applet = process.env.APPLIANCE_SHELL_APPLET || 'both';
const say = (what) => console.log(applet + ' ' + what);
whenToEnd(() => process.exit(0));
const timer = setInterval(() => {}, 1000);
${script}`
  );
  const home = join(root, 'home');
  mkdirSync(join(home, '.appliance'), { recursive: true });
  writeFileSync(join(home, '.appliance/shell-window.json'), JSON.stringify(prefs));
  const child = spawn(process.execPath, [join(root, 'bin/appliance-shell.mjs'), ...args], {
    env: { ...process.env, HOME: home, USERPROFILE: home, APPLIANCE_CLI: '["not-there"]', ...env },
    stdio: ['pipe', 'pipe', 'inherit'],
  });
  t.after(() => child.kill('SIGKILL'));
  let out = '';
  child.stdout.on('data', (some) => (out += some));
  const until = async (what: string) => {
    while (!out.includes(what)) await once(child.stdout, 'data');
  };
  const status = async () => (await get(way, '/'))?.status ?? null;
  const reaches = async (wanted: number | null) => {
    while ((await status()) !== wanted) await settle();
  };
  const kept = () => JSON.parse(readFileSync(join(home, '.appliance/shell-window.json'), 'utf8')) as Prefs;
  return { child, way, until, status, reaches, kept, out: () => out };
}
const unix = { skip: process.platform === 'win32' && 'it is not there on Windows' };

test('the server runs only once it was used, for as long as Appliance does', unix, async (t) => {
  const [on, off, never, demo] = await Promise.all([
    launch(t, { browser: 'on' }, `say('is open');`),
    launch(t, { browser: 'off' }, `say('is open');`),
    launch(t, {}, `say('is open');`),
    launch(t, { browser: 'on' }, `say('is open ' + talkWithKeeper({}));`, ['--demo']),
  ]);
  await Promise.all([on.reaches(200), off.reaches(404), never.until('is open'), demo.until('is open null')]);
  for (const { child, status, until } of [on, off, never, demo]) {
    const [exit, close] = [once(child, 'exit'), once(child, 'close')];
    child.kill('SIGTERM');
    if (child === on.child || child === off.child) {
      await until('the server ends');
      // Told once more, it waits for that all the same.
      child.kill('SIGTERM');
    }
    await exit;
    assert.equal(await status(), null, 'by then the port is let go of');
    await close;
  }
  // One that was only on its way says so, too, as it ends.
  const ran = [on, off, never, demo].map(({ out }) => out().includes('the server ran'));
  assert.deepEqual(ran, [true, true, false, false]);
});

test('if the program that started it is gone by then, it opens no window and starts no server', unix, async (t) => {
  const it = await launch(t, { browser: 'on' }, `say('is open');`, [], { APPLIANCE_SHELL_LAUNCHER: '1' });
  await once(it.child, 'close');
  assert.deepEqual([it.child.exitCode, it.out()], [0, '']);
});

test('a window turns it on and off, for the next time too', unix, async (t) => {
  const it = await launch(
    t,
    { workspace: true },
    `const heard = [];
const talk = talkWithKeeper({ now: (its) => heard.push(its.on + ' ' + its.use) });
await talk.ask('ready');
const hears = async (what) => {
  while (heard.at(-1) !== what) await new Promise((done) => setTimeout(done, 5));
};
await hears('false off');
await talk.ask('choose', true);
await hears('true on');
say('got ' + (await talk.ask('address')));
await new Promise((done) => process.stdin.once('data', done));
await talk.ask('choose', false);
await hears('false holding');
say('got ' + (await talk.ask('address')));`
  );
  await it.until(`got ${it.way.origin}/?open=`);
  assert.deepEqual([it.kept().browser, it.kept().workspace], ['on', true]);
  assert.equal(await it.status(), 200);
  it.child.stdin!.write('on\n');
  await it.until('got null');
  await it.reaches(404);
  assert.equal(it.kept().browser, 'off');
});

test('its pipe is for the window alone, and not for what that starts', unix, async (t) => {
  const it = await launch(
    t,
    {},
    `const talk = talkWithKeeper({});
await talk.ask('ready');
const { fstatSync } = await import('node:fs');
say('has ' + fstatSync(4).isSocket());
const { spawn } = await import('node:child_process');
const look = "let is = false; try { is = require('fs').fstatSync(4).isSocket(); } catch {} console.log(is)";
const other = spawn(process.execPath, ['-e', look], { stdio: ['ignore', 'pipe', 'inherit'] });
other.stdout.on('data', (is) => say('gave ' + is));`
  );
  await it.until('has true');
  await it.until('gave ');
  assert.match(it.out(), /gave false/);
});
