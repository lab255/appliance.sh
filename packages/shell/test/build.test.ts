// A packaged Appliance leaves out what runs other people's code as part of it.

import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { BroadcastChannel } from 'node:worker_threads';
import { PREFS, type Changeable } from '../src/applets.ts';
import { readBuild } from '../src/build.ts';
import { DesktopHost } from '../src/desktop-host.ts';
import { DesktopPlugins } from '../src/desktop-plugins.ts';
import { writePrefs } from '../src/windows.ts';
import { finish, has, start, until, widgets } from './driver.ts';

let folder: string;
before(async () => {
  folder = await mkdtemp(join(tmpdir(), 'appliance-build-'));
});
after(async () => {
  await finish();
  await rm(folder, { recursive: true, force: true });
});

test('a checkout can be changed, and a packaged app asks first if it says so', async () => {
  assert.deepEqual(readBuild(), { packaged: false, changeable: 'always', both: false });
  const says = async (json: string) => {
    await writeFile(join(folder, 'build.json'), json);
    const { packaged, changeable } = readBuild(folder);
    assert.ok(packaged);
    return changeable;
  };
  assert.equal(await says('{"changeable":true}'), 'asked');
  assert.equal(await says('{"changeable":false}'), 'never');
  assert.equal(await says('{}'), 'never');
  assert.equal(await says('{"changeable":"yes"}'), 'never');
  await assert.rejects(says('{'));
  for (const [json, both] of [
    ['{"both":true}', true],
    ['{"both":"true"}', false],
    ['{}', false],
  ] as const) {
    await says(json);
    assert.equal(readBuild(folder).both, both, json);
  }
  // What Settings says of it, and nothing where it isn't whole.
  await writeFile(join(folder, 'build.json'), '{"name":"Some App","version":"1.2.3"}');
  assert.deepEqual(readBuild(folder).release, { name: 'Some App', version: '1.2.3' });
  await writeFile(join(folder, 'build.json'), '{"name":"Some App"}');
  assert.equal(readBuild(folder).release, undefined);
  // An app without it is damaged, not a checkout.
  for (const name of ['Some.app', 'Some.APP'])
    assert.throws(() => readBuild(join(folder, name, 'Contents/Resources/shell')), { code: 'ENOENT' });
});

test('a plugin with code is listed, not run, and left as it is for an Appliance that runs it', async () => {
  const plugin = (id: string) => ({ id, name: id, about: '', buttons: [], blocks: [], agents: [], code: '1' });
  const theirs = new DesktopPlugins(folder);
  const ours = new DesktopPlugins(folder, false);
  await theirs.save(plugin('coded'));
  await theirs.save({ ...plugin('plain'), code: undefined, buttons: [{ title: 'Test', run: 'make test' }] });
  const mark = join(folder, '.appliance/shell-plugins/starting.coded.99999999');
  await writeFile(mark, '');

  assert.deepEqual(await ours.suspects(), []);
  assert.ok(existsSync(mark));
  const [coded, plain] = await ours.list();
  assert.match(coded.problem!, /has code/);
  assert.equal(coded.plugin, null);
  assert.equal(plain.plugin?.id, 'plain');
  await assert.rejects(ours.load(plugin('coded')), /has code/);
  await assert.rejects(ours.save(plugin('more')), /has code/);
  await assert.rejects(ours.open(ours.where('coded')), /has code/);
  assert.equal((await theirs.list())[0].plugin?.code, '1');

  // Where it is asked, the choice in Settings decides, and where it is not, that has no say.
  const parts = (changeable: Changeable) => {
    const { self, plugins, asksChanges } = new DesktopHost({ home: folder, packaged: true, changeable });
    return [!!self, plugins.code, asksChanges];
  };
  assert.deepEqual(
    [parts('asked'), parts('never')],
    [
      [false, false, true],
      [false, false, false],
    ]
  );
  writePrefs({ ...PREFS, changes: true }, folder);
  assert.deepEqual(
    [parts('asked'), parts('never')],
    [
      [true, true, true],
      [false, false, false],
    ]
  );
});

test('only a packaged app says that what is missing comes back by installing it again', () => {
  assert.equal(new DesktopHost({ home: folder, packaged: true, changeable: 'never' }).packaged, true);
  assert.equal(new DesktopHost({ home: folder }).packaged, false);
});

test('its window offers neither', async () => {
  await start(undefined, null, './fixed-app.ts');
  const go = new BroadcastChannel('shell-go');
  go.unref();
  let said = '';
  go.onmessage = (event) => void (said = (event as unknown as { data: string }).data);
  go.postMessage('plugins');
  await until('the plugins', () => has('Add a Plugin') && has('Postgres'));
  // A checkout on the same computer left a project to change Appliance with, and later another window made one.
  const changing = () => has('Appliance Desktop') || has('appliance-desktop');
  assert.ok(has('Corner Shop') && !changing());
  go.postMessage('look');
  await until('it looked', () => said !== '');
  assert.equal(said, 'nothing was sent');
  assert.ok(!changing());
  assert.ok(!has('Overview'));
  assert.ok(!has('Make…'));
  assert.ok(!has('Change Appliance itself: add pages, commands and a status line, or replace the sidebar and boards.'));
  go.postMessage('settings');
  await until('settings', () => has('Open Plugins'));
  assert.ok(!has('Change Appliance Itself'));
  // Sample data is of no version.
  assert.ok(!widgets().some((w) => w.text?.startsWith('Version ')));
  go.close();
});
