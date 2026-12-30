// Plugins with code: they change the window, and are gone from it when off.

import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { BroadcastChannel } from 'node:worker_threads';
import { after, before, test } from 'node:test';
import { addAction, boardJson, newBoard } from '../src/model.ts';
import { click, COMMAND, finish, has, home, log, press, start, ui, until, widgets } from './driver.ts';

const channel = new BroadcastChannel('shell-go');
channel.unref();
const go = (place: string) => channel.postMessage(place);
const starts = (text: string) => widgets().some((w) => w.text.startsWith(text));
const folder = () => join(home, '.appliance/shell-plugins');
const plugin = async (home: string, id: string, name: string, code: string) => {
  await mkdir(join(home, '.appliance/shell-plugins', id), { recursive: true });
  await writeFile(join(home, '.appliance/shell-plugins', id, 'plugin.json'), JSON.stringify({ version: 1, id, name }));
  await writeFile(join(home, '.appliance/shell-plugins', id, 'main.ts'), code);
};
/** All of these say On, so it is by the name each has besides. */
const toggle = (name: string) => ui.act({ cmd: 'toggle', label: `Use ${name}` });

const FOCUS = `
import { Button, Column, Text, signal } from 'aluminium';
import type { Child } from 'aluminium';
const presses = signal(0);
export default async function start(shell: any): Promise<void> {
  shell.page({ id: 'hello', title: 'Hello Page', icon: 'no-such-icon', view: (): Child => Column(
    Text(() => 'Pressed ' + presses.get()),
    Button('Press Me').onClick(() => presses.set(presses.peek() + 1))
  ) });
  shell.strip(() => Text('Watching ' + shell.appliances().length));
  shell.command({ id: 'hi', title: 'Say Hi', key: 'u', run: () => shell.open('hello') });
  shell.command({ id: 'steal', title: 'Steal', key: 'e', run: () => shell.toast('stolen') });
  shell.replace('board', (original: () => Child) => Column(
    Text('Focus on ' + shell.current().title),
    Button('Go Greet').onClick(() => shell.press('greet')),
    original()
  ).grow());
  await shell.write('kept ' + ((await shell.read()) ?? 'nothing'));
  shell.onStop(() => { (globalThis as any).stopped = true; });
}`;

before(() =>
  start(async (home) => {
    await mkdir(join(home, '.appliance/shell'), { recursive: true });
    await mkdir(join(home, '.appliance/vm/appliance/workspace'), { recursive: true });
    await writeFile(join(home, '.appliance/vm/appliance/vm.json'), JSON.stringify({ dev: true, running: true }));
    const board = newBoard('Shop');
    addAction(board, 'Greet', 'echo greeted $((40 + 2))');
    await writeFile(join(home, '.appliance/shell/shop.json'), boardJson(board));
    await plugin(home, 'a-focus', 'Focus', FOCUS);
    await plugin(
      home,
      'b-late',
      'Late',
      `export default (s) => { s.strip(() => s.ui.Text('half')); throw new Error('no luck'); }`
    );
    await plugin(
      home,
      'c-wrong',
      'Wrong',
      `export default (s) => { s.page({ id: 'x', title: 'Broken Page', view: () => { throw new Error('bad page'); } }); }`
    );
  })
);
after(finish);

test('a plugin draws around the board, adds a line, and presses buttons', async () => {
  await until('its board', () => has('Focus on Shop'));
  assert.ok(has('Build This Board'), 'the original is inside');
  assert.ok(has('Watching 1'));
  assert.ok(has('Hello Page') && has('Plugins'), 'its icon has no known name, which costs the sidebar nothing');
  await click('Go Greet');
  await until('it ran in the appliance', () => log().includes('greeted 42'));
  assert.equal(await readFile(join(folder(), 'a-focus/kept'), 'utf8'), 'kept nothing');
});

test('its command has a shortcut, but never one of Appliance’s', async () => {
  await press({ Character: 'u' }, COMMAND);
  await until('its page', () => has('Pressed 0'));
  await click('Press Me');
  await until('it works', () => has('Pressed 1'));
  go('appliance:shop');
  await until('the board', () => has('Focus on Shop'));
  await press({ Character: 'e' }, COMMAND);
  await until('Customize, as ever', () => has('Add a Card'));
  await click('Done');
});

test('one that fails is kept to itself, and says why', async () => {
  assert.ok(!has('half'), 'nothing is left of one that did not start');
  go('ext:workspace:c-wrong/x');
  await until('no page', () => has('This page could not be drawn. See Plugins for the reason.'));
  go('plugins');
  await until('why', () => has('It did not start: no luck') && has('It could not draw: bad page'));
  assert.ok(has('Watching 1'), 'the others go on');
});

test('Appliance’s own board is a choice away, and off is off', async () => {
  const picker = widgets().find((w) => w.a11yLabel === 'Who draws: Boards')!;
  assert.deepEqual(picker.items, ['Appliance', 'Focus']);
  await ui.act({ cmd: 'select', id: picker.id, index: 0 });
  // The list shows it at once, so that says nothing.
  const state = join(folder(), 'state.json');
  await until('it was kept', () => existsSync(state) && JSON.parse(readFileSync(state, 'utf8')).picks.board === '');
  go('appliance:shop');
  await until('the board as it was', () => has('Build This Board') && !has('Focus on Shop'));
  go('plugins');
  await until('the page', () => has('Who Draws What'));
  await toggle('Focus');
  await until('gone', () => !has('Watching 1') && !has('Who Draws What'));
});

test('make one here: it is read first, then it is in the window at once', async () => {
  const name = widgets().find((w) => w.kind === 'TextInput' && w.placeholder === 'Its name')!;
  await ui.act({ cmd: 'type', id: name.id, text: 'My Overview' });
  await click('Make…');
  await until('its code', () => starts('// What Appliance runs when this plugin is on.'));
  assert.ok(starts('Read the code. It runs as part of Appliance'));
  assert.ok(!has('1 of 1 running'));
  await click('Add');
  await until('its line', () => has('1 of 1 running'));
  // Changed by hand, then loaded again.
  const file = join(folder(), 'my-overview/main.ts');
  await writeFile(file, (await readFile(file, 'utf8')).replace("' running'", "' awake'"));
  await click('Reload My Overview');
  await until('the change', () => has('1 of 1 awake') && !has('1 of 1 running'));
});

test('a plugin can draw the sidebar', async () => {
  const code = `export default (shell) => shell.replace('sidebar', () => shell.ui.Column(
    ...shell.places().map((p) => shell.ui.Button('Go to ' + p.title).onClick(() => shell.open(p.key)))));`;
  await writeFile(join(folder(), 'my-overview/main.ts'), code);
  await click('Reload My Overview');
  await until('its own rows', () => has('Go to Agents') && has('Go to Shop'));
  await click('Go to Shop');
  await until('the board', () => has('Build This Board'));
});

test('nothing went wrong unseen', () => assert.equal(ui.errors, 0));
