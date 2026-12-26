import { z } from 'zod';
import { cataloguePublisherSchema } from './catalogue';
import { catalogueIdSchema } from './catalogue-id';
import { verifyCatalogueSuccessionPair } from './catalogue-succession';
import type { CataloguePins } from './catalogue-succession';
import { CatalogueTrustError, checkTrustGeneration } from './catalogue-trust';
import type { CatalogueTrustPolicy, VerifiedCatalogue } from './catalogue-trust';

/*
 * What a client remembers about one catalogue: which keys it trusts, the
 * highest generations it has seen and its last good copies. Each catalogue has
 * its own, and nothing in one says anything about another.
 *
 * These functions only compute. Reading and writing is for the caller.
 */

export type CatalogueRole = 'index' | 'blacklist';

/** A document and its signature, exactly as they were received. */
export interface CataloguePair {
  json: string;
  signatureJson: string;
}

export interface SavedCatalogueDocument extends CataloguePair {
  /** The key that signed it. */
  keyId: string;
  verifiedAt: string;
}

export interface CatalogueTrust {
  readonly catalogue: string;
  /** The catalogue keys trusted now: the pinned ones, or the ones a succession statement named. */
  readonly keys: Readonly<Record<string, string>>;
  readonly succession: (CataloguePair & { number: number }) | null;
  readonly highestGeneration: Readonly<Record<CatalogueRole, number>>;
  readonly saved: Readonly<Partial<Record<CatalogueRole, SavedCatalogueDocument>>>;
  /** The latest index said that this version must not use it. */
  readonly needsNewer: boolean;
  readonly maxSeenWallClock: string | null;
}

const STATE_SCHEMA = 'appliance.catalogue-trust/v1';
const keyId = cataloguePublisherSchema.shape.keyId.unwrap();
const time = z.iso.datetime({ offset: true });
const pairShape = { json: z.string(), signatureJson: z.string() };
const savedSchema = z.object({ ...pairShape, keyId, verifiedAt: time });
const generation = z.int().nonnegative();

const stateSchema = z.object({
  schema: z.literal(STATE_SCHEMA),
  catalogue: catalogueIdSchema,
  /** What the version that wrote this had pinned. */
  pinnedKeys: z.array(keyId),
  succession: z.object(pairShape).nullable(),
  highestGeneration: z.object({ index: generation, blacklist: generation }),
  saved: z.object({ index: savedSchema.optional(), blacklist: savedSchema.optional() }),
  needsNewer: z.boolean(),
  maxSeenWallClock: time.nullable(),
});

export type StoredCatalogueTrust = z.infer<typeof stateSchema>;

const bytes = (text: string) => new TextEncoder().encode(text);

function fromPins(catalogue: string, pins: CataloguePins): CatalogueTrust {
  return {
    catalogue,
    keys: pins.keys,
    succession: null,
    highestGeneration: { index: 0, blacklist: 0 },
    saved: {},
    needsNewer: false,
    maxSeenWallClock: null,
  };
}

/**
 * Reads what `storeCatalogueTrust` made. `stored` is undefined the first time.
 *
 * It starts again from the pins when a release changed them: other catalogue
 * keys, or a succession key that did not sign the statement held. Whoever had
 * the old keys could have set all of this. Pinning a first succession key
 * changes nothing here, because no statement was accepted without one.
 */
export async function openCatalogueTrust(
  stored: unknown,
  catalogue: string,
  pins: CataloguePins
): Promise<CatalogueTrust> {
  const fresh = fromPins(catalogue, pins);
  if (stored === undefined) return fresh;
  const parsed = stateSchema.safeParse(stored);
  if (!parsed.success) throw new CatalogueTrustError('invalid-schema', 'the saved catalogue state is malformed');
  const { schema: _, pinnedKeys, succession, ...state } = parsed.data;
  if (state.catalogue !== catalogue) {
    throw new CatalogueTrustError('wrong-catalogue', `the saved catalogue state is for ${state.catalogue}`);
  }
  if ([...pinnedKeys].sort().join() !== Object.keys(pins.keys).sort().join()) return fresh;
  if (!succession) return { ...state, keys: pins.keys, succession };
  try {
    const { keys, number } = await verifySuccession(catalogue, pins, succession);
    return { ...state, keys, succession: { ...succession, number } };
  } catch (error) {
    if (error instanceof CatalogueTrustError && error.code === 'unknown-key') return fresh;
    throw error;
  }
}

export function storeCatalogueTrust(trust: CatalogueTrust, pins: CataloguePins): StoredCatalogueTrust {
  const { keys: _, succession, highestGeneration, saved, ...rest } = trust;
  return {
    schema: STATE_SCHEMA,
    ...rest,
    pinnedKeys: Object.keys(pins.keys).sort(),
    // The keys are not written: they are read from the signed statement each time.
    succession: succession && { json: succession.json, signatureJson: succession.signatureJson },
    highestGeneration: { ...highestGeneration },
    saved: { ...saved },
  };
}

async function verifySuccession(catalogue: string, pins: CataloguePins, pair: CataloguePair) {
  const statement = await verifyCatalogueSuccessionPair({
    catalogue,
    statementBytes: bytes(pair.json),
    envelopeBytes: bytes(pair.signatureJson),
    successionKey: pins.successionKey,
  });
  return { ...statement, keys: Object.fromEntries(statement.keys.map((key) => [key.keyId, key.publicKey])) };
}

/** What to check a document of this catalogue with. Refuses a clock that runs behind what was seen before. */
export function catalogueTrustPolicy(
  trust: CatalogueTrust,
  pins: CataloguePins,
  role: CatalogueRole,
  now: Date
): CatalogueTrustPolicy {
  if (trust.maxSeenWallClock && now.getTime() < Date.parse(trust.maxSeenWallClock)) {
    throw new CatalogueTrustError('clock-rollback', 'System clock moved backwards');
  }
  return {
    keys: trust.keys,
    generationFloor: pins.generationFloor,
    highestGeneration: trust.highestGeneration[role],
  };
}

function laterOf(a: string | null, b: string): string {
  return a && Date.parse(a) > Date.parse(b) ? a : b;
}

/** Saves a document that was just checked. Fails if its key or generation is no longer good enough. */
export function rememberCatalogueDocument(
  trust: CatalogueTrust,
  pins: CataloguePins,
  role: CatalogueRole,
  pair: CataloguePair,
  verified: VerifiedCatalogue<{ generation: number }>
): CatalogueTrust {
  // Another process may have changed the state since the check.
  if (!Object.hasOwn(trust.keys, verified.envelope.keyId)) {
    throw new CatalogueTrustError('unknown-key', 'catalogue signer is no longer trusted');
  }
  const { generation: seen } = verified.payload;
  checkTrustGeneration(seen, {
    keys: trust.keys,
    generationFloor: pins.generationFloor,
    highestGeneration: trust.highestGeneration[role],
  });
  const { json, signatureJson } = pair;
  const { verifiedAt, envelope } = verified;
  return {
    ...trust,
    highestGeneration: { ...trust.highestGeneration, [role]: seen },
    saved: { ...trust.saved, [role]: { json, signatureJson, keyId: envelope.keyId, verifiedAt } },
    needsNewer: role === 'index' ? false : trust.needsNewer,
    maxSeenWallClock: laterOf(trust.maxSeenWallClock, verifiedAt),
  };
}

/** The index said that this version must not use it. Nothing else of it is kept. */
export function rememberNeedsNewer(trust: CatalogueTrust): CatalogueTrust {
  return trust.needsNewer ? trust : { ...trust, needsNewer: true };
}

/**
 * Takes over the catalogue keys that a succession statement names, and only
 * those. What other keys signed is dropped. The highest generations are set to
 * the statement's, not raised to it: a thief with the old key could have
 * signed one so high that the honest site would never reach it.
 */
export async function acceptCatalogueSuccession(
  trust: CatalogueTrust,
  pins: CataloguePins,
  pair: CataloguePair
): Promise<CatalogueTrust> {
  const { keys, number, generationFloor } = await verifySuccession(trust.catalogue, pins, pair);
  const held = trust.succession?.number ?? 0;
  if (number <= held) {
    throw new CatalogueTrustError('succession-not-newer', `succession statement ${number} is not newer than ${held}`);
  }
  const { index, blacklist } = trust.saved;
  return {
    ...trust,
    keys,
    succession: { json: pair.json, signatureJson: pair.signatureJson, number },
    highestGeneration: { index: generationFloor, blacklist: generationFloor },
    saved: {
      ...(index && Object.hasOwn(keys, index.keyId) ? { index } : {}),
      ...(blacklist && Object.hasOwn(keys, blacklist.keyId) ? { blacklist } : {}),
    },
    needsNewer: false,
  };
}

/** Where the state is kept. `update` applies `change` to the state as it is then, once. */
export interface CatalogueTrustStore {
  readonly pins: CataloguePins;
  read(): Promise<CatalogueTrust>;
  update(change: (trust: CatalogueTrust) => CatalogueTrust | Promise<CatalogueTrust>): Promise<CatalogueTrust>;
}

/**
 * Runs `check`, which verifies a document of the catalogue. If a key signed it
 * that is not trusted, the site may have a new one: this then gets the
 * succession statement, takes it over if it is good, and checks once more. If
 * it is not, the first error stands.
 */
export async function checkWithSuccession<T>(
  store: CatalogueTrustStore,
  check: (trust: CatalogueTrust) => Promise<T>,
  fetchStatement: () => Promise<CataloguePair>
): Promise<T> {
  try {
    return await check(await store.read());
  } catch (error) {
    const unknownSigner = error instanceof CatalogueTrustError && error.code === 'unknown-key';
    if (!unknownSigner || !store.pins.successionKey) throw error;
    let next: CatalogueTrust;
    try {
      const pair = await fetchStatement();
      next = await store.update((trust) => acceptCatalogueSuccession(trust, store.pins, pair));
    } catch (cause) {
      // Not newer: another process may have been first, with this same statement.
      if (!(cause instanceof CatalogueTrustError && cause.code === 'succession-not-newer')) {
        error.cause ??= cause;
        throw error;
      }
      next = await store.read();
    }
    return check(next);
  }
}
