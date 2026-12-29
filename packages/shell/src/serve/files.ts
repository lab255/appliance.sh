/** The files of the page: a list, read once, so that no request ever names a file on this computer. */

import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fits } from './api.ts';

const PAGE = 'desktop.html';
const HTML = 'text/html; charset=utf-8';

const list = {
  is: 'fields',
  all: {
    build: { is: 'text', like: '[A-Za-z0-9._-]{1,64}' },
    files: {
      is: 'list',
      of: {
        is: 'fields',
        all: {
          path: { is: 'text', like: 'desktop\\.html|assets/[A-Za-z0-9_-][A-Za-z0-9._-]*' },
          type: {
            is: 'one',
            of: [
              HTML,
              'text/javascript; charset=utf-8',
              'text/css; charset=utf-8',
              'application/wasm',
              'font/woff2',
              'image/png',
              'image/svg+xml',
            ],
          },
          sha256: { is: 'text', like: '[0-9a-f]{64}' },
        },
        some: {},
      },
    },
  },
  some: {},
} as const;

export interface Files {
  /** Which build of the page this is. */
  readonly build: string;
  /** By the path in the address. */
  readonly at: ReadonlyMap<string, { readonly type: string; readonly body: Buffer }>;
}

/** Read what `files.json` in this folder lists, or throw if anything is not as it says. */
export function readFiles(folder: string): Files {
  const said: unknown = JSON.parse(readFileSync(join(folder, 'files.json'), 'utf8'));
  if (!fits(list, said)) throw new Error('files.json is not a list of files');
  const { build, files } = said;
  const at = new Map<string, { type: string; body: Buffer }>();
  for (const { path, type, sha256 } of files) {
    const body = readFileSync(join(folder, path));
    if (createHash('sha256').update(body).digest('hex') !== sha256) throw new Error(`${path} is not the file it was`);
    // Only the page is one: what else there is can't be opened as a page of this address.
    if ((type === HTML) !== (path === PAGE)) throw new Error(`${path} is not to be ${type}`);
    if (at.has(`/${path}`)) throw new Error(`${path} is listed twice`);
    at.set(`/${path}`, { type, body });
  }
  const page = at.get(`/${PAGE}`);
  if (!page) throw new Error(`${PAGE} is not listed`);
  at.delete(`/${PAGE}`);
  // The sign-in returns to the second.
  at.set('/', page).set('/signin/return', page);
  return { build, at };
}
