// A window that another one closes, or opens again, lets go of what it started,
// and starts nothing more.

import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readdir, realpath, rm, writeFile } from 'node:fs/promises';
import type { Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { BUILDS } from './driver.ts';

const here = (file: string) => fileURLToPath(new URL(file, import.meta.url));

/** The files there are once the window has ended, which it is told to do at once, or when `until` is there. */
async function left(code: string, until?: string): Promise<string[]> {
  const home = await realpath(await mkdtemp(join(tmpdir(), 'appliance-ending-')));
  const plugins = join(home, '.appliance/shell-plugins');
  await mkdir(join(plugins, 'coded'), { recursive: true });
  await writeFile(join(home, '.appliance/shell-window.json'), JSON.stringify(BUILDS));
  await writeFile(join(plugins, 'coded/plugin.json'), '{"version":1,"id":"coded","name":"Coded"}');
  await writeFile(
    join(plugins, 'coded/main.ts'),
    `import { writeFileSync } from 'node:fs';
const did = (what: string) => writeFileSync(${JSON.stringify(plugins)} + '/' + what, '');
did('read');
${code}`
  );
  const wanted = join(plugins, until ?? 'never');
  const child = spawn(process.execPath, [here('./headless-window.mjs'), here('../src/desktop.ts'), wanted], {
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
  let force = setTimeout(() => child.kill('SIGKILL'), 40_000);
  try {
    if (until) {
      await Promise.race([new Promise((resolve) => child.stdout!.once('data', resolve)), ended]);
      assert.ok(existsSync(join(plugins, `starting.coded.${child.pid}`)));
      // As the launcher does. By itself the mark goes after three seconds.
      clearTimeout(force);
      force = setTimeout(() => child.kill('SIGKILL'), 1000);
    }
    (child.stdio[3] as Socket).end();
    await ended;
    return (await readdir(plugins)).filter((name) => name !== 'coded').sort();
  } finally {
    clearTimeout(force);
    child.kill('SIGKILL');
    await ended;
    await rm(home, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
  }
}

// Whatever starts with “starting.” would say the next time that the plugin ended Appliance.
test('a window ends by itself, and its plugins are stopped', async () => {
  const code = `export default (shell: any) => { shell.onStop(() => did('stopped')); did('started'); };`;
  assert.deepEqual(await left(code, 'started'), ['read', 'started', 'stopped']);
});

test('a plugin that is still starting is stopped too', async () => {
  const code = `export default (shell: any) => { shell.onStop(() => did('stopped')); did('started'); return new Promise(() => {}); };`;
  assert.deepEqual(await left(code, 'started'), ['read', 'started', 'stopped']);
});

test('a window that is told to end while it opens starts no plugin', async () => {
  assert.deepEqual(await left(`export default () => did('started');`), []);
});

test('nor one that was read by then', async () => {
  const code = `await new Promise((resolve) => setTimeout(resolve, 200));
export default () => did('started');`;
  assert.deepEqual(await left(code, 'read'), ['read']);
});
