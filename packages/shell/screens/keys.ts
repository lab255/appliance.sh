// The window that keys.test.ts opens: a comment is typed and sent with real keys.

import { execFileSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { DemoHost } from '../src/demo-host.ts';
import { app } from '../src/ui.ts';

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
const xdotool = (...args: string[]) => execFileSync('xdotool', args, { encoding: 'utf8', timeout: 20_000 }).trim();
const desk = app(new DemoHost(), { mac: false });

/** The first window on a computer may take a while to be there. */
async function shown(): Promise<string> {
  for (let n = 0; ; n++) {
    try {
      return xdotool('search', '--onlyvisible', '--pid', String(process.pid)).split('\n').at(-1)!;
    } catch (error) {
      if (n === 100) throw error;
    }
    await wait(200);
  }
}

async function press(): Promise<object> {
  for (let n = 0; n < 200 && !desk.loaded.peek(); n++) await wait(50);
  desk.go('appliance:corner-shop');
  const window = await shown();
  await wait(3000);
  if (!desk.comment(['block.tests', 'board', 'window'], { x: 420, y: 175 })) throw new Error('nothing to comment on');
  await wait(1000);
  xdotool('windowfocus', '--sync', window);
  xdotool('type', '--delay', '30', 'Longer');
  await wait(500);
  const typed = desk.words.peek();
  xdotool('key', 'ctrl+Return');
  await wait(1000);
  return {
    typed,
    // What is still there to add: as it would be, as GTK may take the Enter for a new line.
    draft: desk.words.peek().trim(),
    open: desk.thread.peek() !== null,
    comments: desk
      .current()!
      .board.peek()
      .notes.map((note) => note.text),
  };
}
press()
  .catch((error: Error) => ({ error: error.message }))
  .then((said) => writeFileSync(process.env.SAID!, JSON.stringify(said)))
  .finally(() => process.kill(process.pid, 'SIGKILL'));
