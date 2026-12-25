// Takes a picture of each main screen, over sample data, at the widths where
// the layout differs. It opens real windows, so it is for CI's own screens:
//
//   node screens/run.mjs <folder>

import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const out = resolve(process.argv[2] ?? 'screens-out');
const here = (path) => fileURLToPath(new URL(path, import.meta.url));
let failed = false;
for (const width of [380, 700, 1120]) {
  const folder = join(out, String(width));
  mkdirSync(folder, { recursive: true });
  const home = mkdtempSync(join(tmpdir(), 'appliance-screens-'));
  const env = { ...process.env, HOME: home, USERPROFILE: home, SCREENS: folder, WIDTH: String(width) };
  spawnSync(process.execPath, [here('../bin/window.mjs'), here('./screens.ts')], {
    env,
    stdio: 'inherit',
    timeout: 120_000,
  });
  // The window cannot say it with an exit code: it is ended from its own worker.
  let said = 'it ended early';
  try {
    said = readFileSync(join(home, 'said'), 'utf8');
  } catch {
    // It did not get that far.
  }
  rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  console.log(`${width} wide: ${said}`);
  failed ||= said !== 'done';
}
process.exit(failed ? 1 : 0);
