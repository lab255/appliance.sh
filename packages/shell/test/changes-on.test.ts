// An installed app where changes to Appliance itself were turned on.

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { button, BUILDS, click, finish, home, start, ui, until, widgets } from './driver.ts';

before(() =>
  start(
    async (home) => {
      const folder = join(home, '.appliance/shell-plugins/coded');
      await mkdir(folder, { recursive: true });
      await writeFile(join(folder, 'plugin.json'), '{"version":1,"id":"coded","name":"Coded"}');
      // What one leaves that ended Appliance while it started.
      const gone = spawnSync(process.execPath, ['-e', '']).pid;
      await writeFile(join(home, `.appliance/shell-plugins/starting.crashed.${gone}`), '');
      const mark = JSON.stringify(join(home, 'ran'));
      await writeFile(
        join(folder, 'main.ts'),
        `import { writeFileSync } from 'node:fs'; writeFileSync(${mark}, ''); export default () => {};`
      );
    },
    { ...BUILDS, changes: true },
    './asked-app.ts'
  )
);
after(finish);

test('it says that this is on, with the way to turn it off, also after a plugin crashed', async () => {
  await until('that it is on', () =>
    widgets().some(({ text }) => text?.endsWith('Changes to Appliance itself are on.'))
  );
  assert.ok(widgets().some(({ text }) => text?.includes('crashed') && text.includes('are on.')));
  await until('the plugin', () => existsSync(join(home, 'ran')));
  await click('Open Settings');
  await until('the switch', () => !!button('Turn Off…'));
});

test('nothing went wrong unseen', () => assert.equal(ui.errors, 0));
