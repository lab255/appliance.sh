import { z } from 'zod';
import { cataloguePublisherSchema } from './catalogue';
import { catalogueIdSchema } from './catalogue-id';
import { CatalogueTrustError, PINNED_CATALOGUE_TRUST, keyIdMatches, readSignedPair } from './catalogue-trust';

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
  generationFloor: number;
  /** Null: no statement is accepted, or asked for. */
  successionKey: CatalogueKey | null;
}

/** No succession key is pinned yet. Its public half goes here, in a reviewed change. */
export const ROOT_CATALOGUE_PINS: CataloguePins = Object.freeze({
  keys: PINNED_CATALOGUE_TRUST.keys,
  generationFloor: PINNED_CATALOGUE_TRUST.generationFloor,
  successionKey: null,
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

/** Checks a succession statement. Whether it is newer than the one held is for the caller to compare. */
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
  });
  const parsed = statementSchema.safeParse(raw);
  if (!parsed.success) throw new CatalogueTrustError('invalid-schema', 'succession statement is malformed');
  const statement = parsed.data;
  if (statement.catalogue !== options.catalogue) {
    throw new CatalogueTrustError(
      'wrong-catalogue',
      `expected a succession statement for ${options.catalogue}, not for ${statement.catalogue}`
    );
  }
  for (const { keyId, publicKey } of statement.keys) {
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
