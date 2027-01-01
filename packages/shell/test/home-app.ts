// The shell on sample data, whose first page has as many apps as it is told.
import { BroadcastChannel } from 'node:worker_threads';
import { DemoHost } from '../src/demo-host.ts';
import { app } from '../src/ui.ts';
import { furnish, HOMES, type HomeCase } from './homes.ts';

const host = new DemoHost();
furnish(host, 'none');
// An app that is opened has a page.
host.store.open = async () => ({ url: 'http://127.0.0.1:1/', store: null });
const desk = app(host, { mac: true, drawToolbar: true });
const go = new BroadcastChannel('shell-go');
go.unref();
go.onmessage = async (event) => {
  const { data } = event as unknown as { data: string };
  if (data in HOMES) {
    furnish(host, data as HomeCase);
    desk.shelf.showAll();
    // As when it is opened: nothing is known yet.
    desk.shelf.listings.set(null);
    desk.shelf.owned.set(null);
    void desk.shelf.list();
    await desk.shelf.browse();
    go.postMessage('done');
  } else if (data.startsWith('again: ')) {
    // What is shown stays, as when it is read once more.
    furnish(host, data.slice('again: '.length) as HomeCase);
    await desk.shelf.browse();
    go.postMessage('done');
  } else if (data.startsWith('focus: ')) {
    // As a Tab to it says. Nothing in a test without a window moves the keyboard.
    desk.cards['at'].set(data.slice('focus: '.length));
    go.postMessage('done');
  } else if (data.startsWith('workspace=')) {
    desk.prefs.set({ ...desk.prefs.peek()!, workspace: data.endsWith('yes') });
    go.postMessage('done');
  } else if (data === 'all') {
    desk.shelf.showAll();
    go.postMessage('done');
  } else desk.go(data);
};
