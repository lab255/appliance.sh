// Adding a plugin, using what it brings, and doing without it again.

import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { BroadcastChannel } from 'node:worker_threads';
import { after, before, test } from 'node:test';
import { boardJson, newBoard } from '../src/model.ts';
import { click, finish, fits, has, home, log, start, ui, until, widgets } from './driver.ts';

const PLUGIN = {
  version: 1,
  id: 'tools',
  name: 'Shop Tools',
  buttons: [{ title: 'Greet', run: 'echo hello from $((40 + 2))' }],
  blocks: [{ title: 'Count', kind: 'command', run: 'echo counted' }],
  agents: [{ id: 'scribe', name: 'Scribe', run: 'printf "told: %s\\n" {task}' }],
};
const channel = new BroadcastChannel('shell-go');
channel.unref();
const go = (place: string) => channel.postMessage(place);
const file = () => join(home, '.appliance/shell-plugins/tools/plugin.json');
const board = async () => JSON.parse(await readFile(join(home, '.appliance/shell/shop.json'), 'utf8'));
const paste = async (text: string) => {
  const area = widgets().find((w) => w.kind === 'TextArea')!;
  await ui.act({ cmd: 'type', id: area.id, text });
};

before(() =>
  start(async (home) => {
    await mkdir(join(home, '.appliance/shell'), { recursive: true });
    await mkdir(join(home, '.appliance/vm/appliance/workspace'), { recursive: true });
    await writeFile(join(home, '.appliance/vm/appliance/vm.json'), JSON.stringify({ dev: true, running: true }));
    await writeFile(join(home, '.appliance/shell/shop.json'), boardJson(newBoard('Shop')));
  })
);
after(finish);

test('a plugin is read before it is added, and adding it runs nothing', async () => {
  await until('the board', () => has('Build This Board'));
  go('plugins');
  await until('the page', () => has('No plugins yet'));
  fits(760);
  await paste('{"version":1}');
  await click('Review…');
  await until('why not', () => widgets().some((w) => w.text.startsWith('This can’t be added: ')));
  await paste(JSON.stringify(PLUGIN));
  await click('Review…');
  await until('its commands', () => has('Button “Greet”: echo hello from $((40 + 2))'));
  assert.ok(has('Agent “Scribe”: printf "told: %s\\n" {task}'));
  assert.ok(!existsSync(file()), 'not before it was agreed to');
  await click('Add');
  await until('it is there', () => has('1 button, 1 card, 1 agent'));
  assert.equal(JSON.parse(await readFile(file(), 'utf8')).name, 'Shop Tools');
  assert.deepEqual((await board()).toolbar, []);
});

test('its button and block go on a board as copies, and work', async () => {
  await click('Done');
  await until('the board', () => has('Build This Board'));
  await click('Customize');
  await until('what it offers', () => has('From Shop Tools'));
  await click('Add Greet');
  await until('the button', () => has('Greet'));
  await click('Add Count');
  await until('the block', () => widgets().some((w) => w.kind === 'Button' && w.text === 'Run'));
  const { toolbar, blocks } = await board();
  assert.deepEqual(toolbar, [{ id: 'greet', title: 'Greet', run: PLUGIN.buttons[0].run }]);
  assert.deepEqual(blocks, [{ id: 'count', title: 'Count', kind: 'command', run: 'echo counted' }]);
  await click('Done');
  await click('Greet');
  await until('it ran inside', () => log().includes('hello from 42'));
});

test('its agent gets the comments, in the appliance’s own shell', async () => {
  go('agents');
  await until('the agent', () => has('From Shop Tools'));
  await click('Choose: Scribe');
  await until('it is chosen', () => has('Chosen: Scribe'));
  await click('Done');
  await click('Comment');
  await until('it waits for a press', () => has('Choose what to comment on'));
  await click('Greet');
  await until('a comment', () => has('Button “Greet”'));
  await paste('Say it louder');
  await click('Add Comment');
  await until('its count', () => has('All Comments (1)'));
  await click('Comment');
  await click('All Comments (1)');
  await click('Send');
  await until('it was told', () => log().includes('told: Read .appliance/shell/feedback.md and do what it asks.'));
  const told = '.appliance/vm/appliance/workspace/appliances/shop/.appliance/shell/feedback.md';
  assert.match(await readFile(join(home, told), 'utf8'), /Say it louder/);
});

test('without the plugin the board still works, and no other agent takes over', async () => {
  go('plugins');
  await until('the page', () => has('1 button, 1 card, 1 agent'));
  await ui.act({ cmd: 'toggle', label: 'On' });
  await until('it is off', () => existsSync(join(home, '.appliance/shell-plugins/state.json')));
  await click('Done');
  await click('Greet');
  await until('its button still runs', () => log().split('\nhello from 42').length === 3);
  await until('the shell is free', () => !has('Running'));
  await click('All Comments (1)');
  await click('Send');
  await until('why not', () => has('The agent you chose came with a plugin that is off or gone. Choose another.'));
});

test('one that ended Appliance says so for as long as it is off', async () => {
  const ended = () => widgets().some((w) => w.text.startsWith('Appliance turned this off, as it closed'));
  await writeFile(join(home, '.appliance/shell-plugins/state.json'), '{"off":["tools"],"ended":["tools"]}');
  go('plugins');
  await until('the page', () => has('1 button, 1 card, 1 agent'));
  // Adding another reads them all again.
  await paste(JSON.stringify({ ...PLUGIN, id: 'more', name: 'More Tools' }));
  await click('Review…');
  await until('its commands', () => has('Add'));
  await click('Add');
  await until('why it is off', ended);
});
