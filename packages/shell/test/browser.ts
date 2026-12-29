/**
 * Real browsers to open a page in, without a window where they can: Chrome over its own
 * protocol, which tells more, and Firefox and Safari through what their makers have for tests.
 */

import { spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { after, type TestContext } from 'node:test';
import { freePort } from './serving.ts';

export interface Tab {
  /** With its version. */
  readonly browser: string;
  /** Errors in the page, and what its policy did not let it do. Only Chrome tells. */
  readonly faults: string[];
  /** Every address that a page of it was at. Only Chrome tells. */
  readonly been: string[];
  go(address: string): Promise<void>;
  /** The value of an expression in the page, or of what it promises. */
  run<T>(expression: string): Promise<T>;
  /** As a person does, with a mouse. */
  press?(x: number, y: number): Promise<void>;
  /** Run this in every page before anything of its own. Only Chrome does. */
  first?(script: string): Promise<void>;
}

const onPath = (name: string) =>
  (process.env.PATH ?? '')
    .split(delimiter)
    .flatMap((folder) => [join(folder, name), join(folder, `${name}.exe`)])
    .find((file) => existsSync(file));
const CHROME = [
  process.env.CHROME,
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
  onPath('google-chrome'),
].find((file) => file && existsSync(file));
/** There is a screen, and nobody sits at it. Safari can't do without a window, and Chrome is tried with one too. */
const isAlone = !!process.env.CI && process.platform === 'darwin';
const SAFARI = isAlone ? '/usr/bin/safaridriver' : undefined;
const GECKO = onPath('geckodriver');

/** How to open each browser that there is here. */
export const browsers: Record<string, (t: TestContext) => Promise<Tab>> = {
  ...(CHROME && { Chrome: (t) => openChrome(t, CHROME) }),
  ...(GECKO && {
    Firefox: (t) => openByDriver(t, GECKO, { 'moz:firefoxOptions': { args: ['-headless'] } }),
  }),
  ...(SAFARI && { Safari: (t) => openByDriver(t, SAFARI, { browserName: 'safari' }) }),
};

async function end(program: ChildProcess): Promise<void> {
  if (program.exitCode !== null || program.signalCode !== null) return;
  const gone = once(program, 'exit');
  program.kill();
  await gone;
}

async function openChrome(t: TestContext, path: string): Promise<Tab> {
  const profile = mkdtempSync(join(tmpdir(), 'serve-chrome-'));
  const flags = ['--remote-debugging-port=0', `--user-data-dir=${profile}`, '--no-first-run'];
  // One window can be over another, and what is not painted takes no press.
  flags.push('--disable-backgrounding-occluded-windows');
  if (!isAlone) flags.push('--headless=new');
  const program = spawn(path, [...flags, 'about:blank'], { stdio: ['ignore', 'ignore', 'pipe'] });
  t.after(async () => {
    await end(program);
    rmSync(profile, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
  });
  const address = await new Promise<string>((found, failed) => {
    let said = '';
    program.stderr.on('data', (some) => {
      const its = /ws:\/\/\S+/.exec((said += some));
      if (its) found(its[0]);
    });
    program.on('exit', () => failed(new Error(`${path} ended: ${said}`)));
  });
  const socket = new WebSocket(address);
  await once(socket, 'open');
  t.after(() => socket.close());

  const waiting = new Map<number, (answer: { result: unknown; error?: unknown }) => void>();
  const heard = new Map<string, Set<(its: never) => void>>();
  socket.onmessage = ({ data }) => {
    const said = JSON.parse(data);
    waiting.get(said.id)?.(said);
    waiting.delete(said.id);
    for (const hear of heard.get(said.method) ?? []) hear(said.params as never);
  };
  const on = <T>(method: string, hear: (its: T) => void) => {
    if (!heard.has(method)) heard.set(method, new Set());
    heard.get(method)!.add(hear);
  };
  let calls = 0;
  const call = <T>(method: string, params: object = {}, sessionId?: string) =>
    new Promise<T>((done, failed) => {
      waiting.set(++calls, ({ result, error }) =>
        error ? failed(new Error(`${method}: ${JSON.stringify(error)}`)) : done(result as T)
      );
      socket.send(JSON.stringify({ id: calls, method, params, sessionId }));
    });
  const { targetId } = await call<{ targetId: string }>('Target.createTarget', { url: 'about:blank' });
  const { sessionId } = await call<{ sessionId: string }>('Target.attachToTarget', { targetId, flatten: true });
  const send = <T>(method: string, params: object = {}) => call<T>(method, params, sessionId);
  const { product } = await call<{ product: string }>('Browser.getVersion');

  const faults: string[] = [];
  const been: string[] = [];
  on<{ exceptionDetails: { text: string; exception?: { description?: string } } }>(
    'Runtime.exceptionThrown',
    ({ exceptionDetails: its }) => faults.push(its.exception?.description ?? its.text)
  );
  on<{ entry: { level: string; source: string; text: string; url?: string } }>(
    'Log.entryAdded',
    ({ entry: { level, source, text, url } }) =>
      (level === 'error' || source === 'security') && faults.push(`${text} ${url ?? ''}`)
  );
  on<{ type: string; args: { value?: unknown; description?: string }[] }>(
    'Runtime.consoleAPICalled',
    ({ type, args }) => type === 'error' && faults.push(args.map((its) => its.description ?? its.value).join(' '))
  );
  on<{ frame: { url: string; parentId?: string } }>(
    'Page.frameNavigated',
    ({ frame }) => frame.parentId ?? been.push(frame.url)
  );
  let isLoaded = () => {};
  on('Page.loadEventFired', () => isLoaded());
  for (const part of ['Page', 'Runtime', 'Log']) await send(`${part}.enable`);
  return {
    ...{ browser: product, faults, been },
    async go(url) {
      const loaded = new Promise<void>((done) => (isLoaded = done));
      const { errorText } = await send<{ errorText?: string }>('Page.navigate', { url });
      if (!errorText) return loaded;
      throw new Error(`${url}: ${errorText}`);
    },
    async run<T>(expression: string) {
      const { result, exceptionDetails: bad } = await send<{
        result: { value: T };
        exceptionDetails?: { text: string; exception?: { description?: string } };
      }>('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true, userGesture: true });
      if (bad) throw new Error(bad.exception?.description ?? bad.text);
      return result.value;
    },
    async press(x, y) {
      for (const type of ['mousePressed', 'mouseReleased'])
        await send('Input.dispatchMouseEvent', { type, x, y, button: 'left', clickCount: 1 });
    },
    first: (source) => send('Page.addScriptToEvaluateOnNewDocument', { source }),
  };
}

type Ask = <T>(method: string, at: string, body?: object) => Promise<T>;
/** One for all tests: Safari's does not always start again right after it ended. */
const drivers = new Map<string, Promise<Ask>>();
const programs: ChildProcess[] = [];
after(() => Promise.all(programs.map(end)));
async function drive(path: string): Promise<Ask> {
  const port = await freePort();
  const program = spawn(path, ['--port', String(port)], { stdio: 'ignore' });
  programs.push(program);
  const headers = { 'Content-Type': 'application/json' };
  const ask: Ask = async <T>(method: string, at: string, body?: object): Promise<T> => {
    const its = { method, headers, body: body && JSON.stringify(body) };
    const answer = await fetch(`http://127.0.0.1:${port}${at}`, its);
    const { value } = (await answer.json()) as { value: T & { error?: string; message?: string } };
    if (!answer.ok) throw new Error(`${method} ${at}: ${value.error} ${value.message}`);
    return value;
  };
  for (const until = Date.now() + 20_000; ; ) {
    const is = await ask<{ ready: boolean }>('GET', '/status').catch(() => null);
    if (is?.ready) break;
    if (Date.now() > until) throw new Error(`${path} does not answer`);
    await new Promise((done) => setTimeout(done, 100));
  }
  return ask;
}

async function openByDriver(t: TestContext, path: string, wants: object): Promise<Tab> {
  if (!drivers.has(path)) drivers.set(path, drive(path));
  const ask = await drivers.get(path)!;
  const { sessionId, capabilities } = await ask<{ sessionId: string; capabilities: Record<string, string> }>(
    'POST',
    '/session',
    { capabilities: { alwaysMatch: wants } }
  );
  const at = `/session/${sessionId}`;
  t.after(() => ask('DELETE', at).catch(() => undefined));
  await ask('POST', `${at}/timeouts`, { script: 60_000, pageLoad: 60_000 });
  return {
    browser: `${capabilities.browserName} ${capabilities.browserVersion}`,
    ...{ faults: [], been: [] },
    async go(url) {
      await ask('POST', `${at}/url`, { url });
    },
    async run<T>(expression: string) {
      const script = `const done = arguments[0];
        Promise.resolve().then(() => (${expression})).then((value) => done({ value }), (error) => done({ error: String(error) }));`;
      const its = await ask<{ value: T; error?: string }>('POST', `${at}/execute/async`, { script, args: [] });
      if (its.error) throw new Error(its.error);
      return its.value;
    },
  };
}
