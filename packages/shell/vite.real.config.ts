/** The page that Appliance hands out itself: src/serve/files.ts. scripts/web-files.mjs runs this. */

import { fileURLToPath } from 'node:url';
import { cssRoles, WEB, type System } from './src/tokens.ts';

const here = (path: string) => fileURLToPath(new URL(path, import.meta.url));

/** The page may make no style of its own when it runs, so it has the colours of each system. */
const roles = {
  name: 'roles',
  enforce: 'pre' as const,
  transform: (code: string, id: string) =>
    id.endsWith('/web/desktop.css')
      ? [...(['mac', 'windows', 'linux'] satisfies System[])]
          .map((system) => cssRoles(`[data-system='${system}']`, system, WEB[system]))
          .join('\n') + code
      : null,
};

export default {
  plugins: [roles],
  root: here('web'),
  // The sign-in returns to another path, where the same files are needed.
  base: '/',
  publicDir: false as const,
  resolve: { alias: { aluminium: here('.aluminium/packages/aluminium-ts/index.js') } },
  build: {
    outDir: here('dist/desktop'),
    emptyOutDir: true,
    target: 'es2023',
    // Only files that are on the list are handed out, and a style or a picture may not be in the page itself.
    assetsInlineLimit: 0,
    modulePreload: { polyfill: false },
    rollupOptions: { input: here('web/desktop.html') },
  },
};
