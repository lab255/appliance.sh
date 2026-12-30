// The window that right-click.test.ts opens: Appliance's own words above, an
// app's page below. Each is clicked with the real right button.

import { execFileSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { fileURLToPath } from 'node:url';
import { onContextClick, run, Surface, Text, ui } from 'aluminium';

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
const here = (path: string) => fileURLToPath(new URL(path, import.meta.url));
const does = (command: string, ...args: string[]) =>
  execFileSync(command, args, { encoding: 'utf8', timeout: 60_000 }).trim();

/** Clicks in the middle of the window's width, so far down it: 0 is its top and 1 its bottom. */
function rightClick(down: number): void {
  const of = String(process.pid);
  if (process.platform === 'darwin') does('swift', here('./right-click.swift'), of, String(down));
  else if (process.platform === 'win32')
    does('powershell', '-ExecutionPolicy', 'Bypass', '-File', here('./right-click.ps1'), of, String(down));
  else {
    const window = does('xdotool', 'search', '--onlyvisible', '--pid', of).split('\n').at(-1)!;
    const size = does('xdotool', 'getwindowgeometry', '--shell', window);
    const [width, height] = ['WIDTH', 'HEIGHT'].map((name) =>
      Number(new RegExp(`^${name}=(\\d+)`, 'm').exec(size)![1])
    );
    const at = [width! / 2, height! * down].map((n) => String(Math.round(n)));
    does('xdotool', 'mousemove', '--sync', '--window', window, ...at, 'click', '3');
  }
}

const heard: string[] = [];
let shown = false;
const page = createServer((request, response) => {
  if (request.url === '/shown') shown = true;
  if (request.url === '/menu') heard.push('the page');
  response.setHeader('content-type', 'text/html');
  // It keeps the system's menu away, which would wait for a choice. The first is its own, without a person.
  response.end(`<body style="height: 100vh">An app
<script>
  addEventListener('contextmenu', (event) => (event.preventDefault(), fetch('/menu')));
  dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, clientX: 9, clientY: 9 }));
  fetch('/shown');
</script>`);
});

await new Promise<void>((done) => page.listen(0, '127.0.0.1', done));
const url = `http://127.0.0.1:${(page.address() as AddressInfo).port}/`;
run({ title: 'Right clicks', width: 600, height: 600 }, () => {
  onContextClick((path) => void heard.push(path[0]!));
  return Surface(
    Surface(Text('Appliance')).height(300).alignSelf('stretch').testId('words'),
    ui.WebView({ url, onDownload: () => 'refuse', grow: true, alignSelf: 'stretch' })
  )
    .grow()
    .testId('window');
});

async function click(): Promise<string[]> {
  for (let n = 0; n < 600 && !shown; n++) await wait(50);
  if (!shown) throw new Error('the page did not open');
  await wait(2000);
  for (const down of [0.3, 0.75]) {
    rightClick(down);
    await wait(2000);
  }
  return heard;
}
click()
  .catch((error: Error) => ({ error: error.message }))
  .then((said) => writeFileSync(process.env.SAID!, JSON.stringify(said)))
  .finally(() => process.kill(process.pid, 'SIGKILL'));
