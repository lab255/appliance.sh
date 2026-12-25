import '../aluminium/web/dom.css';
// @ts-expect-error plain JavaScript, meant to move to Aluminium
import { run } from '../aluminium/web/host.js';
import { cssRoles, systemOf, WEB } from '../src/tokens.ts';

const system = systemOf(navigator.platform);
const roles = document.createElement('style');
roles.textContent = cssRoles('.alu-root', system, WEB[system]);
document.head.append(roles);

run(document.getElementById('app'), fetch('./aluminium_web.wasm'), () => import('./app.ts')).catch((error: unknown) => {
  console.error(error);
  document.getElementById('failed')!.hidden = false;
});
