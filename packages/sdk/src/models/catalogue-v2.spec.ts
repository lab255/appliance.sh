import { getPublicKeyAsync, signAsync } from '@noble/ed25519';
import { beforeAll, describe, expect, it } from 'vitest';
import { catalogueIndexSchema } from './catalogue';
import type { SignatureEnvelope } from './catalogue';
import { catalogueSigningInput } from './catalogue-trust';
import { catalogueEntryTier, verifyCatalogueIndexV2Pair } from './catalogue-v2';

const encoder = new TextEncoder();
const NOW = new Date('2027-02-03T00:00:00Z');

interface Key {
  privateKey: Uint8Array;
  publicKey: string;
  keyId: string;
}
async function testKey(fill: number): Promise<Key> {
  const privateKey = new Uint8Array(32).fill(fill);
  const raw = await getPublicKeyAsync(privateKey);
  const hash = Buffer.from(await crypto.subtle.digest('SHA-256', raw.slice().buffer)).toString('hex');
  return {
    privateKey,
    publicKey: `ed25519:${Buffer.from(raw).toString('base64url')}`,
    keyId: `ed25519:sha256:${hash}`,
  };
}
let catalogueKey: Key;
let publisherKey: Key;
beforeAll(async () => {
  [catalogueKey, publisherKey] = await Promise.all([testKey(7), testKey(9)]);
});

type Fields = Record<string, unknown>;

function entry(overrides: Fields = {}): Fields {
  return {
    appId: 'journal',
    name: 'Journal',
    version: '1.4.0',
    description: 'A private daily journal.',
    license: 'MIT',
    paid: false,
    categories: ['writing'],
    bundle: { url: 'https://journal.example.test/', digest: `sha256:${'a'.repeat(64)}` },
    publisher: { name: 'Appliance', class: 'official', publicKey: publisherKey.publicKey, keyId: publisherKey.keyId },
    verification: { status: 'verified', verifiedAt: '2027-01-12T09:30:00.000Z' },
    ...overrides,
  };
}

function index(overrides: Fields = {}): Fields {
  return {
    schema: 'appliance.catalogue-index/v2',
    catalogue: 'appliance',
    generation: 8,
    issuedAt: '2027-02-01T08:00:00.000Z',
    expiresAt: '2027-02-15T08:00:00.000Z',
    entries: [entry()],
    ...overrides,
  };
}

async function read(
  document: Fields,
  options: { catalogue?: string; floor?: number; now?: Date; allowExpired?: boolean; tamper?: boolean } = {}
) {
  // As on the wire, where a member that is undefined is not there.
  const payload = JSON.parse(JSON.stringify(document)) as Fields;
  const sig = await signAsync(await catalogueSigningInput(payload, 'index'), catalogueKey.privateKey);
  const envelope: SignatureEnvelope = {
    alg: 'ed25519',
    keyId: catalogueKey.keyId,
    role: 'index',
    sig: Buffer.from(sig).toString('base64url'),
  };
  return verifyCatalogueIndexV2Pair({
    catalogue: options.catalogue ?? 'appliance',
    indexBytes: encoder.encode(JSON.stringify(options.tamper ? { ...payload, generation: 9 } : payload)),
    envelopeBytes: encoder.encode(JSON.stringify(envelope)),
    policy: { keys: { [catalogueKey.keyId]: catalogueKey.publicKey }, generationFloor: options.floor ?? 1 },
    now: options.now ?? NOW,
    allowExpired: options.allowExpired,
  });
}

describe('catalogue index v2', () => {
  it('reads an index', async () => {
    const earlier = [{ version: '1.3.2', digest: `sha256:${'e'.repeat(64)}`, status: 'verified' }];
    const { payload, stale } = await read(index({ entries: [entry({ earlier })] }));
    expect(stale).toBe(false);
    expect(payload).toEqual(index({ entries: [entry({ earlier })], skipped: { needNewer: 0, malformed: 0 } }));
  });

  it('is refused whole by the strict version 1 schema that released clients have', () => {
    expect(catalogueIndexSchema.safeParse(index()).success).toBe(false);
    expect(catalogueIndexSchema.safeParse(index({ entries: [] })).success).toBe(false);
  });

  it('does not take a version 1 index', async () => {
    const { catalogue: _, ...v1 } = index({ schema: 'appliance.catalogue-index/v1', entries: [] });
    await expect(read(v1)).rejects.toMatchObject({ code: 'invalid-schema' });
  });

  it('ignores unknown fields at every level, and still covers them with the signature', async () => {
    const extra = { later: { anything: [1, null] } };
    const plain = entry();
    const grown = index({
      ...extra,
      entries: [
        {
          ...plain,
          ...extra,
          notarization: { rules: 1 },
          bundle: { ...(plain.bundle as Fields), ...extra },
          publisher: { ...(plain.publisher as Fields), ...extra },
          verification: { ...(plain.verification as Fields), ...extra },
        },
      ],
    });
    expect((await read(grown)).payload).toEqual((await read(index())).payload);
    await expect(read(grown, { tamper: true })).rejects.toMatchObject({ code: 'bad-signature' });
  });

  it.each([
    ['official', 'verified', 'first-party'],
    ['community', 'verified', 'known'],
    ['official', 'unverified', 'unknown'],
    ['community', 'pending', 'unknown'],
    ['community', 'unverified', 'unknown'],
    // Unknown words lower trust, and near misses are unknown words.
    ['platinum', 'verified', 'known'],
    ['Official', 'verified', 'known'],
    ['official', 'super-verified', 'unknown'],
    ['official', 'Verified', 'unknown'],
    ['platinum', 'super-verified', 'unknown'],
  ])('reads a publisher that is %s, with status %s, as %s', async (publisherClass, status, tier) => {
    const publisher = { ...(entry().publisher as Fields), class: publisherClass };
    const { payload } = await read(index({ entries: [entry({ publisher, verification: { status } })] }));
    expect(catalogueEntryTier(payload.entries[0]!)).toBe(tier);
  });

  it('reads official as community in every other catalogue', async () => {
    const { payload } = await read(index({ catalogue: 'ada-example' }), { catalogue: 'ada-example' });
    expect(payload.entries[0]!.publisher.class).toBe('community');
    expect(catalogueEntryTier(payload.entries[0]!)).toBe('known');
  });

  it('refuses a correctly signed index of another catalogue, and an id that is not one', async () => {
    await expect(read(index({ catalogue: 'ada-example' }))).rejects.toMatchObject({ code: 'wrong-catalogue' });
    await expect(read(index(), { catalogue: 'ada-example' })).rejects.toMatchObject({ code: 'wrong-catalogue' });
    await expect(read(index({ catalogue: '../x' }), { catalogue: '../x' })).rejects.toMatchObject({
      code: 'wrong-catalogue',
    });
    await expect(read(index({ catalogue: 'local' }))).rejects.toMatchObject({ code: 'invalid-schema' });
  });

  it('keeps the rules of version 1 for keys, generation, dates and size', async () => {
    await expect(read(index(), { floor: 9 })).rejects.toMatchObject({ code: 'generation-below-floor' });
    await expect(read(index(), { tamper: true })).rejects.toMatchObject({ code: 'bad-signature' });
    await expect(read(index({ expiresAt: '2027-02-15T08:00:01.000Z' }))).rejects.toMatchObject({
      code: 'invalid-validity',
    });
    const later = new Date('2027-02-16T00:00:00Z');
    await expect(read(index(), { now: later })).rejects.toMatchObject({ code: 'expired' });
    await expect(read(index(), { now: later, allowExpired: true })).resolves.toMatchObject({ stale: true });
    await expect(read(index({ later: 'x'.repeat(10 * 1024 * 1024) }))).rejects.toMatchObject({ code: 'oversize' });
    await expect(
      verifyCatalogueIndexV2Pair({
        catalogue: 'appliance',
        indexBytes: encoder.encode(JSON.stringify(index())),
        envelopeBytes: encoder.encode(
          JSON.stringify({ alg: 'ed25519', keyId: publisherKey.keyId, role: 'index', sig: 'AAAA' })
        ),
        policy: { keys: { [catalogueKey.keyId]: catalogueKey.publicKey }, generationFloor: 1 },
        now: NOW,
      })
    ).rejects.toMatchObject({ code: 'unknown-key' });
  });
});

describe('entries this version cannot use', () => {
  it('skips and counts them, and keeps the rest', async () => {
    const publisher = entry().publisher as Fields;
    const malformed: unknown[] = [
      null,
      'journal',
      {},
      entry({ appId: 'Journal' }),
      entry({ appId: 'a/b' }),
      entry({ version: undefined }),
      entry({ verification: undefined }),
      entry({ verification: { status: 1 } }),
      entry({ publisher: { ...publisher, class: undefined } }),
      entry({ publisher: { ...publisher, publicKey: undefined } }),
      entry({ publisher: { ...publisher, keyId: catalogueKey.keyId } }),
      entry({ bundle: { url: 'http://journal.example.test/', digest: `sha256:${'a'.repeat(64)}` } }),
      entry({ bundle: { url: 'https://user:pass@journal.example.test/', digest: `sha256:${'a'.repeat(64)}` } }),
      entry({ earlier: Array(11).fill({ version: '1', digest: `sha256:${'e'.repeat(64)}`, status: 'verified' }) }),
      entry({ requires: 'signed-notes' }),
      entry({ requires: ['Not A Name'] }),
      entry({ requires: Array(17).fill('signed-notes') }),
    ];
    const needNewer = [
      entry({ requires: ['signed-notes'] }),
      // Made for a later version, so not in a shape this one knows.
      { requires: ['signed-notes'], app: { id: 'journal' } },
    ];
    const { payload } = await read(
      index({
        entries: [entry({ appId: 'first' }), ...malformed, ...needNewer, entry({ appId: 'last', requires: [] })],
      })
    );
    expect(payload.entries.map(({ appId }) => appId)).toEqual(['first', 'last']);
    expect(payload.skipped).toEqual({ needNewer: 2, malformed: malformed.length });
  });

  it('refuses the index when it is not a list of entries', async () => {
    await expect(read(index({ entries: {} }))).rejects.toMatchObject({ code: 'invalid-schema' });
    await expect(read(index({ entries: Array(10_001).fill(null) }))).rejects.toMatchObject({ code: 'invalid-schema' });
  });
});

describe('an index this version must not use', () => {
  const requires = ['signed-notes'];

  it('says so, whatever the rest of it looks like', async () => {
    await expect(read(index({ requires }))).rejects.toMatchObject({
      code: 'needs-newer-appliance',
      message: expect.stringContaining('needs a newer version of Appliance'),
    });
    await expect(read(index({ requires, entries: 'elsewhere' }))).rejects.toMatchObject({
      code: 'needs-newer-appliance',
    });
  });

  it('is used when it asks for nothing', async () => {
    expect((await read(index({ requires: [] }))).payload.entries).toHaveLength(1);
  });

  it.each([
    ['is not signed by the catalogue', { tamper: true }, {}, 'bad-signature'],
    ['is for another catalogue', {}, { catalogue: 'ada-example' }, 'wrong-catalogue'],
    ['is older than one seen before', { floor: 9 }, {}, 'generation-below-floor'],
    ['has expired', { now: new Date('2027-02-16T00:00:00Z') }, {}, 'expired'],
  ])('is not believed about that when it %s', async (_, options, overrides, code) => {
    await expect(read(index({ requires, ...overrides }), options)).rejects.toMatchObject({ code });
  });

  it('is not believed about that when it has expired, also by who reads expired ones', async () => {
    const options = { now: new Date('2027-02-16T00:00:00Z'), allowExpired: true };
    await expect(read(index({ requires }), options)).rejects.toMatchObject({ code: 'expired' });
    // Without it, an expired one is still read, and marked.
    expect(await read(index(), options)).toMatchObject({ stale: true });
  });

  it.each([['signed-notes'], [['Not A Name']], [Array(17).fill('signed-notes')], [null]])(
    'is refused as malformed when `requires` is %j',
    async (malformed) => {
      await expect(read(index({ requires: malformed }))).rejects.toMatchObject({ code: 'invalid-schema' });
    }
  );
});
