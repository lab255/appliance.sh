import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { duplexPair } from 'node:stream';
import { test, type TestContext } from 'node:test';
import { BrowserAsks, type Does, type Shows } from '../src/browser-asks.ts';
import { DesktopBrowsers } from '../src/desktop-browsers.ts';
import { DesktopHost } from '../src/desktop-host.ts';
import { talkOver } from '../src/talk.ts';

const shows: Shows = { yes: () => true, tell() {}, now() {} };

/** With a command that does `script`, and writes down each time what it was asked for. */
function command(t: TestContext, script: string) {
  const folder = mkdtempSync(join(tmpdir(), 'cli-'));
  t.after(() => rmSync(folder, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 }));
  const [cli, log] = [join(folder, 'cli.mjs'), join(folder, 'log')];
  const note = `import { appendFileSync } from 'node:fs';
const asked = process.argv.slice(2).join(' ');
appendFileSync(${JSON.stringify(log)}, asked + '\\n');\n`;
  writeFileSync(cli, note + script);
  const lines = () => (existsSync(log) ? readFileSync(log, 'utf8').trim().split('\n') : []);
  return { cli: [process.execPath, cli], lines };
}

test('it signs this computer in with the command, and stops that with it', async (t) => {
  const { cli, lines } = command(
    t,
    `if (asked === 'account status --json') console.log('{"signedIn":false}');
if (asked === 'account login') { console.error('Sign-in expired'); process.exit(1); }`
  );
  const its = new DesktopBrowsers(cli);
  assert.equal(await its.isSignedIn(), false);
  await assert.rejects(its.signIn(), { message: 'Sign-in expired' });
  await its.stopSignIn();
  assert.deepEqual(lines(), ['account status --json', 'account login', 'account logout']);

  const other = command(
    t,
    `if (asked.endsWith('--json')) console.log('{"signedIn":true,"subject":"someone","signIn":"1"}');`
  );
  const signed = new DesktopBrowsers(other.cli);
  assert.equal(await signed.isSignedIn(), true);
  await signed.signIn();
  // It would let nobody in.
  const old = command(t, `console.log('{"signedIn":true,"subject":"someone"}');`);
  await assert.rejects(new DesktopBrowsers(old.cli).isSignedIn(), /too old for this/);
});

test('a sign-in that waits ends with the window', async (t) => {
  const { cli, lines } = command(t, 'setInterval(() => {}, 1000);');
  const its = new DesktopBrowsers(cli);
  const waits = its.signIn();
  while (!lines().length) await new Promise((done) => setTimeout(done, 10));
  its.close();
  await assert.rejects(waits);
});

test('all else is asked of the program that opened the window', async () => {
  const [here, there] = duplexPair();
  const done: unknown[] = [];
  const does: Does = {
    state: () => ({ on: true, isTooOld: false, use: 'on', guests: [], problems: [] }),
    choose: (on) => void done.push(on),
    address: async () => 'http://localhost:1/',
    takeBack: (address) => void done.push(address),
    end: (code) => void done.push(code),
  };
  const asks = new BrowserAsks(assert.fail, () => does);
  asks.add(there, () => null);
  const its = new DesktopBrowsers([], (shows) => talkOver(here, shows));
  await assert.rejects(its.address(), { message: 'Appliance has to be opened again' });
  const now = new Promise((heard) => its.begin({ ...shows, now: heard }));
  assert.deepEqual(await now, does.state());
  assert.equal(await asks.yes({ browser: 'Chrome', code: 'K7QM-2XTR' }), true);
  await its.choose(true);
  assert.equal(await its.address(), 'http://localhost:1/');
  await its.takeBack('http://localhost:1/');
  await its.end(null);
  assert.deepEqual(done, [true, 'http://localhost:1/', null]);
});

test('a window that no such program opened has none of it', () => {
  assert.equal(new DesktopHost({ cli: ['not-there'] }).browsers, undefined);
});
