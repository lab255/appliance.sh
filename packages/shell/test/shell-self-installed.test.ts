// Commenting on Appliance itself in an installed app: an agent changes a copy of
// its source, a person reads that, and none of it runs.

import assert from 'node:assert/strict';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { addNote, boardJson, newBoard } from '../src/model.ts';
import { BUILDS, button, click, finish, has, home, start, ui, until, widgets } from './driver.ts';

const project = '.appliance/vm/appliance/workspace/appliances/appliance-desktop';

before(() =>
  start(
    async (home) => {
      const put = async (path: string, text: string) => {
        await mkdir(join(home, path, '..'), { recursive: true });
        await writeFile(join(home, path), text);
      };
      const board = newBoard('Appliance Desktop');
      // On a card of its board.
      addNote(board, 'block.shop', 'A larger card');
      await put('.appliance/shell/appliance-desktop.json', boardJson(board));
      await put('.appliance/vm/appliance/vm.json', JSON.stringify({ dev: true, running: true }));
      await mkdir(join(home, '.appliance/vm/appliance/workspace'));
      await put('keys/claude-code', 'sk-secret');
      // An edited copy that a checkout left.
      await put('.appliance/shell-desktop/src/desktop.ts', 'throw 1;');
      process.env.CHANGEABLE = 'never';
      process.env.EDIT_SELF = `sed "s/Button(words.stop)/Button('Halt')/" src/ui.ts > u && mv u src/ui.ts`;
    },
    { ...BUILDS, changes: true },
    './asked-app.ts'
  )
);
after(finish);

test('point at the window, send that, and read the change, which can’t be used', { timeout: 150_000 }, async () => {
  await until('its board', () => has('Build This Board'));
  await click('Comment');
  await until('it waits for a press', () => has('Press what you mean'));
  await click('Stop');
  await until('a comment on the window', () => has('What should change in Appliance?'));
  const area = widgets().find((w) => w.kind === 'TextArea')!;
  await ui.act({ cmd: 'type', id: area.id, text: 'Say Halt' });
  await click('Add Comment');
  await until('it was kept', () => !has('Add Comment'));
  await click('All Comments (2)');
  await until('the list', () => has('Send'));
  const stays = (text: string | null) => /stays as it is, and runs none of it/.test(text ?? '');
  assert.ok(
    widgets().some((w) => stays(w.text)),
    'it says so before anything is sent'
  );
  await click('Send');
  await until('what will be sent', () => has('Send this to Claude Code?'));
  assert.ok(widgets().some((w) => w.text?.startsWith('It leaves this computer: Claude Code works inside the project')));
  assert.ok(widgets().some((w) => stays(w.text)));
  const shown = widgets().find((w) => w.text?.startsWith('# Comments on Appliance'))!.text;
  await assert.rejects(readFile(join(home, project, '.appliance/shell/feedback.md')), 'nothing went yet');
  await click('Send');
  await until('the changes', () => has('Changes to Appliance'), 60_000);
  const told = await readFile(join(home, project, '.appliance/shell/feedback.md'), 'utf8');
  assert.equal(told, shown, 'what was read is what was sent');
  assert.match(told, /> Say Halt/);
  assert.doesNotMatch(told, /A larger card|sk-secret/);
  assert.ok(widgets().some((w) => /^\+ .*Button\('Halt'\)$/.test(w.text)));
  assert.ok(widgets().some((w) => stays(w.text)));
  assert.ok(button('Close') && button('Discard') && !button('Use and Restart'));
  const copy = join(home, '.appliance/shell-desktop/src/desktop.ts');
  assert.equal(await readFile(copy, 'utf8'), 'throw 1;');
  await click('Discard');
  await until('its board again', () => has('Build This Board'));
});

test('nothing went wrong unseen', () => assert.equal(ui.errors, 0));
