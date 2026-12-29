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
  'invalid-validity': 'unverified',
  // These can be about the time on this computer, or how old Appliance is.
  'not-yet-valid': 'unknown',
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

/** A code from another version of the SDK may have no place here. Then it is not known what it means. */
const placed = <C extends CatalogueProblem['reason']>(
  places: Partial<Record<C, CatalogueProblem['code']>>,
  reason: C
): CatalogueProblem => {
  const code = Object.prototype.hasOwnProperty.call(places, reason) ? places[reason] : undefined;
  return code ? { code, reason } : { code: 'unknown', reason: 'other' };
};

/** From the type of the error and its code, never from what it says. */
export function catalogueProblem(error: unknown): CatalogueProblem {
  if (error instanceof CatalogueTrustError) return placed(TRUST, error.code);
  if (error instanceof CatalogueTransportError) return placed(TRANSPORT, error.code);
  return { code: 'unknown', reason: 'other' };
}
