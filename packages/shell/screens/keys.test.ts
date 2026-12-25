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
import { failsOn } from '../test/known.ts';

const here = (path: string) => fileURLToPath(new URL(path, import.meta.url));

test(
  'Ctrl+Enter adds the comment that was typed',
  failsOn(
    {
      linux: {
        why: "Aluminium's GTK looks for a shortcut only on its own buttons, and Add Comment is a surface: crates/aluminium-gtk/src/linux/keys.rs",
        // The letters arrive, so the window has the keyboard. Only the shortcut does nothing, and nothing is lost.
        error: { actual: { typed: 'Longer', draft: 'Longer', open: true, comments: [] } },
      },
    },
    async () => {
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
    }
  )
);
