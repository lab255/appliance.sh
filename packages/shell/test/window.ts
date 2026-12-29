// `aluminium`, for what a test can't press: a native toolbar, and the button of
// a question that is not its default. It tells what is put in the toolbar.

import { onAppEvent as hear, sendOp as send } from 'aluminium';
import { BroadcastChannel } from 'node:worker_threads';

export * from 'aluminium';

/** The last question. */
let asked = 0;
const did = new BroadcastChannel('shell-toolbar');
did.unref();
export const sendOp: typeof send = (op) => {
  if ('SetToolbar' in op) did.postMessage(op.SetToolbar);
  if ('ShowAlert' in op) asked = (op.ShowAlert as { id: number }).id;
  send(op);
};

/** What a person does there, as the window would say it. */
const events = new BroadcastChannel('shell-events');
events.unref();
export const onAppEvent: typeof hear = (told) => {
  events.onmessage = (event) => {
    const { data } = event as unknown as { data: Record<string, object> };
    told('Alert' in data ? { Alert: { id: asked, ...data.Alert } } : data);
  };
  return hear(told);
};
