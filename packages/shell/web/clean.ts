/** Done before anything else is, so nothing here needs the page to be there. */

import { dropKey } from './key.ts';

/**
 * Appliance has no worker. One that is here is of another program that was at this address once, and may have
 * used all that the browser keeps for it. Returns whether the page has to begin again.
 */
async function clean(): Promise<boolean> {
  const workers = await navigator.serviceWorker?.getRegistrations().catch(() => []);
  if (!workers?.length) return false;
  const gone = Promise.allSettled(workers.map((worker) => worker.unregister()));
  await Promise.race([gone, new Promise((done) => setTimeout(done, 1000))]);
  await dropKey();
  // Once: the page starts also if one of them stays or comes back.
  const [now] = performance.getEntriesByType('navigation') as PerformanceNavigationTiming[];
  if (now?.type === 'reload') return false;
  location.reload();
  return true;
}

/** Whether the page is about to begin again. Until this is known the key is not to be read. */
export const goes: Promise<boolean> = clean();
