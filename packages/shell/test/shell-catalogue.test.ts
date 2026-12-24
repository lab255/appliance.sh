// Someone who only uses appliances, until they want to build one.

import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { click, finish, fits, has, home, start, ui, until, widgets } from './driver.ts';

before(() => start(undefined, null));
after(finish);

const prefs = async () => JSON.parse(await readFile(join(home, '.appliance/shell-window.json'), 'utf8'));
/** A side of the switch between the two: a label, right after what is pressed. */
const side = (label: string) => {
  const all = widgets();
  return all.find((w, n) => w.kind === 'Surface' && all[n + 1]?.kind === 'Label' && all[n + 1].text === label);
};
const switchTo = (label: string) => ui.act({ cmd: 'clickId', id: side(label)!.id });
const button = (label: string) => widgets().find((w) => w.kind === 'Button' && w.text === label);

test('a new computer opens the Catalogue, with nothing about building', async () => {
  await until('what there is to get', () => has('Journal'));
  assert.equal(ui.command({ cmd: 'dump' }).windows[0].title, 'Catalogue');
  assert.ok(!side('Workspace'));
  assert.ok(!has('Create Appliance'));
});

test('getting one asks first, and then it can be used', async () => {
  await click('Get');
  await until('what it asks for', () => has('Allow and Install'));
  assert.ok(widgets().some((w) => w.text.includes('Keep files of its own')));
  await click('Cancel');
  await until('the catalogue again', () => !!button('Get'));
  await click('Get');
  await until('what it asks for', () => has('Allow and Install'));
  await click('Allow and Install');
  await until('it is there', () => !!button('Open'));
  const [app] = Object.values(JSON.parse(await readFile(join(home, 'apps.json'), 'utf8'))) as { granted: string[] }[];
  assert.deepEqual(app.granted, ['mount:data']);
  await click('Open');
  await until('its page', () => !!button('Done') && widgets().some((w) => w.kind === 'WebView'));
  assert.ok(!button('Comment'));
  await click('Done');
  await until('it is running', () => has('Running'));
  await click('Stop');
  await until('it stopped', () => has('Not running'));
});

/** As the sidebar's row for it does. */
const rows = new BroadcastChannel('shell-go');
after(() => rows.close());
const choose = (place: string) => rows.postMessage(place);

test('the Workspace is there once it is asked for, and each keeps its place', async () => {
  choose('build');
  await until('what the Workspace is', () => !!button('Turn On the Workspace'));
  await click('Turn On the Workspace');
  await until('the Workspace', () => has('Create Appliance') && !!side('Workspace'));
  assert.deepEqual(await prefs(), { workspace: true, together: true });
  await switchTo('Catalogue');
  await until('the Catalogue, not the offer that was taken', () => has('A diary that stays here.'));
  choose('installed');
  await until('what is installed', () => has('Add from a File'));
  await switchTo('Workspace');
  await until('the Workspace as it was left', () => has('Create Appliance'));
  await switchTo('Catalogue');
  await until('the Catalogue as it was left', () => has('Add from a File'));
});

test('it can be put away again, and building is out of sight', async () => {
  choose('settings');
  await until('settings', () => !!button('Turn Off') && !!button('Choose'));
  // There is no launcher here to open another window, so it is for the next time.
  await click('Choose');
  await until('it is kept', () => has('Each has its own window the next time Appliance opens.') || has('Chosen'));
  assert.deepEqual(await prefs(), { workspace: true, together: false });
  await click('Turn Off');
  await until('no way to it', () => !widgets().some((w) => w.items?.includes('Workspace')) && !!button('Turn On'));
  assert.equal((await prefs()).workspace, false);
});

test('a page that is too tall scrolls inside the window', async () => {
  await ui.act({ cmd: 'resize', window: 1, width: 380, height: 200 });
  for (const place of ['settings', 'installed', 'build', 'browse']) {
    choose(place);
    await new Promise((r) => setTimeout(r, 50));
    await ui.settle();
    fits(200);
  }
});

test('nothing went wrong unseen', () => assert.equal(ui.errors, 0));
