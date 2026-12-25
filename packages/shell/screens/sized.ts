// `aluminium`, but its windows open at the size for the picture: see screens.ts.

import { run as open } from 'aluminium';

export * from 'aluminium';
export const run: typeof open = (options, root) =>
  open({ ...options, width: Number(process.env.WIDTH), height: 760 }, root);
