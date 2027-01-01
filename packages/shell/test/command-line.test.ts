// Return in the command line runs the command. The system gives the same Return to the
// page's default button as well, wherever that is: no command may add a card, send the
// comments to an agent or use what one made.

import assert from 'node:assert/strict';
import { BroadcastChannel } from 'node:worker_threads';
import { after, before, test } from 'node:test';
import { button, click, finish, focused, has, log, press, start, ui, until, widgets } from './driver.ts';

const page = new BroadcastChannel('shell-page');
/** What an agent was asked. */
const asked = () =>
  new Promise<string>((resolve) => {
    page.onmessage = ({ data }) => resolve((data as { task: string }).task);
    page.postMessage({});
  });
before(() => start(undefined, undefined, './page-app.ts'));
after(async () => {
  page.close();
  await finish();
});

/** Type a command as a person does, and press Return. */
async function command(text: string): Promise<void> {
  const field = () => widgets().find((w) => w.kind === 'TextInput' && w.a11yLabel === 'Command');
  await until('the command line', () => !!field()?.enabled && !has('Running'));
  await ui.act({ cmd: 'focus', id: field()!.id });
  await until('it has the keyboard', () => focused() === 'shell.input');
  await ui.act({ cmd: 'type', id: field()!.id, text });
  await press('Enter');
  await until(`${text} in the terminal`, () => log().includes(text));
  await ui.settle();
}

test('beside the comments, it does not send them', async () => {
  await until('the projects', () => has('Tide Clock'));
  page.postMessage({ go: 'appliance:tide-clock' });
  await until('its board', () => has('Load Journal'));
  await click('All Comments (1)');
  await until('the one that is there', () => !!button('I Wrote This'));
  await click('I Wrote This');
  await until('the comments', () => !!button('Send')?.enabled);
  await command('echo first');
  assert.equal(await asked(), '');
  assert.ok(button('Send')?.enabled);
});

test('on an empty board, it does not open Customize', async () => {
  page.postMessage({ empty: true });
  await until('no cards', () => !!button('Add Cards'));
  await command('echo second');
  assert.ok(button('Add Cards') && !button('Done'), 'Customize is open');
});
