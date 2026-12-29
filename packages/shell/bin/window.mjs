// The window's own process, started by appliance-shell.mjs with the module to
// run. `--check` builds the first window without showing it.

import { Worker } from 'node:worker_threads';

const isCheck = process.argv[3] === '--check';
const keeper = Number(process.env.APPLIANCE_SHELL_KEEPER);
if (keeper && !isCheck) {
  // It ended before this one began.
  if (process.ppid !== keeper) process.exit(1);
  new Worker(new URL('./keeper-gone.mjs', import.meta.url), { workerData: keeper }).unref();
}
const { run } = await import('../.aluminium/packages/aluminium-node/index.js');
process.exit(await run(process.argv[2], { headless: isCheck }));
