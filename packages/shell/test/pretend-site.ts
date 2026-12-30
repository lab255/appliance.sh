/** Loaded before bin/serve.mjs: this answers for the account site, which a test is not to ask. */

import { ABOUT, ISSUER } from '../src/serve/signin.ts';

globalThis.fetch = async (address) => {
  if (String(address) !== ABOUT) throw new Error(`${String(address)} was asked`);
  return Response.json({ issuer: ISSUER, authorization_endpoint: `${ISSUER}/oauth2/authorize` });
};
