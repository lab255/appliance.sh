// Experiment only. The web build in Chromium: the same screens as shots.ts, by
// clicking and typing in the page. It drives the browser over its debug port.
//
//   node spike/web.mjs <out>            screenshots
//   node spike/web.mjs --serve <port>   only serve dist/

import { spawn } from 'node:child_process';
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { extname, join, normalize } from 'node:path';
import { fileURLToPath } from 'node:url';

const dist = fileURLToPath(new URL('../dist', import.meta.url));
const TYPES = {
  '.html': 'text/html',
  '.js': 'text/javascript',
  '.css': 'text/css',
  '.wasm': 'application/wasm',
  '.png': 'image/png',
};
let asked = 0;
const server = createServer((request, response) => {
  const path = normalize(new URL(request.url, 'http://x').pathname).replaceAll('\\', '/');
  if (path === '/sample.html') asked++;
  if (path === '/asked') return response.end(String(asked));
  const file = join(dist, path === '/' ? 'index.html' : path);
  if (!file.startsWith(dist) || !existsSync(file)) return response.writeHead(404).end();
  response
    .writeHead(200, { 'content-type': TYPES[extname(file)] ?? 'application/octet-stream' })
    .end(readFileSync(file));
});
const [out, port] = process.argv.slice(2);
await new Promise((ready) => server.listen(out === '--serve' ? Number(port) : 0, '127.0.0.1', ready));
if (out !== '--serve') await shots().finally(() => server.close());

async function shots() {
  mkdirSync(out, { recursive: true });
  const say = (text) => {
    console.log(text);
    appendFileSync(join(out, 'steps.txt'), `${text}\n`);
  };
  const check = (what, ok) => say(`${ok ? 'PASS' : 'FAIL'} ${what}`);
  const browser = [
    process.env.CHROME,
    '/usr/bin/google-chrome',
    '/usr/bin/chromium',
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  ].find((path) => path && existsSync(path));
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  // A Linux runner may refuse Chromium its sandbox. All it opens is our own page.
  let child, active;
  for (const more of [[], ...(process.platform === 'linux' ? [['--no-sandbox']] : [])]) {
    const profile = mkdtempSync(join(tmpdir(), 'spike-web-'));
    active = join(profile, 'DevToolsActivePort');
    let said = '';
    child = spawn(
      browser,
      [
        '--headless=new',
        '--remote-debugging-port=0',
        `--user-data-dir=${profile}`,
        '--no-first-run',
        '--window-size=1120,760',
        ...more,
        'about:blank',
      ],
      { stdio: ['ignore', 'ignore', 'pipe'] }
    );
    child.stderr.on('data', (d) => (said += d));
    for (let n = 0; n < 200 && !existsSync(active) && child.exitCode === null && !child.signalCode; n++)
      await wait(100);
    if (existsSync(active)) break;
    say(`${browser} ${more} did not start: ${said.slice(0, 1500)}`);
    child.kill();
  }
  const debug = readFileSync(active, 'utf8').split('\n')[0];
  const version = await (await fetch(`http://127.0.0.1:${debug}/json/version`)).json();
  say(`browser ${version.Browser}`);
  const [tab] = (await (await fetch(`http://127.0.0.1:${debug}/json`)).json()).filter((t) => t.type === 'page');
  const socket = new WebSocket(tab.webSocketDebuggerUrl);
  await new Promise((r) => (socket.onopen = r));
  let id = 0;
  const waiting = new Map();
  socket.onmessage = ({ data }) => {
    const message = JSON.parse(data);
    if (message.id) {
      waiting.get(message.id)?.(message);
      waiting.delete(message.id);
    } else if (message.method === 'Runtime.exceptionThrown')
      say(`FAIL page error: ${message.params.exceptionDetails.exception?.description}`);
  };
  const send = (method, params = {}) =>
    new Promise((resolve, reject) => {
      waiting.set(++id, (m) => (m.error ? reject(new Error(`${method}: ${m.error.message}`)) : resolve(m.result)));
      socket.send(JSON.stringify({ id, method, params }));
    });
  const page = async (expression) => {
    const { result, exceptionDetails } = await send('Runtime.evaluate', {
      expression,
      awaitPromise: true,
      returnByValue: true,
    });
    if (exceptionDetails) throw new Error(exceptionDetails.exception?.description ?? exceptionDetails.text);
    return result.value;
  };
  const size = (width, height) =>
    send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: false });
  /** The middle of what has this test id, or shows exactly this text. */
  const find = (what) =>
    page(`(() => {
      const what = ${JSON.stringify(what)};
      const byId = [...document.querySelectorAll('[data-testid="' + what + '"]')];
      const all = byId.length ? byId : [...document.querySelectorAll('#app *')].filter((e) => (e.innerText ?? '').trim() === what || e.ariaLabel === what);
      const seen = all.map((e) => e.getBoundingClientRect()).filter((r) => r.width > 0 && r.height > 0);
      const r = seen.sort((a, b) => a.width * a.height - b.width * b.height)[0];
      return r ? { x: r.x + r.width / 2, y: r.y + r.height / 2, left: r.x, top: r.y } : null;
    })()`);
  const click = async (what, button = 'left', at) => {
    let place = null;
    for (let n = 0; n < 40 && !(place = await find(what)); n++) await wait(100);
    if (!place) throw new Error(`nothing to click: ${what}`);
    const [x, y] = at ? [place.left + at[0], place.top + at[1]] : [place.x, place.y];
    await send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y });
    for (const type of ['mousePressed', 'mouseReleased'])
      await send('Input.dispatchMouseEvent', {
        type,
        x,
        y,
        button,
        buttons: type === 'mousePressed' ? (button === 'left' ? 1 : 2) : 0,
        clickCount: 1,
      });
    await wait(400);
  };
  const key = async (name, code) => {
    await send('Input.dispatchKeyEvent', {
      type: 'keyDown',
      key: name,
      code: name,
      windowsVirtualKeyCode: code,
      ...(code === 13 ? { text: '\r' } : {}),
    });
    await send('Input.dispatchKeyEvent', { type: 'keyUp', key: name, code: name, windowsVirtualKeyCode: code });
  };
  const type = (text) => send('Input.insertText', { text });
  const shot = async (name, settle = 900) => {
    await wait(settle);
    const { data } = await send('Page.captureScreenshot', { format: 'png' });
    writeFileSync(join(out, `${name}.png`), Buffer.from(data, 'base64'));
    check(`screenshot ${name}`, true);
  };
  /** One screen that cannot be reached does not lose the rest. */
  const part = async (name, work) => {
    try {
      await work();
    } catch (error) {
      check(`${name}: ${error.message}`, false);
      await shot(`${name}-failed`).catch(() => undefined);
    }
  };
  try {
    await send('Runtime.enable');
    await send('Page.enable');
    await size(1120, 760);
    await send('Page.navigate', { url: `http://127.0.0.1:${server.address().port}/index.html` });
    for (let n = 0; n < 100 && !(await find('Corner Shop').catch(() => null)); n++) await wait(100);
    await part('01-catalogue', async () => {
      await click('Catalogue');
      await click('Browse');
      await shot('01-catalogue');
    });
    await part('03-install', async () => {
      await click('browse.photo-sorter.get');
      await shot('03a-install-publisher');
      await click('consent.cancel');
      await click('browse.recipe-box.get');
      await shot('03b-install-needs');
      await click('consent.agree');
      await wait(1000);
    });
    await part('04-installed', async () => {
      await wait(6000); // The toast, which says the same word, goes.
      await click('Installed');
      await shot('04-installed');
    });
    await part('13-app-page', async () => {
      await click('installed.journal.open');
      await shot('13-app-page-webview', 2000);
    });
    await part('05-board', async () => {
      await click('Workspace');
      await click('Corner Shop').catch(() => undefined);
      await shot('05-board', 5500);
    });
    await part('06-terminal', async () => {
      for (const text of ['pnpm run test', 'pnpm run lint']) {
        await click('shell.input');
        await type(text);
        await key('Enter', 13);
        await wait(500);
      }
      for (const block of ['tests', 'lint', 'server']) await click(`block.${block}.run`);
      await shot('06-terminal');
    });
    await part('07-comment', async () => {
      await click('block.tests', 'right', [160, 60]);
      await type('Say how long it took');
      check(
        'a right click opened a comment, and typing reached it',
        await page(`[...document.querySelectorAll('textarea')].some((t) => t.value === 'Say how long it took')`)
      );
      await shot('07-comment');
      await key('Escape', 27);
    });
    await part('08-settings', async () => {
      await click('Settings');
      await shot('08-settings');
    });
    await part('10-customize', async () => {
      await click('Corner Shop');
      await click('window.customize');
      await shot('10-customize');
      await click('window.customize');
    });
    await part('11-agents', async () => {
      await click('Agents');
      await shot('11-agents');
    });
    await part('12-alert', async () => {
      await click('Corner Shop');
      await click('window.shut-down');
      await shot('12-alert');
      await key('Escape', 27);
    });
    await part('09-narrow', async () => {
      await size(420, 700);
      await shot('09a-narrow-board');
      await click('Catalogue');
      await shot('09b-narrow-catalogue');
      await size(1120, 760);
      await click('Settings');
      await size(420, 700);
      await shot('09c-narrow-settings');
    });
  } finally {
    child.kill();
  }
}
