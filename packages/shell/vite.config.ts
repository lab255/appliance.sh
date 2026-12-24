import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { sampleScript } from './src/page-comments.ts';

const here = (path: string) => fileURLToPath(new URL(path, import.meta.url));

/** Comments in the sample page, as the proxy puts them in a real one: src/desktop-pages.ts. */
const comments = {
  name: 'sample-comments',
  transformIndexHtml: {
    order: 'post' as const,
    handler: (_html: string, { path }: { path: string }) =>
      path.endsWith('shop.html') ? [{ tag: 'script', children: sampleScript(), injectTo: 'body' as const }] : [],
  },
};

/** Each page is an app of its own, to put on a home screen by itself or not at all. */
const APPS: Record<string, { name: string; about: string }> = {
  index: { name: 'Appliance', about: 'Use appliances, and build them.' },
  catalogue: { name: 'Catalogue', about: 'Get appliances and use them.' },
  workspace: { name: 'Workspace', about: 'Build appliances of your own.' },
};

const installable = {
  name: 'installable',
  transformIndexHtml: {
    // After Vite's own pass: these names must stay as they are, not be hashed.
    order: 'post' as const,
    handler: (_html: string, { path }: { path: string }) => {
      const page = /([a-z]+)\.html$/.exec(path)?.[1] ?? 'index';
      if (!APPS[page]) return [];
      return [
        // With credentials: a web shell can be behind a sign-in.
        { rel: 'manifest', href: `./${page}.webmanifest`, crossorigin: 'use-credentials' },
        { rel: 'icon', type: 'image/png', href: `./${page}.png` },
        { rel: 'apple-touch-icon', href: `./${page}.png` },
      ].map((attrs) => ({ tag: 'link', attrs, injectTo: 'head' as const }));
    },
  },
  generateBundle(this: { emitFile(file: { type: 'asset'; fileName: string; source: string | Uint8Array }): string }) {
    for (const [page, { name, about }] of Object.entries(APPS)) {
      const start = `./${page}.html`;
      const manifest = {
        id: start,
        name,
        short_name: name,
        description: about,
        start_url: start,
        scope: start,
        display: 'standalone',
        icons: [{ src: `./${page}.png`, sizes: '512x512', type: 'image/png', purpose: 'any maskable' }],
      };
      this.emitFile({ type: 'asset', fileName: `${page}.webmanifest`, source: JSON.stringify(manifest, null, 2) });
      this.emitFile({ type: 'asset', fileName: `${page}.png`, source: readFileSync(here(`web/${page}.png`)) });
    }
  },
};

export default {
  plugins: [comments, installable],
  root: here('web'),
  base: './',
  // `aluminium_web.wasm`, put there by scripts/setup.mjs.
  publicDir: here('.aluminium/public'),
  resolve: { alias: { aluminium: here('.aluminium/packages/aluminium-ts/index.js') } },
  build: {
    outDir: here('dist'),
    emptyOutDir: true,
    target: 'es2023',
    rollupOptions: {
      input: ['index', 'catalogue', 'workspace', 'shop', 'sample'].map((page) => here(`web/${page}.html`)),
    },
  },
  server: { fs: { allow: [here('.')] } },
};
