// A window that another one closes, or opens again, lets go of what it started.

import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdir, mkdtemp, readdir, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { BUILDS } from './driver.ts';

const here = (file: string) => fileURLToPath(new URL(file, import.meta.url));

test('a window ends by itself, and no plugin of it seems to have crashed', { timeout: 60_000 }, async () => {
  const home = await realpath(await mkdtemp(join(tmpdir(), 'appliance-ending-')));
  const plugins = join(home, '.appliance/shell-plugins');
  await mkdir(join(plugins, 'coded'), { recursive: true });
  await writeFile(join(home, '.appliance/shell-window.json'), JSON.stringify(BUILDS));
  await writeFile(join(plugins, 'coded/plugin.json'), '{"version":1,"id":"coded","name":"Coded"}');
  await writeFile(join(plugins, 'coded/main.ts'), 'export default () => {};');
  const mark = join(plugins, 'starting.coded.PID');
  const child = spawn(process.execPath, [here('./headless-window.mjs'), here('../src/desktop.ts'), mark], {
    stdio: ['ignore', 'pipe', 'inherit', 'pipe'],
    env: {
      ...process.env,
      HOME: home,
      USERPROFILE: home,
      BB_CLI: join(home, 'no-bb'),
      APPLIANCE_CLI: JSON.stringify([process.execPath, here('./appliance-stand-in.mjs')]),
      APPLIANCE_SHELL_KEEPER: String(process.pid),
    },
  });
  const ended = new Promise((resolve) => child.on('exit', resolve));
  const force = setTimeout(() => child.kill('SIGKILL'), 40_000);
  try {
    await Promise.race([new Promise((resolve) => child.stdout!.once('data', resolve)), ended]);
    const marks = async () => (await readdir(plugins)).filter((name) => name.startsWith('starting.'));
    assert.deepEqual(await marks(), [`starting.coded.${child.pid}`]);
    // All that the launcher does before it uses force.
    (child.stdio[3] as import('node:net').Socket).end();
    // It uses force after a second. By itself the mark goes after three.
    setTimeout(() => child.kill('SIGKILL'), 1000);
    await ended;
    assert.deepEqual(await marks(), []);
  } finally {
    clearTimeout(force);
    child.kill('SIGKILL');
    await ended;
    await rm(home, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
  }
});
