import { z } from 'zod';
import { cataloguePublisherSchema } from './catalogue';
import { catalogueIdSchema } from './catalogue-id';
import { verifyCatalogueSuccessionPair } from './catalogue-succession';
import type { CataloguePins } from './catalogue-succession';
import { CatalogueTrustError, canonicaliseJson, checkTrustGeneration } from './catalogue-trust';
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
  pinned: z.object({
    keys: z.array(keyId),
    successionKey: keyId.nullable(),
    successionNumber: z.int().nonnegative(),
  }),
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
    highestGeneration: { index: pins.generationFloor, blacklist: pins.generationFloor },
    saved: {},
    needsNewer: false,
    maxSeenWallClock: null,
  };
}

const sameKeyIds = (a: string[], b: string[]) => [...a].sort().join() === [...b].sort().join();

const pinnedBy = (pins: CataloguePins): StoredCatalogueTrust['pinned'] => ({
  keys: Object.keys(pins.keys).sort(),
  successionKey: pins.successionKey?.keyId ?? null,
  successionNumber: pins.successionNumber,
});

/** What a stored state goes by: the statement it holds, or else the pins of the release that wrote it. */
export interface HeldTrust {
  number: number;
  /** The ids of the catalogue keys that it trusts. */
  keys: string[];
  /** The id of the succession key pinned when it was written. */
  successionKey: string | null;
  /** Whether the succession key pinned now signed the statement, as every check finds now. Null: it holds none. */
  signed: boolean | null;
}

/**
 * Whether a stored state goes on counting in a release with these pins. The
 * only place that decides it. If not, the client starts from the pins, because
 * whoever had an earlier key could have set all of the state.
 *
 * - An earlier number: no. This release knows a later statement, which may have
 *   dropped a key even if the pinned keys look the same as before.
 * - The same number: if it trusts the pinned keys, and no others, and was written
 *   under the same succession key, or under none, when no statement was accepted.
 * - A later one: if the statement is good. It is newer than this release.
 *
 * A statement that is held but not signed by the succession key pinned now
 * never counts. So a release that cures a stolen one has to pin another.
 */
export function keepsStoredTrust(held: HeldTrust, pins: CataloguePins): boolean {
  if (held.signed === false || held.number < pins.successionNumber) return false;
  if (held.number === pins.successionNumber) {
    const sameSuccessionKey = held.successionKey === null || held.successionKey === pins.successionKey?.keyId;
    return sameSuccessionKey && sameKeyIds(held.keys, Object.keys(pins.keys));
  }
  return held.signed === true;
}

/** Reads what `storeCatalogueTrust` made. `stored` is undefined the first time. */
export async function openCatalogueTrust(
  stored: unknown,
  catalogue: string,
  pins: CataloguePins
): Promise<CatalogueTrust> {
  const fresh = fromPins(catalogue, pins);
  if (stored === undefined) return fresh;
  const parsed = stateSchema.safeParse(stored);
  if (!parsed.success) throw new CatalogueTrustError('invalid-schema', 'the saved catalogue state is malformed');
  const { schema: _, pinned, succession, ...state } = parsed.data;
  if (state.catalogue !== catalogue) {
    throw new CatalogueTrustError('wrong-catalogue', `the saved catalogue state is for ${state.catalogue}`);
  }
  const { successionKey } = pinned;
  if (!succession) {
    const held = { number: pinned.successionNumber, keys: pinned.keys, successionKey, signed: null };
    return keepsStoredTrust(held, pins) ? { ...state, keys: pins.keys, succession } : fresh;
  }
  try {
    // From the bytes as they were received, with every check there was then.
    const { keys, number } = await verifySuccession(catalogue, pins, succession);
    if (!keepsStoredTrust({ number, keys: Object.keys(keys), successionKey, signed: true }, pins)) return fresh;
    return { ...state, keys, succession: { ...succession, number } };
  } catch (error) {
    // Damaged, and no release explains it. Starting again would bring an old key back.
    if (canonicaliseJson(pinned) === canonicaliseJson(pinnedBy(pins))) throw error;
    return fresh;
  }
}

export function storeCatalogueTrust(trust: CatalogueTrust, pins: CataloguePins): StoredCatalogueTrust {
  const { keys: _, succession, highestGeneration, saved, ...rest } = trust;
  return {
    schema: STATE_SCHEMA,
    ...rest,
    pinned: pinnedBy(pins),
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

/** The number of the latest statement known: any other has to be higher. Never below the pinned one. */
const heldNumber = (trust: CatalogueTrust, pins: CataloguePins) =>
  Math.max(trust.succession?.number ?? 0, pins.successionNumber);

/**
 * Takes over the catalogue keys that a succession statement names, and only
 * those. Returns `trust` itself for the statement that is already held. What other keys signed is dropped. The highest generations are set to
 * the statement's, not raised to it: a thief with the old key could have
 * signed one so high that the honest site would never reach it.
 */
export async function acceptCatalogueSuccession(
  trust: CatalogueTrust,
  pins: CataloguePins,
  pair: CataloguePair
): Promise<CatalogueTrust> {
  const { keys, number, generationFloor } = await verifySuccession(trust.catalogue, pins, pair);
  const held = heldNumber(trust, pins);
  if (number === held) return trust;
  if (number < held) {
    throw new CatalogueTrustError('succession-not-newer', `succession statement ${number} is older than ${held}`);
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

/** The statement and its signature as the site has them now, each null where it answers 404. */
export interface FetchedSuccession {
  json: string | null;
  signatureJson: string | null;
}

export type SuccessionCheck =
  | { outcome: 'accepted' | 'nothing-new'; trust: CatalogueTrust }
  /** This changed nothing. It says that a newer Appliance is needed when `error` has that code. */
  | { outcome: 'failed'; trust: CatalogueTrust; error: unknown };

const hasCode = (error: unknown, code: CatalogueTrustError['code']) =>
  error instanceof CatalogueTrustError && error.code === code;

/**
 * Looks for a newer succession statement, and takes it over if it is good. Call
 * it each time the block list is fetched. A change of key that was planned ends
 * with a statement that drops the old key, and by then a client meets only the
 * new one, which it trusts: nothing else would make it look.
 *
 * A failure is returned and not thrown, because it must never stop an install
 * or an open. Whoever can cause one can stop the client anyway.
 *
 * `trust` is what the store holds at the end: asking takes a while, and another
 * process may have taken over a statement meanwhile.
 */
export async function checkCatalogueSuccession(
  store: CatalogueTrustStore,
  fetchFiles: () => Promise<FetchedSuccession>
): Promise<SuccessionCheck> {
  const trust = await store.read();
  if (!store.pins.successionKey) return { outcome: 'nothing-new', trust };
  try {
    return await tryFiles(store, trust, await fetchFiles());
  } catch (error) {
    if (!(error instanceof MismatchedFiles)) return { outcome: 'failed', trust: await store.read(), error };
  }
  // For a minute after a change, one of the two files can still be the earlier one.
  try {
    return await tryFiles(store, trust, await fetchFiles());
  } catch (error) {
    return {
      outcome: 'failed',
      trust: await store.read(),
      error: error instanceof MismatchedFiles ? error.cause : error,
    };
  }
}

class MismatchedFiles extends Error {}

async function tryFiles(
  store: CatalogueTrustStore,
  before: CatalogueTrust,
  { json, signatureJson }: FetchedSuccession
): Promise<SuccessionCheck> {
  if (json === null && signatureJson === null) {
    if (heldNumber(before, store.pins) === 0) return { outcome: 'nothing-new', trust: await store.read() };
    throw new Error('the succession statement is gone from the site');
  }
  if (json === null || signatureJson === null) {
    throw new MismatchedFiles('', { cause: new Error('one file of the succession statement is missing') });
  }
  let outcome: 'accepted' | 'nothing-new' = 'nothing-new';
  try {
    const trust = await store.update(async (now) => {
      const next = await acceptCatalogueSuccession(now, store.pins, { json, signatureJson });
      outcome = next === now ? 'nothing-new' : 'accepted';
      return next;
    });
    return { outcome, trust };
  } catch (error) {
    throw hasCode(error, 'bad-signature') ? new MismatchedFiles('', { cause: error }) : error;
  }
}

/**
 * Runs `check`, which verifies a document of the catalogue. If a key signed it
 * that is not trusted, the site may have a new one: this then looks for a
 * succession statement, and checks once more with the keys it names. If there
 * is none that is good, the first error stands.
 */
export async function checkWithSuccession<T>(
  store: CatalogueTrustStore,
  check: (trust: CatalogueTrust) => Promise<T>,
  fetchFiles: () => Promise<FetchedSuccession>
): Promise<T> {
  const before = await store.read();
  try {
    return await check(before);
  } catch (error) {
    if (!hasCode(error, 'unknown-key') || !store.pins.successionKey) throw error;
    const result = await checkCatalogueSuccession(store, fetchFiles);
    // Another process may have been first with a statement, so check also when this found none that is new.
    const moved = heldNumber(result.trust, store.pins) > heldNumber(before, store.pins);
    if (result.outcome !== 'failed' || moved) return check(result.trust);
    if (hasCode(result.error, 'needs-newer-appliance')) throw result.error;
    (error as Error).cause ??= result.error;
    throw error;
  }
}
