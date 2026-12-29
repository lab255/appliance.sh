// `aluminium`, for a test that can't use a native toolbar: it tells what is put
// in it, and takes what is typed there.

import { onAppEvent as hear, sendOp as send } from 'aluminium';
import { BroadcastChannel } from 'node:worker_threads';

export * from 'aluminium';

const did = new BroadcastChannel('shell-toolbar');
did.unref();
export const sendOp: typeof send = (op) => {
  if ('SetToolbar' in op) did.postMessage(op.SetToolbar);
  send(op);
};

const typed = new BroadcastChannel('shell-typed');
typed.unref();
export const onAppEvent: typeof hear = (told) => {
  typed.onmessage = (event) => {
    const { data } = event as unknown as { data: string };
    told({ ToolbarSearch: { window: 1, item: 'search', text: data } });
  };
  return hear(told);
};
