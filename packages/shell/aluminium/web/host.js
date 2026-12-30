// The browser's host for the `aluminium` package, as packages/aluminium-node
// is Node's. The app and the core share the page's one thread.

import { mount } from './dom.js';

const HOST = Symbol.for('aluminium.host');

/**
 * Run an app in `root`. `core` is a fetch of the compiled core, and `load`
 * imports the app's entry module, which imports `aluminium`: it must not be
 * loaded before the host is installed.
 */
export async function run(root, core, load) {
  let runtime;
  const page = await mount(root, core, (batch) => runtime?.dispatch(batch));
  globalThis[HOST] = {
    send: (batch) => page.ops(batch),
    report: (context, error) => console.error(`aluminium: ${context}:`, error),
    attach: (r) => {
      runtime = r;
    },
    teardown: () => undefined,
  };
  await load();
  if (!runtime?.loaded()) throw new Error('the app never called run()');
  runtime.capabilities(page.capabilities);
  runtime.start();
  page.start();
}
