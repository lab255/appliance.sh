// The shell on sample data, whose store and projects do as they are told: take
// their time, fail, or have only an old list.
import { BroadcastChannel } from 'node:worker_threads';
import { DemoHost } from '../src/demo-host.ts';
import { Changed, Unavailable, Unreachable, Unverified, type Sink } from '../src/host.ts';
import type { Browsed, Consent, Listing } from '../src/shelf.ts';
import { app } from '../src/ui.ts';

// What is slow after ten seconds is slow after a half here.
const { setTimeout: wait } = globalThis;
Object.assign(globalThis, { setTimeout: (run: () => void, ms?: number) => wait(run, ms === 10_000 ? 500 : ms) });

const host = new DemoHost();
const { browse, install, installed, open, permissions } = host.store;
const never = () => new Promise<never>(() => undefined);
let store = 'works';
/** It is opened for the first time, so nothing is installed. */
let first = false;
/** Something was taken back from every app. */
let less = false;
/** The digest of what is at the path of a file. */
let file = 'one';
/** The answer about `/slow.zip` may come, or that there is no room for an app. */
let answered = () => {};
const next = (item: Listing): Listing => ({ ...item, version: '1.3.0', digest: `${item.digest}-next` });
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
            : store === 'next'
              ? { listings: listings.map(next), stale: false }
              : store === 'replaced'
                ? { listings: listings.map((each) => ({ ...each, digest: `${each.digest}-other` })), stale: false }
                : { listings: store === 'none' ? [] : listings, stale: false };
    }),
  // By the time of `next`, there is another release of everything, at the same address.
  install: async (source: string, consent: Consent) => {
    if (source === '/slow.zip') await new Promise<void>((answer) => (answered = answer));
    if (['/own.zip', '/slow.zip'].includes(source)) {
      if (consent.digest && consent.digest !== file) throw new Changed('it changed');
      // It asks for what Recipe Box does.
      const box = (await browse.call(host.store)).listings.find(({ id }) => id === 'recipe-box')!;
      const question = await install.call(host.store, box.source, { ...consent, digest: box.digest });
      return question && { ...question, name: 'own', digest: file };
    }
    if (store === 'full') {
      await new Promise<void>((answer) => (answered = answer));
      throw Object.assign(new Error('ENOSPC: no space left on device'), { code: 'ENOSPC' });
    }
    if (store === 'old command') throw new Unavailable('it is too old');
    if (store !== 'next') return install.call(host.store, source, consent);
    const item = (await browse.call(host.store)).listings.find((l) => l.source === source)!;
    if (consent.digest !== next(item).digest) throw new Changed('it changed');
    return install.call(host.store, source, { ...consent, digest: item.digest });
  },
  open: (id: string) =>
    answer(async () => (less ? { lacks: 'Connect to weather.example.com' } : open.call(host.store, id))),
  permissions: async (id: string) => ({ ...(await permissions.call(host.store, id)), less }),
  installed: () =>
    answer(async () => {
      if (store === 'empty' || first) return [];
      const owned = await installed.call(host.store);
      // One of each, by what can be done with it.
      if (store === 'several')
        return [
          { ...owned[0], id: 'a', name: 'Has all', running: true },
          { ...owned[0], id: 'b', name: 'Has stopped' },
          { ...owned[0], id: 'c', name: 'Has no page', running: true, opens: false },
          { ...owned[0], id: 'd', name: 'Has failed', trouble: { exit: 137 } },
        ];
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
  } else if (what === 'now') {
    store = how;
    go.postMessage('done');
  } else if (what === 'look') void desk.shelf.browse().then(() => go.postMessage('done'));
  else if (what === 'welcome') {
    first = how === 'yes';
    desk.prefs.set({ ...desk.prefs.peek()!, workspace: !first });
    desk.welcome.set(first);
  } else if (what === 'missing' || what === 'stopped') {
    const { machine } = desk.all.peek().find(({ name }) => name === how)!;
    machine.error.set(null);
    machine.power.set(what);
  } else if (what === 'slow') answered();
  else if (what === 'file') {
    file = how;
    go.postMessage('done');
  } else if (what === 'less') less = how === 'yes';
  else if (what === 'packaged') Object.assign(host, { packaged: how === 'yes' });
  else desk.go(data);
};
