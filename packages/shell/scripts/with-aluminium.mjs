// Runs a command that needs a part of Aluminium, or says that it did not:
//
//   node scripts/with-aluminium.mjs source|native|web <command>
//
// With SHELL_REQUIRED set, as in CI, a missing part is an error instead.

import { spawnSync } from 'node:child_process';
import { PARTS, ready, skipped } from './aluminium.mjs';

const [part, ...command] = process.argv.slice(2);
if (ready(part)) {
  const { status } = spawnSync(command.join(' '), { shell: true, stdio: 'inherit' });
  process.exit(status ?? 1);
}
console.log(skipped(PARTS[part]));
process.exit(process.env.SHELL_REQUIRED ? 1 : 0);
