import { CatalogueTransportError, CatalogueTrustError } from '@appliance.sh/sdk';

/**
 * What is wrong with the catalogue, for programs. `unverified`: one came, and it was not used.
 * `unreachable`: none came. `unknown`: everything else, which is never one of those two by guess.
 */
export interface CatalogueProblem {
  code: 'unverified' | 'unreachable' | 'unknown';
  /** One of a fixed list of words. */
  reason: CatalogueTrustError['code'] | CatalogueTransportError['code'] | 'other';
}

/** Every reason has its place here, so a new one does not compile until it has one too. */
const TRUST: Record<CatalogueTrustError['code'], CatalogueProblem['code']> = {
  oversize: 'unverified',
  'invalid-json': 'unverified',
  'invalid-schema': 'unverified',
  'wrong-role': 'unverified',
  'unknown-key': 'unverified',
  'blacklisted-key': 'unverified',
  'key-id-mismatch': 'unverified',
  'bad-signature': 'unverified',
  'generation-below-floor': 'unverified',
  'wrong-catalogue': 'unverified',
  'succession-not-newer': 'unverified',
  // These can be about the time on this computer, or how old Appliance is.
  'invalid-validity': 'unknown',
  expired: 'unknown',
  'clock-rollback': 'unknown',
  'needs-newer-appliance': 'unknown',
};
const TRANSPORT: Record<CatalogueTransportError['code'], CatalogueProblem['code']> = {
  'no-answer': 'unreachable',
  'server-error': 'unreachable',
  'request-refused': 'unknown',
  'invalid-answer': 'unknown',
};

/** From the type of the error and its code, never from what it says. */
export function catalogueProblem(error: unknown): CatalogueProblem {
  if (error instanceof CatalogueTrustError) return { code: TRUST[error.code], reason: error.code };
  if (error instanceof CatalogueTransportError) return { code: TRANSPORT[error.code], reason: error.code };
  return { code: 'unknown', reason: 'other' };
}
