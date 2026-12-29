// What only a real window shows: Aluminium's headless one has no GTK in it. For
// CI's own Linux, as it takes the keyboard:
//
//   xvfb-run node --test screens/keys.test.ts

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const here = (path: string) => fileURLToPath(new URL(path, import.meta.url));

test('Ctrl+Enter adds the comment that was typed', () => {
  const home = mkdtempSync(join(tmpdir(), 'appliance-keys-'));
  const env = { ...process.env, HOME: home, SAID: join(home, 'said') };
  const { stderr } = spawnSync(process.execPath, [here('../bin/window.mjs'), here('./keys.ts')], {
    env,
    encoding: 'utf8',
    timeout: 60_000,
  });
  let said = `it ended early: ${stderr}`;
  try {
    said = JSON.parse(readFileSync(env.SAID, 'utf8'));
  } catch {
    // It did not get that far.
  }
  rmSync(home, { recursive: true, force: true });
  assert.deepEqual(said, { typed: 'Longer', draft: '', open: false, comments: ['Longer'] });
});
