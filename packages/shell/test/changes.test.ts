// The switch in Settings of an installed app: until it is turned on, nobody
// else's code runs as part of Appliance.

import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { after, before, test } from 'node:test';
import { alert, button, BUILDS, click, DOES_HARM, finish, has, home, press, start, ui, until } from './driver.ts';

const go = new BroadcastChannel('shell-go');
const events = new BroadcastChannel('shell-events');
const told = new BroadcastChannel('shell-did');
let did: unknown[] = [];
told.onmessage = ({ data }) => did.push(data);

const prefs = async () =>
  JSON.parse(await readFile(join(home, '.appliance/shell-window.json'), 'utf8')) as Record<string, boolean>;
const settled = async () => {
  await ui.settle();
  await new Promise((r) => setTimeout(r, 50));
};
const ran = () => existsSync(join(home, 'ran'));

before(() =>
  start(
    async (home) => {
      const folder = join(home, '.appliance/shell-plugins/coded');
      await mkdir(folder, { recursive: true });
      await writeFile(join(folder, 'plugin.json'), '{"version":1,"id":"coded","name":"Coded"}');
      const off = join(home, '.appliance/shell-plugins/resting');
      await mkdir(off);
      await writeFile(join(off, 'plugin.json'), '{"version":1,"id":"resting","name":"Resting"}');
      await writeFile(join(off, 'main.ts'), '');
      await writeFile(join(home, '.appliance/shell-plugins/state.json'), '{"off":["resting"]}');
      const mark = JSON.stringify(join(home, 'ran'));
      await writeFile(
        join(folder, 'main.ts'),
        `import { writeFileSync } from 'node:fs'; writeFileSync(${mark}, ''); export default () => {};`
      );
    },
    BUILDS,
    './asked-app.ts'
  )
);
after(async () => {
  for (const channel of [go, events, told]) channel.close();
  await finish();
});

test('it is off at first, and a plugin with code says where to turn it on', async () => {
  go.postMessage('plugins');
  await until('the plugin', () =>
    has('It has code, so it isn’t used. To use it, turn on changes to Appliance itself in Settings.')
  );
  assert.ok(has('To use plugins with code, turn on changes to Appliance itself in Settings.'));
  assert.ok(!has('Make…'));
  await click('Open Settings');
  await until('the switch', () => has('Change Appliance Itself') && !!button('Turn On…'));
  assert.ok(has('Appliance Preview') && has('Version 1.2.3'));
  assert.ok(!ran());
});

test('it warns first, and neither Return nor Escape is a yes', async () => {
  for (const key of ['Enter', 'Escape']) {
    await click('Turn On…');
    await until('the warning', () => alert()?.title === 'Turn on changes to Appliance itself?');
    assert.match(alert()!.message, /can do anything on this computer that you can/);
    // One that is turned off by itself does not start with it.
    assert.match(alert()!.message, /already here will be used too: 1 plugin with code \(coded\)\.\n/);
    assert.deepEqual(alert()!.buttons, [
      { title: 'Turn On', role: DOES_HARM },
      { title: 'Cancel', role: 'Default' },
    ]);
    await press(key);
    await settled();
    assert.equal(alert(), undefined);
    assert.deepEqual([await prefs(), did], [BUILDS, []], key);
  }
});

test('once it is on every window opens again, and other choices leave it on', async () => {
  await click('Turn On…');
  await until('the warning', () => !!alert());
  events.postMessage({ Alert: { button: 0 } });
  await until('it is on', () => !!button('Turn Off…'));
  // It was answered, but not by a press, so it is still up.
  await press('Escape');
  await until('it opens again', () => did.length > 0);
  assert.deepEqual(did, [[null, true]]);
  await until('that it can’t by itself', () => has('Appliance can be changed the next time it opens.'));
  await click('Turn Off');
  await until('the Workspace is off', () => !!button('Turn On'));
  assert.deepEqual(await prefs(), { workspace: false, together: true, changes: true });
  assert.ok(!ran(), 'not in this window, which was opened without it');
});

test('it is turned off the same way', async () => {
  did = [];
  await click('Turn Off…');
  await until('the question', () => alert()?.title === 'Turn off changes to Appliance itself?');
  // It says off only once that is saved: until then it would be on again the next time.
  const lock = new DatabaseSync(join(home, '.appliance/shell-window.lock'));
  lock.exec('BEGIN EXCLUSIVE');
  await press('Enter');
  await until('the question is answered', () => !alert());
  await new Promise((done) => setTimeout(done, 300));
  assert.ok(button('Turn Off…') && !button('Turn On…'));
  assert.deepEqual([(await prefs()).changes, did], [true, []]);
  lock.close();
  await until('it is off', () => !!button('Turn On…'));
  assert.equal((await prefs()).changes, false);
  await until('it opens again', () => did.length > 0);
  assert.deepEqual(did, [[null, true]]);
});

test('a choice in a window that has not heard that it was turned off leaves it off', async () => {
  await click('Turn On…');
  await until('the warning', () => !!alert());
  events.postMessage({ Alert: { button: 0 } });
  await until('it is on', () => !!button('Turn Off…'));
  await press('Escape');
  // As another window does, or Appliance with --original.
  await writeFile(
    join(home, '.appliance/shell-window.json'),
    JSON.stringify({ workspace: false, together: true, changes: false, hinted: true })
  );
  await click('Turn On');
  await until('the page for a new project', () => !button('Turn On'));
  assert.deepEqual(await prefs(), { workspace: true, together: true, changes: false, hinted: true });
});

test('nothing went wrong unseen', () => assert.equal(ui.errors, 0));
