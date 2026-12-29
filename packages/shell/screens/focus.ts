// Presses Tab through the web version in a real browser, and looks at the
// pixels round each control that gets the focus: is its ring there on all four
// sides, and can it be told from what is next to it? test/tokens.test.ts reads
// the stylesheets, and can't see that another rule wins or that a parent cuts.
//
//   pnpm run build && pnpm run focus
//
// It needs Chrome, or `CHROME` with the path of another Chromium. CI has it on Linux.

import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { extname, join, normalize } from 'node:path';
import { fileURLToPath } from 'node:url';

const dist = process.argv[2] ?? fileURLToPath(new URL('../dist', import.meta.url));
const chrome =
  process.env.CHROME ??
  { darwin: '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', linux: 'google-chrome' }[
    process.platform as string
  ] ??
  'chrome';
const SYSTEMS = { mac: ['MacIntel', 'macOS'], windows: ['Win32', 'Windows'], linux: ['Linux x86_64', 'Linux'] };
/** What has to have been looked at, or the check itself no longer gets there. */
const EXPECTED = [
  /^Resolve: /,
  /^\d comments? on /,
  /^Give it a machine/,
  /^What should change/,
  /^Cancel$/,
  /^Recipe Box, /,
  /^Get: Recipe Box$/,
  /^Take back: /i,
  /^Fresh today.*Comment 4$/,
];

const TYPES: Record<string, string> = {
  '.html': 'text/html',
  '.js': 'text/javascript',
  '.css': 'text/css',
  '.wasm': 'application/wasm',
};
const server = createServer((request, response) => {
  try {
    const path = normalize(new URL(request.url!, 'http://localhost').pathname);
    const body = readFileSync(join(dist, path));
    response.writeHead(200, { 'content-type': TYPES[extname(path)] ?? 'application/octet-stream' }).end(body);
  } catch {
    response.writeHead(404).end();
  }
}).listen(0, '127.0.0.1');
await once(server, 'listening');
const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;

const profile = mkdtempSync(join(tmpdir(), 'appliance-focus-'));
const browser = spawn(
  chrome,
  ['--headless', '--remote-debugging-port=0', `--user-data-dir=${profile}`, '--no-first-run', 'about:blank'],
  { stdio: ['ignore', 'ignore', 'pipe'] }
);
const socket = new WebSocket(
  await new Promise<string>((found, failed) => {
    let said = '';
    browser.stderr.on('data', (some) => {
      const url = /ws:\/\/\S+/.exec((said += some));
      if (url) found(url[0]);
    });
    browser.on('error', failed);
    browser.on('exit', () => failed(new Error(`${chrome} ended: ${said}`)));
  })
);
await once(socket, 'open');
const waiting = new Map<number, (answer: { result?: unknown; error?: unknown }) => void>();
socket.onmessage = ({ data }) => {
  const answer = JSON.parse(data);
  waiting.get(answer.id)?.(answer);
  waiting.delete(answer.id);
};
let calls = 0;
const call = <T = unknown>(method: string, params: object = {}, sessionId?: string) =>
  new Promise<T>((done, failed) => {
    waiting.set(++calls, ({ result, error }) =>
      error ? failed(new Error(`${method}: ${JSON.stringify(error)}`)) : done(result as T)
    );
    socket.send(JSON.stringify({ id: calls, method, params, sessionId }));
  });

/** Of a window: its width and height. */
type Size = [number, number];
type Rgb = [number, number, number];
interface Look {
  /** The same for one control each time. */
  id: number;
  name: string;
  ours: boolean;
  /** It is in a panel with comments. */
  panel: boolean;
  field: boolean;
  /** It has a ring of its own inside its edge too, which is on its own colours. */
  inside: boolean;
  /** Left, top, right and bottom. */
  box: [number, number, number, number];
  /** How far outside the box the middle of the line is, how wide it should be, and its colour. */
  line: { out: number; least: number; color: Rgb } | null;
}

/** In the page: what has the focus, and where its ring should be by the style it ended up with. */
function look(rest: boolean): Look | null {
  const kept = window as unknown as { ids?: WeakMap<Element, number>; last?: Element; count?: number };
  let at = document.activeElement;
  while (at?.shadowRoot?.activeElement) at = at.shadowRoot.activeElement;
  if (rest) at = kept.last!;
  if (!at || at === document.body || at === document.documentElement) return null;
  kept.last = at;
  kept.ids ??= new WeakMap();
  if (!kept.ids.has(at)) kept.ids.set(at, (kept.count = (kept.count ?? 0) + 1));
  // Chrome shows where the typing is, not all of a tall one.
  if (at.matches('textarea')) at.scrollIntoView({ block: 'nearest' });
  const rgb = (color: string) => (color.match(/[\d.]+/g) ?? []).map(Number);
  const field = at.matches('input:not([type=checkbox]), textarea, select');
  let on = at;
  let line: Look['line'] = null;
  const outlined = (style: CSSStyleDeclaration) => style.outlineStyle === 'solid' && parseFloat(style.outlineWidth) > 0;
  // A field without an edge is in a box, which has the edge, and with the focus a ring too.
  const has = (style: CSSStyleDeclaration) =>
    rest ? parseFloat(style.borderTopWidth) > 0 : outlined(style) || parseFloat(style.borderTopWidth) >= 2;
  if (field) while (on.parentElement && !has(getComputedStyle(on))) on = on.parentElement;
  const style = getComputedStyle(on);
  if (!rest && outlined(style)) {
    const width = parseFloat(style.outlineWidth);
    line = { out: parseFloat(style.outlineOffset) + width / 2, least: 2, color: rgb(style.outlineColor) as Rgb };
  } else if (field) {
    const [r, g, b, a = 1] = rgb(style.borderTopColor);
    const under = rgb(style.backgroundColor);
    const color = [r, g, b].map((v, n) => v * a + under[n] * (1 - a)) as Rgb;
    if (parseFloat(style.borderTopWidth))
      line = { out: -parseFloat(style.borderTopWidth) / 2, least: rest ? 1 : 2, color };
  }
  const { left, top, right, bottom } = on.getBoundingClientRect();
  const label = at.closest('label') ?? at;
  return {
    id: kept.ids.get(at)!,
    name: (at.getAttribute('aria-label') ?? label.textContent ?? '').trim().slice(0, 48) || at.outerHTML.slice(0, 120),
    ours: !location.pathname.endsWith('/shop.html') || at.getRootNode() !== document,
    panel: !!at.closest('[data-testid="comments.panel"]'),
    field,
    inside: at.getAttribute('role') === 'radiogroup',
    box: [left, top, right, bottom],
    line,
  };
}

/** In a page of its own: some of the pixels of a picture, or null for one that is outside it. */
async function pixels(png: string, points: [number, number][]): Promise<(Rgb | null)[]> {
  const picture = new Image();
  picture.src = `data:image/png;base64,${png}`;
  await picture.decode();
  const { width, height } = picture;
  const canvas = Object.assign(document.createElement('canvas'), { width, height }).getContext('2d')!;
  canvas.drawImage(picture, 0, 0);
  return points.map(([x, y]) =>
    x < 0 || y < 0 || x >= width || y >= height ? null : ([...canvas.getImageData(x, y, 1, 1).data.slice(0, 3)] as Rgb)
  );
}

const luminance = (color: Rgb) => {
  const [r, g, b] = color.map((v) => (v / 255 <= 0.04045 ? v / 255 / 12.92 : ((v / 255 + 0.055) / 1.055) ** 2.4));
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
};
const ratio = (a: Rgb, b: Rgb) => {
  const [dark, light] = [luminance(a), luminance(b)].sort((x, y) => x - y);
  return (light + 0.05) / (dark + 0.05);
};
/** How far round a control to look, in pixels, and how many steps there are in one: a ring may start halfway. */
const ROUND = 12;
const FINE = 4;
const same = (a: Rgb, b: Rgb) => a.every((v, n) => Math.abs(v - b[n]) <= 10);

async function open(url: string, system: keyof typeof SYSTEMS, [width, height]: Size, more: boolean) {
  const { browserContextId } = await call<{ browserContextId: string }>('Target.createBrowserContext');
  const { targetId } = await call<{ targetId: string }>('Target.createTarget', {
    url: 'about:blank',
    browserContextId,
  });
  const { sessionId } = await call<{ sessionId: string }>('Target.attachToTarget', { targetId, flatten: true });
  const send = <T>(method: string, params: object = {}) => call<T>(method, params, sessionId);
  const run = async <T>(expression: string) => {
    const { result, exceptionDetails: bad } = await send<{
      result: { value: T };
      exceptionDetails?: { text: string; exception?: { description?: string } };
    }>('Runtime.evaluate', {
      expression,
      awaitPromise: true,
      returnByValue: true,
    });
    if (bad) throw new Error(bad.exception?.description ?? bad.text);
    return result.value;
  };
  await send('Page.enable');
  await send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: false });
  // They come and go over what they scroll.
  await send('Emulation.setScrollbarsHidden', { hidden: true });
  const [platform, name] = SYSTEMS[system];
  await send('Emulation.setUserAgentOverride', {
    userAgent: 'Mozilla/5.0 Chrome/140',
    platform,
    userAgentMetadata: { platform: name, platformVersion: '', architecture: '', model: '', mobile: false },
  });
  if (more) await send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-contrast', value: 'more' }] });
  // Comments in a page are closed to the page, and to us.
  await send('Page.addScriptToEvaluateOnNewDocument', {
    source: `{ const shadow = Element.prototype.attachShadow;
      Element.prototype.attachShadow = function () { return shadow.call(this, { mode: 'open' }); }; }`,
  });
  if (url) await send('Page.navigate', { url: `${base}/${url}` });
  return { send, run, close: () => call('Target.closeTarget', { targetId }) };
}

const seen = new Set<string>();
const faults: string[] = [];
let least = Infinity;

async function tour(system: keyof typeof SYSTEMS, size: Size, more: boolean) {
  const [width, height] = size;
  // The shell leaves so little of the board there that what floats over it covers its cards. Only the panels with
  // comments have to be all in sight.
  const low = height < 700;
  const when = `${system} ${width}x${height}${more ? ' with more contrast' : ''}`;
  const reader = await open('', system, size, false);
  let page = await open('index.html', system, size, more);
  const settle = () =>
    page.run('new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(() => done())))');
  const tab = async () => {
    for (const type of ['keyDown', 'keyUp'])
      await page.send('Input.dispatchKeyEvent', { type, key: 'Tab', code: 'Tab', windowsVirtualKeyCode: 9 });
    await settle();
  };

  /** The middle of what is called this, in the capitals of any system, and has nothing over it, once it stays where it is. */
  const find = async (called: string, tries = 60): Promise<[number, number] | null> => {
    let last = '';
    for (let n = 0; n < tries; n++) {
      const at = await page.run<[number, number] | null>(`(() => {
        const root = document.querySelector('html > div')?.shadowRoot ?? document;
        const all = [...root.querySelectorAll('button, [role], [aria-label], .alu-label, .alu-surface')].filter((e) =>
          e.checkVisibility() && [e.getAttribute('aria-label'), e.textContent.trim()].some((is) => is?.toLowerCase() === ${JSON.stringify(called.toLowerCase())}));
        for (const e of all.reverse()) {
          const box = e.getBoundingClientRect();
          const at = [box.x + box.width / 2, box.y + box.height / 2];
          if (e.contains(root.elementFromPoint(...at))) return at;
        }
        // It may be scrolled out of sight, or be under what floats over the middle.
        all[0]?.scrollIntoView({ block: ${n % 2 ? "'start'" : "'center'"} });
        return null; })()`);
      if (at && last === String(at)) return at;
      last = String(at);
      await new Promise((done) => setTimeout(done, 50));
    }
    return null;
  };
  const pressAt = async ([x, y]: [number, number], button = 'left') => {
    for (const type of ['mousePressed', 'mouseReleased'])
      await page.send('Input.dispatchMouseEvent', { type, x, y, button, clickCount: 1 });
    await settle();
  };
  const press = async (called: string, button?: string) => {
    const at = await find(called);
    if (!at) throw new Error(`${when}: there is no “${called}”`);
    await pressAt(at, button);
  };
  const go = async (place: string) => {
    // A narrow window has its sidebar behind a button. A page that is still loading has neither.
    for (let n = 0; n < 20; n++) {
      if (await find(place, 5)) return press(place);
      if (await find('Show Sidebar', 5)) break;
    }
    // It stays open if the place was open already. A press beside it closes it.
    await press('Show Sidebar');
    await press(place);
    if (!(await find('Show Sidebar', 5))) await pressAt([width - 4, 300]);
  };

  /** What is wrong with the line round a control, as it is on the screen. */
  const wrong = async ({ box, line, inside }: Look): Promise<string[]> => {
    if (!line) return ['has no ring'];
    const [left, top, right, bottom] = box;
    const x = Math.max(0, Math.floor(left) - ROUND);
    const y = Math.max(0, Math.floor(top) - ROUND);
    const clip = {
      x,
      y,
      width: Math.min(width, right + ROUND) - x,
      height: Math.min(height, bottom + ROUND) - y,
      scale: FINE,
    };
    const { data: png } = await page.send<{ data: string }>('Page.captureScreenshot', { format: 'png', clip });
    // Across the middle of each side, from inside the control to outside it.
    const [across, down] = [(left + right) / 2, (top + bottom) / 2];
    const sides: [string, (out: number) => [number, number]][] = [
      ['left', (out) => [left - out, down]],
      ['top', (out) => [across, top - out]],
      ['right', (out) => [right + out, down]],
      ['bottom', (out) => [across, bottom + out]],
    ];
    const steps = Array.from({ length: 2 * ROUND * FINE }, (_, n) => (n + 0.5) / FINE - ROUND);
    const points = sides.flatMap(([, to]) =>
      steps.map(to).map(([px, py]) => [Math.floor((px - x) * FINE), Math.floor((py - y) * FINE)] as [number, number])
    );
    const found = await reader.run<(Rgb | null)[]>(`(${pixels})(${JSON.stringify(png)}, ${JSON.stringify(points)})`);
    return sides.flatMap(([side], nth) => {
      const on = found.slice(nth * steps.length, (nth + 1) * steps.length);
      const is = (n: number) => !!on[n] && same(on[n], line.color);
      const middle = Math.floor((line.out + ROUND) * FINE);
      const start = [0, -1, 1, -2, 2].map((by) => middle + by).find(is);
      if (start === undefined) return [`is cut or covered on its ${side}`];
      let [first, last] = [start, start];
      while (is(first - 1)) first--;
      while (is(last + 1)) last++;
      const wide = (last - first + 1) / FINE;
      if (wide < line.least - 1 / FINE) return [`is ${wide}px wide on its ${side}, not ${line.least}`];
      // What is next to it, but for the step that may be half ring. A thin line there hides nothing.
      const beside = {
        inside: on.slice(first - 3 * FINE, first - 1),
        outside: on.slice(last + 2, last + 1 + 3 * FINE),
      };
      return Object.entries(beside).flatMap(([where, colors]) => {
        const there = colors.filter((color) => !!color);
        // The window ends there, or it is a ring inside a ring.
        if (!there.length || (inside && where === 'inside')) return [];
        const contrast = Math.max(...there.map((color) => ratio(on[start]!, color)));
        least = Math.min(least, contrast);
        return contrast < 3 ? [`is ${contrast.toFixed(2)}:1 ${where} its ${side}`] : [];
      });
    });
  };

  const known = new Set<string>();
  const check = async (where: string) => {
    const round = new Set<number>();
    let ends = 0;
    let looked = 0;
    for (let n = 0; n < 150 && ends < 3; n++) {
      await tab();
      const now = await page.run<Look | null>(`(${look})(false)`);
      if (!now) {
        ends++;
        continue;
      }
      if (round.has(now.id)) break;
      round.add(now.id);
      if (!now.ours || (low && !now.panel)) continue;
      looked++;
      // The same control in the same place, from the screen before.
      const place = JSON.stringify([now.name, now.box, now.line]);
      if (known.has(place)) continue;
      known.add(place);
      seen.add(now.name);
      const say = (what: string[]) =>
        what.forEach((one) => faults.push(`${when}, ${where}: “${now.name.replace(/\s+/g, ' ')}” ${one}`));
      say((await wrong(now)).map((one) => one.replace(/^is/, 'has a ring that is')));
      if (!now.field) continue;
      // The next Tab goes on from here all the same.
      await page.run(`window.last.blur()`);
      await settle();
      say(
        (await wrong(await page.run<Look>(`(${look})(true)`))).map((one) => one.replace(/^is/, 'has an edge that is'))
      );
    }
    if (!looked) faults.push(`${when}, ${where}: nothing got the focus`);
    console.log(`${when}, ${where}: ${looked}`);
  };

  await go('Workspace');
  await go('Corner Shop');
  if (!low) await check('a board');
  for (const [on, words] of ['Tests', 'Tests', 'Tests', 'Server', 'Server'].map((on, n) => [on, `Comment ${n}`])) {
    await press(on, 'right');
    await page.send('Input.insertText', { text: words });
    await settle();
    await press('Add Comment');
    // It closes once the comment is kept. A press before that only closes it.
    for (let n = 0; n < 200 && (await page.run(`!!document.querySelector('[data-testid="comments.text"]')`)); n++)
      await settle();
  }
  if (!low) await check('a board with comments');
  await press('Tests', 'right');
  await check('the comments of a card');
  await press('Close');
  await press('All Comments (5)');
  await check('all comments');
  await press('Close');
  if (low) return Promise.all([page.close(), reader.close()]);
  await press('Customize');
  await check('changing a board');
  await press('Done');
  await press('Shut Down…');
  await check('a question');
  await press('Cancel');
  for (const place of ['New Project', 'Agents', 'Plugins', 'Settings', 'Catalogue', 'Installed']) {
    await go(place);
    await check(place);
  }
  await press('Permissions Journal');
  await check('what an app may do');
  await go('Browse');
  await press('Get: Recipe Box');
  await check('an app’s page');
  await press('Get');
  await check('getting an appliance');
  await page.close();

  page = await open('shop.html', system, size, more);
  await find('Comment');
  const spot = { page: '/shop.html', element: 'h1', shows: '' };
  const notes = [0, 1, 2, 3, 4].map((n) => ({ id: `n${n}`, on: 'x', text: `Comment ${n}`, spot }));
  // It is its own parent here.
  await page.run(`postMessage({ notes: ${JSON.stringify(notes)} }, '*')`);
  await find('5');
  await check('a page with comments');
  await press('Comments on this page');
  await check('the comments of a page');
  await press('Close');
  await press('5 comments here');
  await check('the comments of a part of a page');
  await page.close();
  await reader.close();
}

try {
  // A narrow window is a phone's, and a low one a phone's with the keyboard or the browser's own bars.
  for (const [size, more] of [
    [[1120, 760], false],
    [[380, 760], false],
    [[380, 560], false],
    [[1120, 760], true],
  ] as [Size, boolean][])
    await Promise.all((Object.keys(SYSTEMS) as (keyof typeof SYSTEMS)[]).map((system) => tour(system, size, more)));
  for (const name of EXPECTED) if (![...seen].some((one) => name.test(one))) faults.push(`${name} never got the focus`);
} finally {
  socket.close();
  server.close();
  browser.kill();
  await once(browser, 'exit');
  rmSync(profile, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
}
for (const fault of faults) console.log(fault);
console.log(`${seen.size} different controls, ${faults.length} faults, contrast ${least.toFixed(2)}:1 or more`);
process.exitCode = faults.length ? 1 : 0;
