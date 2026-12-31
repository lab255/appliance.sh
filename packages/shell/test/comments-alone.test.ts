// Commenting on Appliance itself without the Workspace: written and kept, and
// nothing else changes or runs.

import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { button, click, COMMAND, finish, focused, has, home, press, start, ui, until, widgets } from './driver.ts';

const go = new BroadcastChannel('shell-go');
before(() => start(undefined, null));
after(async () => {
  go.close();
  await finish();
});

/** Before anything was chosen there may be no file. */
const prefs = async () =>
  JSON.parse(
    await readFile(join(home, '.appliance/shell-window.json'), 'utf8').catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'ENOENT') throw error;
      return '{}';
    })
  );
const notes = async () => {
  const board = JSON.parse(await readFile(join(home, '.appliance/shell/appliance-desktop.json'), 'utf8'));
  return ((board.notes ?? []) as { on: string; text: string; spot: { page: string; element: string } }[]).map(
    ({ on, text, spot }) => [on, text, spot.page, spot.element]
  );
};
const SHIFT = 1;
/** As its line in the menu does. */
const pick = () => press({ Character: 'a' }, COMMAND | SHIFT);
const write = async (text: string) => {
  await until('a place to write', () => has('What should change in Appliance?'));
  assert.ok(has('Comment on Appliance'), 'also on the card of an app');
  await ui.act({ cmd: 'type', id: widgets().find((w) => w.kind === 'TextArea')!.id, text });
  await click('Add Comment');
  await until('it was kept', () => !has('Add Comment'));
};
const HOW = 'Right-click any part of Appliance, outside an app’s own page, to say what should change.';

test('the menu has it, and the window says that it waits for a press', async () => {
  await until('what there is to get', () => has('Journal') && !!button('Get'));
  await pick();
  await until('it waits', () => has('Choose what to comment on'));
  await press('Escape');
  await until('it does not any more', () => !has('Choose what to comment on'));
  await pick();
  await until('it waits', () => has('Choose what to comment on'));
  // It says what is meant, and gets nothing.
  await click('Get');
  await write('Say what it costs');
  assert.ok(!has('Allow and Install') && !has('Back'));
  assert.ok(has('Comment kept in Settings') && !has('Kept in Appliance Desktop'));
  assert.deepEqual(await notes(), [['desktop', 'Say what it costs', 'browse', 'browse.org.example.journal.get']]);
});

test('nothing else changed: no Workspace, and nothing was started', async () => {
  assert.ok(!(await prefs()).workspace);
  // The lock has nothing in it.
  assert.deepEqual((await readdir(join(home, '.appliance/shell'))).sort(), ['appliance-desktop.json', 'boards.lock']);
  assert.ok(!existsSync(join(home, '.appliance/vm')));
  assert.ok(!has('Appliance Desktop'));
});

test('Settings has them, with the way to an agent, and removes one', async () => {
  go.postMessage('settings');
  await until('the list', () => has('Comments on Appliance') && has('Say what it costs'));
  assert.ok(has('Kept on this computer. Turn on the Workspace to have an agent work on these.'));
  assert.ok(!button('Send') && !has('Open the comments on Appliance'));
  // Another one, on this page, is there at once. It is still on.
  await click('Turn on the Workspace');
  await write('Larger');
  await until('both', () => has('Larger') && has('Say what it costs'));
  assert.ok(!(await prefs()).workspace, 'it was meant, not pressed');
  // So are the buttons of a comment.
  await click('Resolve: Say what it costs');
  await until('a place to write', () => has('What should change in Appliance?'));
  await press('Escape');
  await until('it is closed', () => !has('What should change in Appliance?'));
  assert.equal((await notes()).length, 2);
  await press('Escape');
  await until('it is off', () => !has('Choose what to comment on'));
  await click('Resolve: Say what it costs');
  await until('it is gone', () => !has('Say what it costs'));
  assert.deepEqual(
    (await notes()).map(([, text]) => text),
    ['Larger']
  );
});

test('the first app that is opened says once how to comment', async () => {
  assert.ok(!has(HOW) && !(await prefs()).hinted);
  const open = async () => {
    go.postMessage('open:org.example.journal');
    await until('the app', () => !!button('Done') && widgets().some((w) => w.kind === 'WebView'));
  };
  go.postMessage('app:org.example.journal');
  await until('its page', () => !!button('Get'));
  await click('Get');
  await until('what it asks for', () => has('Allow and Install'));
  await click('Allow and Install');
  // The message “Comment kept in Settings” has a button of the same name, which comes first.
  const opens = () => widgets().filter((w) => w.kind === 'Button' && w.text === 'Open');
  await until('it is there', () => opens().length === 2);
  assert.ok(!has(HOW), 'not before it is used');
  await ui.act({ cmd: 'clickId', id: opens()[1].id });
  await until('how', () => has(HOW));
  assert.equal((await prefs()).hinted, true);
  assert.ok(!focused()?.startsWith('comments.'), 'the app keeps the keyboard');
  await click('Close');
  await until('it is closed', () => !has(HOW));
  await click('Done');
  await until('what is installed', () => has('Running'));
  await open();
  await ui.settle();
  assert.ok(!has(HOW));
});

test('with the Workspace they are in their project, which can be opened from there', async () => {
  go.postMessage('settings');
  await until('the list', () => has('Larger'));
  await click('Turn on the Workspace');
  await until('the project with the comments, as there is no other', () => has('Set Up') && has('Appliance Desktop'));
  assert.ok(!has(HOW), 'it was said before');
  go.postMessage('settings');
  await until('the way there', () => has('An agent can work on these in the project “Appliance Desktop”.'));
  await click('Open the comments on Appliance');
  await until('the project', () => has('Set Up'));
});

test('nothing went wrong unseen', () => assert.equal(ui.errors, 0));
