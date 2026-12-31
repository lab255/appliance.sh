// Changing Appliance itself from its own window.

import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { boardJson, newBoard } from '../src/model.ts';
import { click, finish, fits, has, home, start, ui, until, widgets } from './driver.ts';

before(() =>
  start(async (home) => {
    const put = async (path: string, text: string) => {
      await mkdir(join(home, path, '..'), { recursive: true });
      await writeFile(join(home, path), text);
    };
    await put('.appliance/shell/appliance-desktop.json', boardJson(newBoard('Appliance Desktop')));
    await put('.appliance/vm/appliance/vm.json', JSON.stringify({ dev: true, running: true }));
    await mkdir(join(home, '.appliance/vm/appliance/workspace'));
    await put('keys/claude-code', 'sk-secret');
    // An agent of our own, which checks what it was told.
    process.env.EDIT_SELF =
      `grep -q "testId.*shell.stop" .appliance/shell/feedback.md && ` +
      `sed "s/Button(words.stop)/Button('Halt')/" src/ui.ts > u && mv u src/ui.ts`;
  })
);
after(finish);

// Longer than any step of it, or that would say only that the time is over.
test('point at the window, have it changed, read the change, use it', { timeout: 150_000 }, async () => {
  const copy = join(home, '.appliance/shell-desktop/src/ui.ts');
  await until('its board', () => has('Build This Board'));
  await click('Comment');
  await until('it waits for a press', () => has('Choose what to comment on'));
  await click('Stop');
  await until('a comment on the window', () => has('What should change in Appliance?'));
  const area = widgets().find((w) => w.kind === 'TextArea')!;
  await ui.act({ cmd: 'type', id: area.id, text: 'Say Halt' });
  await click('Add Comment');
  await until('its count', () => has('All Comments (1)'));
  const board = async () =>
    JSON.parse(await readFile(join(home, '.appliance/shell/appliance-desktop.json'), 'utf8')) as {
      notes?: { on: string; spot: { element: string } }[];
    };
  const [note] = (await board()).notes!;
  assert.deepEqual([note.on, note.spot.element], ['desktop', 'shell.stop']);

  // Its count is shown first, and closing the comment would close the list too.
  await until('it was kept', () => !has('Add Comment'));
  await click('Comment');
  await click('All Comments (1)');
  assert.ok(!has('Done'));
  await click('Send');
  await until('what will be sent', () => has('Send this to Claude Code?'));
  await click('Send');
  // One at a time: each starts programs for every file of the source, which takes Windows seconds.
  // The first has two of them, putting the source there and the agent, and a busy runner took more than 20.
  await until('the agent is done', () => has('Done'), 60_000);
  await until('the changes', () => has('Changes to Appliance'));
  assert.ok(widgets().some((w) => /^− .*Button\(words\.stop\)$/.test(w.text)));
  assert.ok(widgets().some((w) => /^\+ .*Button\('Halt'\)$/.test(w.text)));
  assert.ok(!existsSync(copy), 'not used unread');
  // The shell below is 220 high, with the toolbar above it.
  await ui.act({ cmd: 'resize', window: 1, width: 1120, height: 520 });
  fits(300);
  await ui.act({ cmd: 'resize', window: 1, width: 1120, height: 760 });
  await click('Use and Restart');
  await until('it is used', () => has('Build This Board'));
  assert.match(await readFile(copy, 'utf8'), /Button\('Halt'\)/);
  assert.equal((await board()).notes, undefined);
});

test('nothing went wrong unseen', () => assert.equal(ui.errors, 0));
