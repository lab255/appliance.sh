// A thread of each window: without the program that opened it, a window could
// not be opened again or closed with the others, so it closes too. It does not
// depend on the window's own threads, which may hang.

import { workerData } from 'node:worker_threads';
import { whenGone } from './parent.mjs';

whenGone(workerData, () => {
  process.kill(process.pid, 'SIGTERM');
  setTimeout(() => process.kill(process.pid, 'SIGKILL'), 3000);
});
