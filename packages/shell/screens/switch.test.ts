// Comment in a real toolbar of a Mac and of Linux: the word and its switch are
// one control. It takes the mouse, so it is for CI's own screens:
//
//   xvfb-run node --test screens/switch.test.ts

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const here = (path: string) => fileURLToPath(new URL(path, import.meta.url));

test('a press on the word turns Comment on and off, and the switch says which', () => {
  const home = mkdtempSync(join(tmpdir(), 'appliance-switch-'));
  const env = { ...process.env, HOME: home, SAID: join(home, 'said') };
  const { stderr } = spawnSync(process.execPath, [here('../bin/window.mjs'), here('./switch.ts')], {
    env,
    encoding: 'utf8',
    timeout: 120_000,
  });
  let said = `it ended early: ${stderr}`;
  try {
    said = JSON.parse(readFileSync(env.SAID, 'utf8'));
  } catch {
    // It did not get that far.
  }
  rmSync(home, { recursive: true, force: true });
  // Only a Mac tells here what a screen reader is told.
  const heard = (value: number) => (process.platform === 'darwin' ? [`AXCheckBox AXSwitch ${value}`] : []);
  assert.deepEqual(said, [
    ['at first', false, heard(0)],
    ['pressed', true, heard(1)],
    ['pressed again', false, heard(0)],
    ['on in another way', true, heard(1)],
    ['off in another way', false, heard(0)],
  ]);
});
