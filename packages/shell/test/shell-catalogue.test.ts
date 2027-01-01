// Someone who only uses appliances, until they want to build one.

import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { button, click, finish, fits, has, home, replace, start, ui, until, widgets } from './driver.ts';

before(() => start(undefined, null));
after(finish);

const kept = () => join(home, '.appliance/shell-window.json');
const prefs = async () => JSON.parse(await readFile(kept(), 'utf8'));
/** What was chosen is shown at once, and is in the file a moment later. */
const saved = (key: string, value: boolean) =>
  until(`${key} in the file`, () => existsSync(kept()) && JSON.parse(readFileSync(kept(), 'utf8'))[key] === value);
/** A side of the switch between the two: a label, right after what is pressed. */
const side = (label: string) => {
  const all = widgets();
  return all.find((w, n) => w.kind === 'Surface' && all[n + 1]?.kind === 'Label' && all[n + 1].text === label);
};
const switchTo = (label: string) => ui.act({ cmd: 'clickId', id: side(label)!.id });

test('a new computer opens the Catalogue, with nothing about building', async () => {
  await until('what there is to get', () => has('Journal'));
  assert.equal(ui.command({ cmd: 'dump' }).windows[0].title, 'Catalogue');
  assert.ok(!side('Workspace'));
  assert.ok(!has('Create Project'));
});

test('it says once what this is, until that is closed', async () => {
  await until('the welcome', () => has('Welcome to Appliance'));
  await saved('welcomed', true);
  await click('Close');
  await until('no welcome', () => !has('Welcome to Appliance'));
  assert.ok(has('Journal'));
});

test('getting one asks first, and then it can be used', async () => {
  await click('Get');
  await until('its page', () => has('Back') && !!button('Get') && has('A diary that stays here.'));
  assert.ok(has('MIT') && has('1.2.0') && !has('Allow and Install'));
  await click('Get');
  await until('what it asks for', () => has('Allow and Install'));
  assert.ok(widgets().some((w) => w.text.includes('Keep files of its own')));
  await click('Cancel');
  await until('its page again', () => has('Back') && !!button('Get'));
  await click('Get');
  await until('what it asks for', () => has('Allow and Install'));
  await click('Allow and Install');
  await until('it is there', () => !!button('Open'));
  const [app] = Object.values(JSON.parse(await readFile(join(home, 'apps.json'), 'utf8'))) as { granted: string[] }[];
  assert.deepEqual(app.granted, ['mount:data']);
  await click('Open');
  await until('its page', () => !!button('Done') && widgets().some((w) => w.kind === 'WebView'));
  const high = widgets().find((w) => w.kind === 'WebView')!.frame[3];
  assert.ok(high > 600, `it has all the room there is, not ${high}`);
  assert.ok(!button('Comment'));
  await click('Done');
  await until('it is running', () => has('Running'));
  await click('Stop');
  await until('it stopped', () => has('Stopped'));
});

test('installing it again never brings another release', async () => {
  const [id] = Object.keys(JSON.parse(await readFile(join(home, 'apps.json'), 'utf8')));
  const file = join(home, 'apps.json');
  const kept = async () => JSON.parse(await readFile(file, 'utf8'))[id];
  // As if it had been allowed one more thing, which was taken back.
  const app = await kept();
  await replace(file, { [id]: { ...app, given: [...app.granted, 'egress:example.org'] } });
  await ui.act({ cmd: 'clickId', id: widgets().find((w) => w.a11yLabel?.endsWith('What it can do'))!.id });
  await until('its page', () => button('Install Again')?.enabled === true);
  await click('Install Again');
  await until('what it asks for', () => !!button('Allow and Install'));
  await writeFile(join(home, 'next-release'), '');
  await click('Allow and Install');
  await until('that it changed', () => widgets().some((w) => w.text.startsWith('This app changed while')));
  assert.deepEqual([(await kept()).version, (await kept()).digest], ['1.2.0', 'sha256:1']);
  // There is only the other one now, which is an update and says so once this try is over.
  await until('the update', () => !!button('Update'));
  assert.ok(has('1.3.0') && !button('Install Again'));
  await rm(join(home, 'next-release'));
  await replace(file, { [id]: app });
  await click('Back');
});

test('one whose publisher nobody vouches for now can still be opened, after asking', async () => {
  const lapsed = join(home, 'lapsed');
  const states = async () =>
    Object.values(JSON.parse(await readFile(join(home, 'apps.json'), 'utf8')) as Record<string, { state: string }>).map(
      (app) => app.state
    );
  await writeFile(lapsed, '');
  await click('Open Journal');
  await until('the question', () => !!button('Open Once'));
  assert.ok(has('Open Journal from an unknown publisher?'));
  assert.ok(widgets().some((w) => w.text.startsWith('It says it is by “Example”')));
  assert.ok(!widgets().some((w) => w.kind === 'WebView' || w.text.startsWith('It did not open')));
  await click('Cancel');
  await until('what is installed', () => has('Stopped'));
  assert.deepEqual(await states(), ['stopped']);

  await click('Open Journal');
  await until('the question again', () => !!button('Open Once'));
  await click('Open Once');
  await until('its page', () => widgets().some((w) => w.kind === 'WebView'));
  assert.ok(!button('Open Once'));
  await click('Done');
  await until('it is running', () => has('Running'));
  await click('Stop Journal');
  await until('it stopped', () => has('Stopped'));

  // It was for that time only. This is for longer.
  await click('Open Journal');
  await until('the question once more', () => !!button('Open and Remember for 30 Days'));
  await click('Open and Remember for 30 Days');
  await until('its page', () => widgets().some((w) => w.kind === 'WebView'));
  await click('Done');
  await until('it is running', () => has('Running'));
  await click('Stop Journal');
  await until('it stopped', () => has('Stopped'));
  await click('Open Journal');
  await until('its page, without a question', () => widgets().some((w) => w.kind === 'WebView'));
  await click('Done');
  await until('it is running', () => has('Running'));
  await click('Stop Journal');
  await until('it stopped', () => has('Stopped'));
  await rm(lapsed);
  await rm(join(home, 'remembered'));
});

test('what an earlier try answers is not shown in place of a later one', async () => {
  const slow = join(home, 'slow');
  await writeFile(join(home, 'lapsed'), '');
  await writeFile(slow, '');
  await click('Open Journal');
  await until('the first try is on its way', () => existsSync(`${slow}-now`));
  await click('Done');
  await until('what is installed', () => has('Stopped'));
  await rm(join(home, 'lapsed'));
  await click('Open Journal');
  await until('its page', () => widgets().some((w) => w.kind === 'WebView'));
  // Now the first one says that nobody vouches for it.
  await rm(`${slow}-now`);
  await new Promise((r) => setTimeout(r, 1000));
  await ui.settle();
  assert.ok(widgets().some((w) => w.kind === 'WebView') && !button('Open Once'));
  await click('Done');
  await until('it is running', () => has('Running'));
  await click('Stop Journal');
  await until('it stopped', () => has('Stopped'));
});

/** Another publisher's takes the place of the installed Journal. */
const replaceBy = async (publisher: string, digest: string) => {
  const file = join(home, 'apps.json');
  const all = JSON.parse(await readFile(file, 'utf8'));
  const id = 'org.example.journal';
  await replace(file, { ...all, [id]: { ...all[id], digest, publisher: { name: publisher } } });
};
const byline = (publisher: string) => widgets().some((w) => w.text.startsWith(`It says it is by “${publisher}”`));

test('a yes is only about what the question was about', async () => {
  await writeFile(join(home, 'lapsed'), '');
  for (const [label, one, next] of [
    ['Open Once', 'Example', 'Second'],
    ['Open and Remember for 30 Days', 'Second', 'Third'],
  ]) {
    await click('Open Journal');
    await until(`the question about ${one}`, () => !!button(label) && byline(one));
    assert.ok(!widgets().some((w) => w.text.startsWith('It changed after you were asked')));
    await replaceBy(next, `sha256:${next}`);
    await click(label);
    await until(`a question about ${next}`, () => !!button(label) && byline(next));
    assert.ok(widgets().some((w) => w.text.startsWith('It changed after you were asked')));
    assert.ok(!existsSync(join(home, 'remembered')));
    await click('Cancel');
    await until('what is installed', () => has('Stopped'));
  }
});

test('a question shows what it was asked about, whatever a late list says', async () => {
  const slow = join(home, 'slow-list');
  const listed = () => readFileSync(join(home, 'listed'), 'utf8').length;
  // A list from the test before may still be on its way.
  for (let seen = -1; seen !== listed(); await new Promise((r) => setTimeout(r, 400))) seen = listed();
  await writeFile(join(home, 'lapsed'), '');
  await replaceBy('Third', 'sha256:3');
  await writeFile(slow, '');
  await click('Open Journal');
  await until('the first question', () => !!button('Open Once'));
  await until('its list is on its way', () => existsSync(`${slow}-now`));
  const before = listed();
  await click('Cancel');
  await until('what is installed', () => has('Stopped'));
  await replaceBy('Fourth', 'sha256:4');
  await click('Open Journal');
  await until('the question about the other', () => !!button('Open Once') && byline('Fourth'));
  await until('the lists of the page and of the other', () => listed() === before + 2);
  await ui.settle();
  // Now the first list arrives, with the publisher before.
  await rm(`${slow}-now`);
  await until('it was sent', () => listed() === before + 3);
  await new Promise((r) => setTimeout(r, 1000));
  await ui.settle();
  assert.ok(byline('Fourth') && !byline('Third'));
  await click('Cancel');
  await until('what is installed', () => has('Stopped'));
  await replaceBy('Example', 'sha256:1');
  await rm(join(home, 'lapsed'));
});

test('a late list does not bring back what an app was called before', async () => {
  const slow = join(home, 'slow-list');
  const file = join(home, 'apps.json');
  const listed = () => readFileSync(join(home, 'listed'), 'utf8').length;
  const rename = async (name: string) => {
    const all = JSON.parse(await readFile(file, 'utf8'));
    const id = 'org.example.journal';
    await replace(file, { ...all, [id]: { ...all[id], name } });
  };
  const called = (name: string) => widgets().filter((w) => w.kind === 'Label' && w.text === name).length;
  for (let seen = -1; seen !== listed(); await new Promise((r) => setTimeout(r, 400))) seen = listed();
  await writeFile(slow, '');
  await click('Open Journal');
  await until('its page', () => widgets().some((w) => w.kind === 'WebView'));
  await until('its list is on its way', () => existsSync(`${slow}-now`));
  const before = listed();
  await rename('Diary');
  await click('Done');
  await until('its new name', () => has('Open Diary'));
  await click('Open Diary');
  await until('its page, under its new name', () => widgets().some((w) => w.kind === 'WebView') && called('Diary') > 0);
  await until('the lists of both pages', () => listed() === before + 2);
  await ui.settle();
  const shown = called('Diary');
  // Now the first list arrives, with the name before.
  await rm(`${slow}-now`);
  await until('it was sent', () => listed() === before + 3);
  await new Promise((r) => setTimeout(r, 1000));
  await ui.settle();
  assert.deepEqual([called('Diary'), called('Journal')], [shown, 0]);
  await rename('Journal');
  await click('Done');
  await until('it is running', () => has('Running') && has('Stop Journal'));
  await click('Stop Journal');
  await until('it stopped', () => has('Stopped'));
});

/** As the sidebar's row for it does. */
const rows = new BroadcastChannel('shell-go');
after(() => rows.close());
const choose = (place: string) => rows.postMessage(place);

test('the Workspace is there once it is asked for, and each keeps its place', async () => {
  choose('build');
  await until('what the Workspace is', () => !!button('Turn On the Workspace'));
  await click('Turn On the Workspace');
  await until('the Workspace', () => has('Create Project') && !!side('Workspace'));
  await until('how to comment, said once', () =>
    has('Right-click any part of Appliance, outside an app’s own page, to say what should change.')
  );
  assert.deepEqual(await prefs(), { workspace: true, together: true, changes: false, welcomed: true, hinted: true });
  await switchTo('Catalogue');
  await until('the Catalogue, not the offer that was taken', () => has('Your Apps'));
  choose('installed');
  await until('what is installed', () => has('Add from a File'));
  await switchTo('Workspace');
  await until('the Workspace as it was left', () => has('Create Project'));
  await switchTo('Catalogue');
  await until('the Catalogue as it was left', () => has('Add from a File'));
});

test('it can be put away again, and building is out of sight', async () => {
  choose('settings');
  await until('settings', () => !!button('Turn Off') && !!button('Choose'));
  // There is no launcher here to open another window, so it is for the next time.
  await click('Choose');
  await until('it is kept', () => has('Each has its own window the next time Appliance opens.') || has('Chosen'));
  await saved('together', false);
  assert.deepEqual(await prefs(), { workspace: true, together: false, changes: false, welcomed: true, hinted: true });
  await click('Turn Off');
  await until('no way to it', () => !widgets().some((w) => w.items?.includes('Workspace')) && !!button('Turn On'));
  assert.equal((await prefs()).workspace, false);
});

test('a page that is too tall scrolls inside the window', async () => {
  await ui.act({ cmd: 'resize', window: 1, width: 380, height: 200 });
  for (const place of ['settings', 'installed', 'build', 'browse', 'app:org.example.journal']) {
    choose(place);
    await new Promise((r) => setTimeout(r, 50));
    await ui.settle();
    fits(200);
  }
});

test('all the answers to that question fit in a narrow window', async () => {
  await writeFile(join(home, 'lapsed'), '');
  await ui.act({ cmd: 'resize', window: 1, width: 380, height: 600 });
  choose('open:org.example.journal');
  await until('the question', () => !!button('Open Once'));
  for (const label of ['Cancel', 'Open Once', 'Open and Remember for 30 Days']) {
    const [x, , width] = button(label)!.frame;
    assert.ok(x >= 0 && x + width <= 380, `“${label}” is from ${x} to ${x + width}`);
  }
});

test('nothing went wrong unseen', () => assert.equal(ui.errors, 0));
