// Experiment only. The real UI over its sample data, as `--demo` opens it, taken
// through its screens in a native window with a screenshot of each. It runs in
// the app's own worker, so it can ask the app what a real click or key did.
//
//   node bin/window.mjs spike/shots.ts     with OUT, and PAGES for the web view

import { execFile } from 'node:child_process';
import { appendFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DemoHost, type DemoWindows } from '../src/demo-host.ts';
import type { Live } from '../src/desk.ts';
import { app } from '../src/ui.ts';

const { OUT = '.', PAGES } = process.env;
const windowTool = fileURLToPath(new URL('./window.mjs', import.meta.url));
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
const say = (text: string) => {
  console.log(text);
  appendFileSync(join(OUT, 'steps.txt'), `${text}\n`);
};
const tool = (...args: (string | number)[]) =>
  new Promise<boolean>((resolve) =>
    execFile(
      process.execPath,
      [windowTool, String(process.pid), ...args.map(String)],
      { timeout: 60_000 },
      (e, out, err) => {
        const said = `${out}${err}`.trim();
        if (e || said) say(`  ${args.join(' ')}: ${e ? 'FAILED ' : ''}${said.slice(0, 600)}`);
        resolve(!e);
      }
    )
  );

let pages = false;
const windows: DemoWindows = {
  only: null,
  prefs: () => ({ workspace: true, together: true }),
  savePrefs: () => undefined,
  show: () => false,
  // Without this it is what `--demo` does: it says that nothing really runs.
  page(name) {
    if (!pages) throw new Error('this is sample data, so nothing really runs');
    return `${PAGES}/sample.html#${encodeURIComponent(name)}`;
  },
};
const began = performance.now();
const desk = app(new DemoHost(undefined, windows), { mac: process.platform === 'darwin' });

const check = (what: string, ok: boolean) => say(`${ok ? 'PASS' : 'FAIL'} ${what}`);
const shot = async (name: string, settle = 1200) => {
  await wait(settle);
  check(`screenshot ${name}`, await tool('shot', join(OUT, `${name}.png`)));
};
const shop = () => desk.all.peek().find((l: Live) => l.name === 'corner-shop')!;

async function steps(): Promise<void> {
  for (let n = 0; n < 100 && !desk.loaded.peek(); n++) await wait(50);
  say(`app loaded after ${Math.round(performance.now() - began)} ms`);
  await wait(4000);
  await tool('prepare');

  desk.go('browse');
  await shot('01-catalogue');
  desk.go('open:journal');
  await shot('02-app-page-demo');
  desk.go('browse');
  const source = (name: string) => desk.shelf.listings.peek()!.find((l) => l.name === name)!.source;
  void desk.shelf.install(source('Photo Sorter'));
  await shot('03a-install-publisher');
  desk.shelf.asking.set(null);
  void desk.shelf.install(source('Recipe Box'));
  await shot('03b-install-needs');
  desk.shelf.agree(['net']);
  await wait(1500);
  desk.go('installed');
  await shot('04-installed', 700);

  desk.go('appliance:corner-shop');
  await wait(6000); // The toast goes.
  await shot('05-board');
  await tool('tree', join(OUT, '05-board.tree.txt'));

  // Real mouse and keys: the command line is at the bottom of the window.
  await tool('click', 620, '~52');
  await wait(400);
  await tool('type', 'pnpm run test');
  await wait(500);
  check(
    `real typing reached the command line: ${JSON.stringify(shop().draft.peek())}`,
    shop().draft.peek() === 'pnpm run test'
  );
  await tool('key', 'Return');
  await wait(800);
  check('real Return ran it', shop().last.peek() === 'pnpm run test');
  shop().draft.set('');
  if (shop().last.peek() !== 'pnpm run test') await desk.runInShell(shop(), 'pnpm run test');
  await desk.runInShell(shop(), 'pnpm run lint');
  for (const id of ['tests', 'lint', 'server'])
    desk.startBlock(
      shop(),
      shop()
        .board.peek()
        .blocks.find((b) => b.id === id)!
    );
  await shot('06-terminal');

  // A real right click, in the first card.
  await tool('rightclick', 420, 175);
  await wait(1000);
  const thread = desk.thread.peek();
  check(`real right click opened a comment on ${thread?.part ?? 'nothing'}`, !!thread);
  if (!thread) desk.comment(['block.tests', 'board', 'window'], { x: 420, y: 175 });
  await wait(800);
  await tool('type', 'Say how long it took');
  await wait(500);
  check(
    `real typing reached the comment: ${JSON.stringify(desk.words.peek())}`,
    desk.words.peek() === 'Say how long it took'
  );
  if (!desk.words.peek()) desk.words.set('Say how long it took');
  await shot('07-comment');
  await tool('key', 'Submit');
  await wait(1000);
  check(
    'real Command or Ctrl with Return added the comment, and closed it',
    !desk.thread.peek() &&
      shop()
        .board.peek()
        .notes.some((note) => note.text === 'Say how long it took')
  );
  desk.closeComments();

  desk.go('settings');
  await shot('08-settings');
  desk.go('appliance:corner-shop');
  desk.toggleCustomize();
  await shot('10-customize');
  desk.toggleCustomize();
  desk.go('agents');
  await shot('11-agents');
  desk.go('appliance:corner-shop');
  await wait(500);
  desk.shutDown();
  await shot('12-alert');
  await tool('key', 'Escape');
  await wait(800);
  check('Escape answered the alert with Cancel', shop().machine.power.peek() === 'running');

  check('resized to a narrow window', await tool('resize', 420, 700));
  await shot('09a-narrow-board');
  desk.go('browse');
  await shot('09b-narrow-catalogue');
  desk.go('settings');
  await shot('09c-narrow-settings');
  await tool('resize', 1120, 760);

  if (PAGES) {
    pages = true;
    desk.go('open:journal');
    const from = performance.now();
    const seconds = () => Math.round((performance.now() - from) / 100) / 10;
    for (let n = 0; n < 50 && !desk.shelf.page.peek(); n++) await wait(100);
    say(`  its address after ${seconds()} s: ${desk.shelf.page.peek() ?? desk.shelf.pageTrouble.peek()}`);
    // The server counts who asked for the page: a web view that never starts
    // leaves the last picture in place, with no trouble to tell.
    let asked = '0';
    for (let n = 0; n < 240 && asked === '0'; n++) {
      if (n === 18) await shot('13-app-page-after-9-s', 0);
      await wait(500);
      asked = await (await fetch(`${PAGES}/asked`)).text();
    }
    check(`a web view asked for the app's page, after ${seconds()} s`, asked !== '0');
    await shot('13-app-page-webview', 3000);
  }
  say(`done in ${Math.round((performance.now() - began) / 1000)} s`);
}
steps()
  .catch((error) => say(`FAIL ${error.stack}`))
  .finally(() => process.kill(process.pid, 'SIGKILL'));
