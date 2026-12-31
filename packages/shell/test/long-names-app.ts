// The shell on sample data, with a name of 60 letters in each question about trust that a page asks.
import { BroadcastChannel } from 'node:worker_threads';
import { DemoHost } from '../src/demo-host.ts';
import { SELF } from '../src/host.ts';
import { newBoard } from '../src/model.ts';
import { app } from '../src/ui.ts';

const host = new DemoHost();
await host.change(SELF, () => newBoard('Appliance Desktop'));
const { store } = host;
const { listings } = await store.browse();
let name = '';
Object.assign(store, {
  browse: async () => ({ listings: [{ ...listings[0], id: 'long', name }], stale: false, checked: new Date() }),
  installed: async () => [{ ...listings[0], id: 'long', name, running: false, opens: true, version: '1.0.0' }],
  install: async () => ({
    about: 'needs',
    name,
    needs: [{ id: 'net', text: 'Connect to example.com', required: true, without: 'closed' }],
  }),
  open: async () => ({ name, publisher: 'Someone', subject: {} }),
});
const desk = app(host, { mac: true, drawToolbar: true });
const go = new BroadcastChannel('shell-go');
go.unref();
go.onmessage = async (event) => {
  const { data } = event as unknown as { data: string };
  const [what, whose] = data.split('=');
  name = whose;
  await desk.shelf.refresh();
  desk.go('browse');
  if (what === 'send') {
    desk.go(`appliance:${SELF}`);
    desk.current()!.sending.set({ use: name as never, pick: '', text: 'Make it wider', notes: [] });
  } else desk.go(what);
  if (what === 'app:long') void desk.shelf.get(desk.shelf.listings.peek()![0]);
  go.postMessage('done');
};
