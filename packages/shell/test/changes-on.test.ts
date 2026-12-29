// An installed app where changes to Appliance itself were turned on.

import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { button, BUILDS, click, finish, has, home, start, ui, until } from './driver.ts';

before(() =>
  start(
    async (home) => {
      const folder = join(home, '.appliance/shell-plugins/coded');
      await mkdir(folder, { recursive: true });
      await writeFile(join(folder, 'plugin.json'), '{"version":1,"id":"coded","name":"Coded"}');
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

test('plugins with code run, and it says that this is on, with the way to turn it off', async () => {
  await until('that it is on', () => has('Changes to Appliance itself are on.'));
  await until('the plugin', () => existsSync(join(home, 'ran')));
  await click('Open Settings');
  await until('the switch', () => !!button('Turn Off…'));
});

test('nothing went wrong unseen', () => assert.equal(ui.errors, 0));
