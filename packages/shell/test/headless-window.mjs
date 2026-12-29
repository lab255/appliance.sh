// A window's process, as bin/window.mjs has it, but with nothing to see. Once
// `file` is there its own thread is busy for good, as it is in a real window.

import { existsSync } from 'node:fs';
import { open } from '../.aluminium/packages/aluminium-node/index.js';

const [app, file] = process.argv.slice(2);
const ui = await open(app);
while (!existsSync(file.replace('PID', String(process.pid)))) {
  await ui.settle();
  await new Promise((resolve) => setTimeout(resolve, 10));
}
console.log('busy');
Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);
