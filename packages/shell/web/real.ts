import '../aluminium/web/dom.css';
import './desktop.css';
import core from '../.aluminium/public/aluminium_web.wasm?url';
// @ts-expect-error plain JavaScript, meant to move to Aluminium
import { run } from '../aluminium/web/host.js';
import { systemOf } from '../src/tokens.ts';
import './clean.ts';

// So that no page finds this tab by a name that was left in it.
window.name = '';
document.documentElement.dataset.system = systemOf(navigator.platform);

try {
  await run(document.getElementById('app'), fetch(core), () => import('./desktop.ts'));
} catch (error) {
  console.error(error);
  document.getElementById('failed')!.hidden = false;
}
