// Who only uses apps sees nothing of building them, whatever plugins are on.

import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { button, click, COMMAND, finish, has, press, start, ui, until, widgets } from './driver.ts';

const PLUGIN = `export default (shell) => {
  shell.page({ id: 'tips', title: 'Tips', in: 'catalogue', view: () => shell.ui.Text('A tip') });
  shell.strip(() => shell.ui.Text(shell.appliances().length + ' boards'));
  shell.command({ id: 'hi', title: 'Say Hi', key: 'u', run: () => shell.open('tips') });
}`;
const go = new BroadcastChannel('shell-go');
before(() =>
  start(async (home) => {
    const folder = join(home, '.appliance/shell-plugins/tips');
    await mkdir(folder, { recursive: true });
    await writeFile(join(folder, 'plugin.json'), JSON.stringify({ version: 1, id: 'tips', name: 'Tips' }));
    await writeFile(join(folder, 'main.ts'), PLUGIN);
  }, null)
);
after(async () => {
  go.close();
  await finish();
});

const BUILDING =
  /\b(?:projects?|workspaces?|boards?|terminals?|agents?|plugins?|cards?|code|commands?|comments?|build\w*|deploy\w*)\b/i;
/** The one way there, at the foot of the sidebar, and what is said of pages that plugins add. */
const DOORS = ['Build Your Own', 'From Plugins'];
const building = () =>
  widgets()
    .flatMap(({ text, a11yLabel, placeholder, items = [] }) => [text, a11yLabel, placeholder, ...items])
    .filter((said): said is string => !!said && !DOORS.some((door) => door.toLowerCase() === said.toLowerCase()))
    .filter((said) => BUILDING.test(said));

test('no page of the Catalogue says a word of building', async () => {
  const page = async (what: string, there: () => boolean) => {
    await until(what, there);
    assert.deepEqual(building(), [], what);
  };
  await page('what there is to get', () => has('Journal') && !!button('Get'));
  await click('Get');
  await page('the page of an app', () => has('Back') && !!button('Get') && has('MIT'));
  await click('Get');
  await page('what it asks for', () => !!button('Allow and Install'));
  await click('Allow and Install');
  await page('its page, installed', () => !!button('Open') && !button('Allow and Install'));
  await click('Open');
  await page('the app', () => !!button('Done') && widgets().some((w) => w.kind === 'WebView'));
  await click('Done');
  await page('home', () => has('Your Apps') && has('Running'));
  go.postMessage('installed');
  await page('what is installed', () => has('Running') && !!button('Uninstall…'));
  await click('Stop');
  await page('what is installed, stopped', () => has('Stopped'));
});

test('a plugin has its page there, but no line and no command', async () => {
  go.postMessage('ext:catalogue:tips/tips');
  await until('its page', () => has('A tip'));
  assert.deepEqual(building(), []);
  go.postMessage('installed');
  await until('what is installed', () => !!button('Uninstall…'));
  await press({ Character: 'u' }, COMMAND);
  await ui.settle();
  assert.ok(!has('A tip'));
});

test('the check finds such words', () => {
  for (const said of ['Plugins…', '1 board', 'New Project', 'Show Terminal']) assert.match(said, BUILDING);
});
