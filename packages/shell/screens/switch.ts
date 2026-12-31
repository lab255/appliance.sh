// The window that switch.test.ts opens. Comment is pressed in its toolbar, with the real pointer.

import { execFileSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { DemoHost } from '../src/demo-host.ts';
import { app } from '../src/ui.ts';

const mac = process.platform === 'darwin';
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
const does = (command: string, ...args: string[]) =>
  execFileSync(command, args, { encoding: 'utf8', timeout: 60_000 }).trim();
const desk = app(new DemoHost(), { mac });

/** All that a screen reader finds with this name in the toolbar: what it is, its value, and where it begins. */
const found = () =>
  does(
    'osascript',
    '-e',
    `tell application "System Events" to tell window 1 of (first process whose unix id is ${process.pid})
      set said to ""
      repeat with each in (get entire contents of toolbar 1)
        if description of each is "Comment" or value of each is "Comment" then
          set {itsX, itsY} to position of each
          set {windowX, windowY} to position
          set said to said & role of each & " " & subrole of each & " " & value of each & " " & (itsX - windowX) & " " & (itsY - windowY) & linefeed
        end if
      end repeat
      return said
    end tell`
  )
    .split('\n')
    .filter(Boolean)
    .map((line) => line.split(' '));

/** Found once: what the pointer rests on may show its help in a window of its own. */
let window = '';
/** In the middle of the word. */
function press(): void {
  if (mac) {
    const [, , , x, y] = found()[0]!.map(Number);
    return void does(
      'swift',
      fileURLToPath(new URL('./press.swift', import.meta.url)),
      String(process.pid),
      String(x! - 30),
      String(y! + 8)
    );
  }
  window ||= does('xdotool', 'search', '--onlyvisible', '--pid', String(process.pid)).split('\n').at(-1)!;
  does('xdotool', 'mousemove', '--sync', '--window', window, '50', '28', 'click', '1');
}

async function said(): Promise<unknown> {
  const all: unknown[] = [];
  const say = async (what: string) => {
    await wait(1500);
    all.push([what, desk.picking.peek(), mac ? found().map((its) => its.slice(0, 3).join(' ')) : []]);
  };
  for (let n = 0; n < 200 && !desk.loaded.peek(); n++) await wait(50);
  desk.go('browse');
  await wait(5000);
  await say('at first');
  press();
  await say('pressed');
  press();
  await say('pressed again');
  desk.pick(true);
  await say('on in another way');
  desk.pick(false);
  await say('off in another way');
  return all;
}
said()
  .catch((error: Error) => ({ error: error.message }))
  .then((its) => writeFileSync(process.env.SAID!, JSON.stringify(its)))
  .finally(() => process.kill(process.pid, 'SIGKILL'));
