// The window that run.mjs opens: the real UI over the sample data of `--demo`,
// taken from screen to screen. It runs in the app's own worker.

import { execFile } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { DemoHost } from '../src/demo-host.ts';
import { furnish } from '../test/homes.ts';

const { SCREENS: folder = '.', HOME: home = '.' } = process.env;
const width = Number(process.env.WIDTH);
const here = (path: string) => fileURLToPath(new URL(path, import.meta.url));
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
const run = async (command: string, ...args: string[]) =>
  (await promisify(execFile)(command, args, { timeout: 60_000 })).stdout.trim();

/**
 * Takes a picture of this window, with the tools each system or its CI image has.
 * `all`: of the whole screen, as a question on a Mac is a window of its own.
 */
async function camera(): Promise<(file: string, all?: boolean) => Promise<string>> {
  const pid = String(process.pid);
  if (process.platform === 'win32') {
    const script = ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', here('./window.ps1'), pid];
    return (file) => run('powershell.exe', ...script, file);
  }
  if (process.platform === 'darwin') {
    const id = await run('swift', here('./window.swift'), pid);
    return (file, all) => run('screencapture', '-x', ...(all ? [] : ['-o', '-l', id]), file);
  }
  const id = (await run('xdotool', 'search', '--onlyvisible', '--pid', pid)).split('\n').at(-1)!;
  return (file) => run('import', '-window', id, file);
}

// The window always opens at its usual size: src has no way to ask for another,
// as any change there puts people's own edits of it out of use. So ui.ts, and
// nothing else, gets an `aluminium` that opens it at the size for the picture.
registerHooks({
  resolve: (name, context, next) =>
    name === 'aluminium' && context.parentURL?.endsWith('/src/ui.ts')
      ? { url: new URL('./sized.ts', import.meta.url).href, shortCircuit: true }
      : next(name, context),
});
const { app } = await import('../src/ui.ts');
const host = new DemoHost();
const desk = app(host, { mac: process.platform === 'darwin' });

async function tour(): Promise<void> {
  for (let n = 0; n < 200 && !desk.loaded.peek(); n++) await wait(50);
  await wait(3000);
  const take = await camera();
  const shot = async (name: string, all?: boolean) => {
    await wait(1000);
    const file = join(folder, `${name}.png`);
    await take(file, all);
    const wide = readFileSync(file).readUInt32BE(16);
    if (wide < width) throw new Error(`${name} is only ${wide} wide`);
  };

  desk.go('browse');
  await shot('01-catalogue');
  // As who only uses apps has it, at first and later.
  const prefs = desk.prefs.peek()!;
  desk.prefs.set({ ...prefs, workspace: false });
  for (const [name, apps, first] of [
    ['01b-home-none', 'none', true],
    ['01c-home-one', 'one listed', true],
    ['01d-home-five', 'five listed', false],
    ['01e-home-five-installed', 'five installed', false],
  ] as const) {
    const back = furnish(host, apps);
    desk.welcome.set(first);
    await desk.shelf.refresh();
    await shot(name);
    back();
  }
  desk.prefs.set(prefs);
  await desk.shelf.refresh();
  desk.go('open:journal');
  await shot('02-app');
  desk.go('browse');
  desk.go('app:recipe-box');
  await shot('02b-app-page');
  const recipes = desk.shelf.listings.peek()!.find((l) => l.name === 'Recipe Box')!;
  void desk.shelf.install(recipes.source);
  await shot('03-install-questions');
  desk.shelf.asking.set(null);
  desk.go('installed');
  await shot('04-installed');

  desk.go('new');
  await shot('05-new-project');
  desk.go('appliance:corner-shop');
  const shop = desk.current()!;
  await shot('06-project');
  await desk.runInShell(shop, 'pnpm run test');
  for (const id of ['tests', 'lint', 'server'])
    desk.startBlock(shop, shop.board.peek().blocks.find((b) => b.id === id)!);
  await shot('07-project-running');
  desk.comment(['block.tests', 'board', 'window'], { x: Math.round(width * 0.4), y: 175 });
  desk.words.set('Say how long it took');
  await shot('08-comment');
  desk.closeComments();
  desk.toggleCustomize();
  await shot('09-customize');
  desk.toggleCustomize();

  desk.go('agents');
  await shot('10-agents');
  desk.go('plugins');
  await shot('11-plugins');
  desk.go('settings');
  await shot('12-settings');
  if (process.platform !== 'darwin') return;
  // The last one, as nobody answers it.
  desk.go('app:journal');
  for (let n = 0; n < 200 && !desk.shelf.permissions.peek(); n++) await wait(50);
  const journal = desk.shelf.owned.peek()!.find((o) => o.id === 'journal')!;
  desk.shelf.takeBack(journal, desk.shelf.permissions.peek()!.can[1]);
  await shot('13-take-back', true);
}
tour()
  .then(
    () => 'done',
    (error: Error) => error.message
  )
  .then((said) => writeFileSync(join(home, 'said'), said))
  .finally(() => process.kill(process.pid, 'SIGKILL'));
