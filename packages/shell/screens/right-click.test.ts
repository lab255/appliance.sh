// Whose a right click is, Appliance's or that of the page under it: only a real
// window shows it. It takes the mouse, so it is for CI's own screens:
//
//   xvfb-run node --test screens/right-click.test.ts

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const here = (path: string) => fileURLToPath(new URL(path, import.meta.url));

test("a right click in an app's page is the page's own", () => {
  const home = mkdtempSync(join(tmpdir(), 'appliance-click-'));
  const env = { ...process.env, HOME: home, USERPROFILE: home, SAID: join(home, 'said') };
  const { stderr } = spawnSync(process.execPath, [here('../bin/window.mjs'), here('./right-click.ts')], {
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
  rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  // The first is one that the page made up.
  assert.deepEqual(said, ['the page', 'words', 'the page']);
});
