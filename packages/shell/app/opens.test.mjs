// Opens a Mac app that scripts/package.mjs made, or a released one, as a person does,
// sees the window of the new desktop, and closes it:
//
//   APP=<Appliance.app> SCREENS=<folder> node --test app/opens.test.mjs
//
// It needs nothing of this package, so it runs where the app was not made: on an
// older macOS. Only for CI's own computers, as it uses the home folder that is there.

import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { isHosted } from './ci.mjs';

const { APP: app, SCREENS: screens } = process.env;
if (!isHosted(process.env)) throw new Error('This would use your own ~/.appliance. It is for CI.');
const run = (command, ...args) => execFileSync(command, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const info = (key) => run('plutil', '-extract', key, 'raw', join(app, 'Contents/Info.plist')).trim();
const home = mkdtempSync(join(tmpdir(), 'appliance-opens-'));
after(() => rmSync(home, { recursive: true, force: true }));

test('the new desktop opens, shows its window, and closes', async (t) => {
  const [identifier, version, macos] = [
    info('CFBundleIdentifier'),
    info('CFBundleShortVersionString'),
    run('sw_vers', '-productVersion').trim(),
  ];
  t.diagnostic(`${identifier} ${version} on macOS ${macos}`);
  mkdirSync(screens, { recursive: true });
  const picture = (called) => run('screencapture', '-x', join(screens, `${version} on ${macos} ${called}.png`));
  const tool = join(home, 'running');
  run('swiftc', fileURLToPath(new URL('running.swift', import.meta.url)), '-o', tool);
  const running = (...what) => JSON.parse(run(tool, identifier, ...what));
  const windows = () => running().filter((each) => each.windows > 0 && each.inDock);
  /** What a question of the launcher says, which has no icon in the Dock. */
  const said = () => {
    const [launcher] = running().filter((each) => !each.inDock);
    const its = `(first process whose unix id is ${launcher?.pid ?? 0})`;
    const text = `tell application "System Events" to get value of static texts of window 1 of ${its}`;
    return spawnSync('osascript', ['-e', text], { encoding: 'utf8', timeout: 20_000 }).stdout.trim();
  };
  const until = async (what, ready) => {
    for (const end = Date.now() + 60_000; Date.now() < end; await wait(500)) if (ready()) return;
    picture(`never ${what}`);
    assert.fail(`never: ${what}. It says: “${said()}”\n${JSON.stringify(running(), null, 2)}`);
  };

  run('open', app);
  await until('a window', () => windows().length);
  const [first] = windows();
  // It is still there once it had the time to show all that is in it.
  await wait(8000);
  picture('open');
  const now = windows();
  assert.deepEqual(
    now.map(({ pid, windows }) => ({ pid, windows })),
    [{ pid: first.pid, windows: 1 }]
  );
  assert.equal(now[0].name, info('CFBundleName'));
  running('quit');
  await until('it is closed', () => !running().length);
});
