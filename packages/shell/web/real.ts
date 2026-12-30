import '../aluminium/web/dom.css';
import './desktop.css';
import core from '../.aluminium/public/aluminium_web.wasm?url';
// @ts-expect-error plain JavaScript, meant to move to Aluminium
import { run } from '../aluminium/web/host.js';
import { systemOf } from '../src/tokens.ts';
import { dropKey } from './key.ts';

// So that no page finds this tab by a name that was left in it.
window.name = '';
document.documentElement.dataset.system = systemOf(navigator.platform);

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
  return now?.type !== 'reload';
}

try {
  if (await clean()) location.reload();
  else await run(document.getElementById('app'), fetch(core), () => import('./desktop.ts'));
} catch (error) {
  console.error(error);
  document.getElementById('failed')!.hidden = false;
}
