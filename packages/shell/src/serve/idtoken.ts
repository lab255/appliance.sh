/** What the account site says of somebody who signed in, and whether it is the site that says it. */

import { createPublicKey, verify } from 'node:crypto';

/** What has to be true of it. */
export interface Expected {
  /** Exactly this site, and for exactly this client. */
  issuer: string;
  client: string;
  /** Of the sign-in that it is the answer to. */
  nonce: string;
  /** How long ago the person may have shown who they are, in seconds. */
  maxAge: number;
}

type Named = Record<string, unknown>;

const namedIn = (part: string) => JSON.parse(Buffer.from(part, 'base64url').toString()) as Named;

/**
 * The one kind of signature that is taken. What the token says of itself picks
 * nothing but the key. Throws if there is no such key, or it is none.
 */
function isSigned(token: string[], keys: unknown): boolean {
  const { alg, typ = 'JWT', kid, crit } = namedIn(token[0]);
  // An access token has another one. Capitals don't count in it.
  if (typeof typ !== 'string' || typ.toUpperCase() !== 'JWT') return false;
  // `crit` names what one has to know, and none of it is known here.
  if (alg !== 'EdDSA' || typeof kid !== 'string' || crit !== undefined) return false;
  const key = (keys as Record<string, string>[]).find((one) => one.kid === kid)!;
  // Whatever kind the key says it is, it is used as this one.
  const its = createPublicKey({ key: { kty: 'OKP', crv: 'Ed25519', x: key.x }, format: 'jwk' });
  return verify(null, Buffer.from(`${token[0]}.${token[1]}`), its, Buffer.from(token[2], 'base64url'));
}

/** Who signed in, by the name that the site has for them, or null if anything is not as expected. */
export function subjectOf(token: string, keys: unknown, expected: Expected): string | null {
  const parts = token.split('.');
  try {
    if (parts.length !== 3 || !isSigned(parts, keys)) return null;
    const { iss, aud, azp = expected.client, exp, nonce, auth_time, sub } = namedIn(parts[1]);
    const [client, ...others] = [aud].flat();
    const now = Date.now() / 1000;
    const good =
      iss === expected.issuer &&
      client === expected.client &&
      !others.length &&
      azp === expected.client &&
      nonce === expected.nonce &&
      typeof exp === 'number' &&
      now < exp &&
      typeof auth_time === 'number' &&
      now - auth_time <= expected.maxAge;
    return good && typeof sub === 'string' ? sub : null;
  } catch {
    return null;
  }
}
