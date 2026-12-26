import { z } from 'zod';
import { catalogueEntrySchema, cataloguePublisherSchema } from './catalogue';
import type { CataloguePublisher } from './catalogue';
import { ROOT_CATALOGUE_ID, catalogueIdSchema, isCatalogueId } from './catalogue-id';
import {
  CATALOGUE_INDEX_MAX_AGE_MS,
  CATALOGUE_INDEX_MAX_BYTES,
  CatalogueTrustError,
  checkTrustGeneration,
  checkTrustValidity,
  keyIdMatches,
  readSignedPair,
} from './catalogue-trust';
import type { CatalogueTrustPolicy, VerifiedCatalogue } from './catalogue-trust';

/*
 * Version 2 of the catalogue index. Version 1 is strict: one unknown field and
 * the whole index is refused, so it can never grow. This one ignores what it
 * does not know, skips an entry it cannot use, and never reads something
 * unknown as a reason for more trust. What it must not ignore says so itself,
 * in `requires`.
 */

/** The features this version knows, for `requires`. None yet. */
const FEATURES: ReadonlySet<string> = new Set();

const requiresSchema = z
  .array(z.string().regex(/^[a-z0-9][a-z0-9-]{0,62}$/))
  .max(16)
  .default([]);

const unknownFeatures = (requires: string[]) => requires.filter((feature) => !FEATURES.has(feature));

const v1 = catalogueEntrySchema.shape;
const digest = v1.bundle.shape.digest;

/** An unknown status is a string that says nothing: unverified. */
const status = z.string().transform((value) => (value === 'verified' || value === 'pending' ? value : 'unverified'));

const entrySchema = z.object({
  appId: v1.appId,
  name: v1.name,
  version: v1.version,
  description: v1.description,
  license: v1.license,
  paid: v1.paid,
  categories: v1.categories,
  bundle: z.object({ url: v1.bundle.shape.url, digest }),
  publisher: z.object({
    name: cataloguePublisherSchema.shape.name,
    class: z.string().transform((value) => (value === 'official' ? value : 'community')),
    publicKey: cataloguePublisherSchema.shape.publicKey.unwrap(),
    keyId: cataloguePublisherSchema.shape.keyId.unwrap(),
  }),
  verification: z.object({ status, verifiedAt: z.iso.datetime({ offset: true }).optional() }),
  /** Older releases whose verification still stands: evidence for installed copies, and not to install. */
  earlier: z
    .array(z.object({ version: v1.version, digest, status }))
    .max(10)
    .default([]),
});

/** What has to be right before anything else in the document is believed. */
const headerSchema = z.object({
  schema: z.literal('appliance.catalogue-index/v2'),
  catalogue: catalogueIdSchema,
  generation: z.int().positive(),
  issuedAt: z.iso.datetime({ offset: true }),
  expiresAt: z.iso.datetime({ offset: true }),
  requires: requiresSchema,
});

const entriesSchema = z.object({ entries: z.array(z.unknown()).max(10_000) });
const entryRequiresSchema = z.object({ requires: requiresSchema });

export type CatalogueEntryV2 = z.infer<typeof entrySchema>;

export interface CatalogueIndexV2 {
  schema: 'appliance.catalogue-index/v2';
  catalogue: string;
  generation: number;
  issuedAt: string;
  expiresAt: string;
  entries: CatalogueEntryV2[];
  /** Entries that were left out. */
  skipped: {
    /** They ask for a feature this version does not have. */
    needNewer: number;
    malformed: number;
  };
}

function parsed<T>(schema: z.ZodType<T>, value: unknown): T {
  const result = schema.safeParse(value);
  if (!result.success) throw new CatalogueTrustError('invalid-schema', 'catalogue index schema is invalid');
  return result.data;
}

async function readEntries(raw: unknown, catalogue: string): Promise<Pick<CatalogueIndexV2, 'entries' | 'skipped'>> {
  const entries: CatalogueEntryV2[] = [];
  const skipped = { needNewer: 0, malformed: 0 };
  for (const candidate of parsed(entriesSchema, raw).entries) {
    // First, because an entry for a later version may well not look like one of ours.
    const needs = entryRequiresSchema.safeParse(candidate);
    if (needs.success && unknownFeatures(needs.data.requires).length > 0) {
      skipped.needNewer += 1;
      continue;
    }
    const entry = entrySchema.safeParse(candidate);
    if (
      !needs.success ||
      !entry.success ||
      !(await keyIdMatches(entry.data.publisher.keyId, entry.data.publisher.publicKey))
    ) {
      skipped.malformed += 1;
      continue;
    }
    // Only Appliance's own catalogue can say "official".
    if (catalogue !== ROOT_CATALOGUE_ID) entry.data.publisher.class = 'community';
    entries.push(entry.data);
  }
  return { entries, skipped };
}

/**
 * Checks and reads the index of `catalogue`. `policy` holds the keys trusted
 * for that catalogue and no other.
 *
 * Fails with `needs-newer-appliance` when the document says that this version
 * must not use it. That is only ever said of a document that is signed, is for
 * this catalogue, is not older than one seen before and has not expired. Keep
 * the last good copy then, and do not raise the highest generation seen.
 */
export async function verifyCatalogueIndexV2Pair(options: {
  catalogue: string;
  indexBytes: Uint8Array;
  envelopeBytes: Uint8Array;
  policy: CatalogueTrustPolicy;
  now?: Date;
  allowExpired?: boolean;
}): Promise<VerifiedCatalogue<CatalogueIndexV2>> {
  if (!isCatalogueId(options.catalogue)) {
    throw new CatalogueTrustError('wrong-catalogue', 'not a catalogue id');
  }
  const { raw, envelope } = await readSignedPair({
    payloadBytes: options.indexBytes,
    envelopeBytes: options.envelopeBytes,
    maxBytes: CATALOGUE_INDEX_MAX_BYTES,
    expectedRole: 'index',
    policy: options.policy,
  });
  const { requires, ...header } = parsed(headerSchema, raw);
  if (header.catalogue !== options.catalogue) {
    throw new CatalogueTrustError(
      'wrong-catalogue',
      `expected the index of catalogue ${options.catalogue}, not of ${header.catalogue}`
    );
  }
  checkTrustGeneration(header.generation, options.policy);
  const now = options.now ?? new Date();
  const stale = checkTrustValidity(
    header.issuedAt,
    header.expiresAt,
    CATALOGUE_INDEX_MAX_AGE_MS,
    now,
    options.allowExpired ?? false
  );
  const missing = unknownFeatures(requires);
  if (missing.length > 0) {
    // Also for who reads expired ones: a newer version may be served by now that asks for nothing.
    if (stale) throw new CatalogueTrustError('expired', 'catalogue index has expired');
    throw new CatalogueTrustError(
      'needs-newer-appliance',
      `This catalogue needs a newer version of Appliance (${missing.join(', ')}).`
    );
  }
  return {
    payload: { ...header, ...(await readEntries(raw, header.catalogue)) },
    envelope,
    stale,
    verifiedAt: now.toISOString(),
  };
}

/** What version 1 would have called this publisher, for the code and the screens that know only that. */
export function catalogueEntryTier(entry: CatalogueEntryV2): CataloguePublisher['tier'] {
  if (entry.verification.status !== 'verified') return 'unknown';
  return entry.publisher.class === 'official' ? 'first-party' : 'known';
}
