/**
 * The page has no worker. If a browser asks for the script of one, another program
 * that was at this address left it there, and it sits between the browser and the
 * page. This takes its place and then removes itself.
 *
 * Why not an answer that there is none: a browser would keep the one it has. Nor may
 * the answer have the browser clear what it keeps: Firefox waits for the worker then,
 * which waits for the answer, and both stay.
 */

import { KEPT_IN } from './api.ts';

/** It answers for no page, hears nobody and says nothing. It is always the same. */
export const LAST_WORKER = `addEventListener('install', () => skipWaiting());
addEventListener('activate', (event) => {
  const each = async (list, does) => Promise.all((await list()).map(does));
  const drop = (name) => new Promise((done) => {
    const asked = indexedDB.deleteDatabase(name);
    asked.onsuccess = asked.onerror = done;
  });
  // Before it goes, as a browser can end it right then. Not every browser says which databases there are.
  const cleared = Promise.allSettled([
    drop('${KEPT_IN}'),
    each(() => caches.keys(), (name) => caches.delete(name)),
    each(() => indexedDB.databases(), ({ name }) => drop(name)),
  ]);
  // A page can hold on to a database for as long as it likes, and may not hold this up.
  const soon = new Promise((done) => setTimeout(done, 1000));
  const gone = registration.unregister();
  event.waitUntil(gone.then(() => Promise.race([cleared, soon])));
});
`;
