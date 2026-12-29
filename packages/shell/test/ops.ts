// `aluminium`, for a test that wants to know what the window asks the system for, in order.

import { sendOp as send } from 'aluminium';
import { BroadcastChannel } from 'node:worker_threads';

export * from 'aluminium';

const all = new BroadcastChannel('shell-ops');
all.unref();
export const sendOp: typeof send = (op) => {
  all.postMessage(op);
  send(op);
};
