// The window of stores.test.mjs. It shows the page at SITE in each of STORES, one after the other, and then removes
// those in REMOVE, and ends after STAYS milliseconds. It writes what each page found, and how each removal went.

import { capabilities, Column, Dyn, removeWebStore, run, signal, ui } from 'aluminium';

const { SITE, STORES, REMOVE, STAYS } = process.env;
const [stores, remove] = [STORES, REMOVE].map((list) => (list ? list.split(' ') : []));
// Aluminium writes this at once. Anything else waits until the window is closed.
const say = (...what) => console.log(what.join(' '));
const name = (store) => (store === 'shared' ? undefined : store);

async function end() {
  await new Promise((done) => setTimeout(done, Number(STAYS)));
  for (const store of remove) {
    await removeWebStore(name(store)).then(
      () => say('removed', store),
      (error) => say('kept', store, error.message)
    );
  }
  process.kill(process.pid, 'SIGTERM');
}

run({ title: 'Stores', width: 400, height: 300 }, () => {
  say('stores', capabilities.webViewStores);
  const at = signal(0);
  const next = () => (at.peek() + 1 < stores.length ? at.set(at.peek() + 1) : void end());
  if (!stores.length) setTimeout(end, 500);
  return Column(
    Dyn(() => {
      const store = stores[at.get()];
      if (!store) return Column();
      return ui.WebView({
        url: SITE,
        ...(name(store) ? { store } : {}),
        onMessage: (found) => {
          say('found', store, found || 'nothing');
          next();
        },
        onLoadFailed: ({ reason, detail }) => {
          say('failed', store, reason, detail);
          next();
        },
      });
    }).grow()
  );
});
