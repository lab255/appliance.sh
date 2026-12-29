// The window's own process, started by appliance-shell.mjs with the module to
// run. `--check` builds the first window without showing it.

import { Worker } from 'node:worker_threads';

const keeper = Number(process.env.APPLIANCE_SHELL_KEEPER);
// A window that an edit is checked with has the same variable, but another parent.
if (keeper && process.ppid === keeper) {
  new Worker(new URL('./keeper-gone.mjs', import.meta.url), { workerData: keeper }).unref();
}
const { run } = await import('../.aluminium/packages/aluminium-node/index.js');
process.exit(await run(process.argv[2], { headless: process.argv[3] === '--check' }));
