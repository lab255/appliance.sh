// The shell on sample data, whose store and projects do as they are told: take
// their time, fail, or have only an old list.
import { BroadcastChannel } from 'node:worker_threads';
import { DemoHost } from '../src/demo-host.ts';
import { Unavailable, Unreachable, Unverified, type Sink } from '../src/host.ts';
import type { Browsed } from '../src/shelf.ts';
import { app } from '../src/ui.ts';

// What is slow after ten seconds is slow after a half here.
const { setTimeout: wait } = globalThis;
Object.assign(globalThis, { setTimeout: (run: () => void, ms?: number) => wait(run, ms === 10_000 ? 500 : ms) });

const host = new DemoHost();
const { browse, installed, open, permissions } = host.store;
const never = () => new Promise<never>(() => undefined);
let store = 'works';
/** Something was taken back from every app. */
let less = false;
const answer = async <T>(works: () => Promise<T>): Promise<T> => {
  if (store === 'waits') return never();
  if (store === 'fails') throw new Error('it did not say why');
  if (store === 'unreached') throw new Unreachable('catalogue request failed (503)');
  if (store === 'forged') throw new Unverified('catalogue signature could not be verified');
  if (store === 'lacks') throw new Unavailable('The appliance command was not found on this computer.');
  return works();
};
Object.assign(host.store, {
  browse: () =>
    answer(async (): Promise<Browsed> => {
      const { listings } = await browse.call(host.store);
      return store === 'old'
        ? { listings, stale: true, checked: new Date(2026, 11, 1, 12) }
        : store === 'refused'
          ? { listings, stale: false, refused: true, saved: true }
          : store === 'saved'
            ? { listings, stale: false, saved: true }
            : store === 'replaced'
              ? { listings: listings.map((each) => ({ ...each, digest: `${each.digest}-other` })), stale: false }
              : { listings: store === 'none' ? [] : listings, stale: false };
    }),
  open: (id: string) =>
    answer(async () => (less ? { lacks: 'Connect to weather.example.com' } : open.call(host.store, id))),
  permissions: async (id: string) => ({ ...(await permissions.call(host.store, id)), less }),
  installed: () =>
    answer(async () => {
      if (store === 'empty') return [];
      const owned = await installed.call(host.store);
      return store === 'crashed' ? owned.map((each) => ({ ...each, trouble: { exit: 137 } })) : owned;
    }),
});
Object.assign(host, {
  start: async (_name: string, sink: Sink) => {
    sink.write('Fetching tools…\n');
    sink.status({ is: 'failed', why: 'registry.example.org did not answer' });
    return true;
  },
});

const desk = app(host, { mac: true, drawToolbar: true });
const go = new BroadcastChannel('shell-go');
go.unref();
go.onmessage = (event) => {
  const { data } = event as unknown as { data: string };
  const [what, how] = data.split('=');
  if (what === 'store') {
    store = how;
    // As when it is opened: nothing is known yet.
    desk.shelf.listings.set(null);
    desk.shelf.owned.set(null);
    void desk.shelf.refresh();
  } else if (what === 'now') store = how;
  else if (what === 'look') void desk.shelf.browse();
  else if (what === 'less') less = how === 'yes';
  else if (what === 'packaged') Object.assign(host, { packaged: how === 'yes' });
  else desk.go(data);
};
