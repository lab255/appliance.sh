import { z } from 'zod';
import { cataloguePublisherSchema } from './catalogue';
import { catalogueIdSchema } from './catalogue-id';
import {
  CatalogueTrustError,
  PINNED_CATALOGUE_TRUST,
  canonicaliseJson,
  keyIdMatches,
  readSignedPair,
} from './catalogue-trust';

/*
 * A client trusts two kinds of key for Appliance's catalogue. The catalogue
 * key signs the documents, on the site. The succession key is kept offline and
 * can do one thing: name the next catalogue keys, in a succession statement.
 * Neither is accepted in place of the other.
 */

export interface CatalogueKey {
  keyId: string;
  publicKey: string;
}

/** What a release of the client trusts before it has seen anything. */
export interface CataloguePins {
  keys: Readonly<Record<string, string>>;
  /** The lowest generation accepted. In a release made after a statement, the one that statement names. */
  generationFloor: number;
  /** Null: no statement is accepted, or asked for. */
  successionKey: CatalogueKey | null;
  /**
   * The number of the latest statement when these keys were pinned, or 0. Change
   * it together with them: from 0, a new install would accept an old statement
   * again, and go back to a key that was replaced.
   */
  successionNumber: number;
}

/** No succession key is pinned yet. Its public half goes here, in a reviewed change. */
export const ROOT_CATALOGUE_PINS: CataloguePins = Object.freeze({
  keys: PINNED_CATALOGUE_TRUST.keys,
  generationFloor: PINNED_CATALOGUE_TRUST.generationFloor,
  successionKey: null,
  successionNumber: 0,
});

export const CATALOGUE_SUCCESSION_MAX_BYTES = 64 * 1024;

const statementSchema = z.object({
  schema: z.literal('appliance.catalogue-succession/v1'),
  catalogue: catalogueIdSchema,
  /** Starts at 1, and is higher in each later statement. */
  number: z.int().positive(),
  issuedAt: z.iso.datetime({ offset: true }),
  /** All the catalogue keys trusted from now on: two while a planned change is under way. */
  keys: z
    .array(
      z.object({
        publicKey: cataloguePublisherSchema.shape.publicKey.unwrap(),
        keyId: cataloguePublisherSchema.shape.keyId.unwrap(),
      })
    )
    .min(1)
    .max(2),
  /** What the highest generation seen is set to, even if it was higher. */
  generationFloor: z.int().positive(),
});

export type CatalogueSuccession = z.infer<typeof statementSchema>;

const malformed = (what: string) => new CatalogueTrustError('invalid-schema', `succession statement ${what}`);

/**
 * Programs disagree about how to write any other number, and so about the
 * canonical form, also of a field that they do not know.
 */
function hasOnlySafeIntegers(value: unknown): boolean {
  if (typeof value === 'number') return Number.isSafeInteger(value);
  if (typeof value !== 'object' || value === null) return true;
  return Object.values(value).every(hasOnlySafeIntegers);
}

/** Its canonical form and one line break. Any other form could say something twice. */
function isAsServed(bytes: Uint8Array, value: unknown): boolean {
  const form = new TextEncoder().encode(`${canonicaliseJson(value)}\n`);
  return bytes.byteLength === form.byteLength && form.every((byte, n) => byte === bytes[n]);
}

/**
 * Checks a succession statement. Whether it is newer than the one held is for
 * the caller to compare. Fields that this version does not know are ignored; a
 * change that it must understand has another `schema`, and that fails with
 * `needs-newer-appliance`.
 */
export async function verifyCatalogueSuccessionPair(options: {
  catalogue: string;
  statementBytes: Uint8Array;
  envelopeBytes: Uint8Array;
  successionKey: CatalogueKey | null;
}): Promise<CatalogueSuccession> {
  const { successionKey } = options;
  const { raw } = await readSignedPair({
    payloadBytes: options.statementBytes,
    envelopeBytes: options.envelopeBytes,
    maxBytes: CATALOGUE_SUCCESSION_MAX_BYTES,
    expectedRole: 'succession',
    policy: { keys: successionKey ? { [successionKey.keyId]: successionKey.publicKey } : {} },
  }).catch((error: unknown) => {
    // Such as text that has no canonical form, or that is nested too deeply.
    throw error instanceof CatalogueTrustError ? error : malformed('cannot be read');
  });
  if (!hasOnlySafeIntegers(raw) || !isAsServed(options.statementBytes, raw)) {
    throw malformed('is not in its canonical form');
  }
  const schema = (raw as { schema?: unknown } | null)?.schema;
  if (typeof schema === 'string' && schema !== statementSchema.shape.schema.value) {
    throw new CatalogueTrustError(
      'needs-newer-appliance',
      'The keys of this catalogue have changed in a way that needs a newer version of Appliance.'
    );
  }
  const parsed = statementSchema.safeParse(raw);
  if (!parsed.success) throw malformed('is malformed');
  const statement = parsed.data;
  if (statement.catalogue !== options.catalogue) {
    throw new CatalogueTrustError(
      'wrong-catalogue',
      `expected a succession statement for ${options.catalogue}, not for ${statement.catalogue}`
    );
  }
  if (new Set(statement.keys.map((key) => key.keyId)).size < statement.keys.length) {
    throw malformed('names the same key twice');
  }
  for (const { keyId, publicKey } of statement.keys) {
    // 32 bytes leave two bits of the last character over, which have to be zero.
    if (!/[AEIMQUYcgkosw048]$/.test(publicKey)) throw malformed('has a key in another form');
    if (!(await keyIdMatches(keyId, publicKey))) {
      throw new CatalogueTrustError('key-id-mismatch', 'a key id in the succession statement does not match its key');
    }
    // It would then sign documents too, from the site, where it must never be.
    if (keyId === successionKey?.keyId) {
      throw new CatalogueTrustError('invalid-schema', 'the succession key cannot be a catalogue key');
    }
  }
  return statement;
}
