/** The key of a browser: that it has it, and what it is called. */

import { createHash, createPublicKey, verify, type KeyObject } from 'node:crypto';
import type { Hello } from './api.ts';

const sha256 = (text: string) => createHash('sha256').update(text);
const bytesOf = (text: string) => Buffer.from(text, 'base64url');

/** What it signs: which computer it talks to, on which connection, and what it brings. */
export function toSign(origin: string, nonce: string, { build, with: its }: Pick<Hello, 'build' | 'with'>): string {
  const [kind, text] = !its
    ? ['none', '']
    : 'code' in its
      ? ['code', `${its.code}\n${its.state}`]
      : ['session', its.session];
  const brings = sha256(text).digest('base64url');
  return ['appliance-desktop-web hello v1', origin, nonce, build, kind, brings].join('\n');
}

/** The key's own name, by RFC 7638, or null if this page has not shown that it has the key. */
export function provenKey(hello: Hello, origin: string, nonce: string): string | null {
  const { crv, kty, x, y } = hello.key;
  // There are other ways to write the same bytes, and each would have another name.
  if ([x, y, hello.proof].some((text) => bytesOf(text).toString('base64url') !== text)) return null;
  let key: KeyObject;
  try {
    key = createPublicKey({ key: { crv, kty, x, y }, format: 'jwk' });
  } catch {
    // It is no point on the curve.
    return null;
  }
  const signed = Buffer.from(toSign(origin, nonce, hello));
  if (!verify('sha256', signed, { key, dsaEncoding: 'ieee-p1363' }, bytesOf(hello.proof))) return null;
  return sha256(JSON.stringify({ crv, kty, x, y })).digest('base64url');
}

const CROCKFORD = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';

/** The start of a key's name, short enough for a person to compare. */
export function fingerprintOf(key: string): string {
  let bits = BigInt(`0x${bytesOf(key).subarray(0, 5).toString('hex')}`);
  let text = '';
  for (let n = 0; n < 8; n++, bits >>= 5n) text = CROCKFORD[Number(bits & 31n)] + text;
  return `${text.slice(0, 4)}-${text.slice(4)}`;
}

export type Browser = 'Chrome' | 'Safari' | 'Firefox' | 'Edge' | 'A browser';

/** What a browser is called. It is shown to a person who decides, so it is never what the browser wrote. */
export function browserOf(agent: string | undefined): Browser {
  if (!agent || /\bOPR\//.test(agent)) return 'A browser';
  if (/\bEdg\//.test(agent)) return 'Edge';
  if (/\bFirefox\//.test(agent)) return 'Firefox';
  if (/\bChrome\//.test(agent)) return 'Chrome';
  return /\bVersion\/.*\bSafari\//.test(agent) ? 'Safari' : 'A browser';
}
