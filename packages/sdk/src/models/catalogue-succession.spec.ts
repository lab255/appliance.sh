import { getPublicKeyAsync, signAsync } from '@noble/ed25519';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import type { SignatureEnvelope } from './catalogue';
import {
  acceptCatalogueSuccession,
  catalogueTrustPolicy,
  checkWithSuccession,
  openCatalogueTrust,
  rememberCatalogueDocument,
  rememberNeedsNewer,
  storeCatalogueTrust,
} from './catalogue-state';
import type { CataloguePair, CatalogueRole, CatalogueTrust, CatalogueTrustStore } from './catalogue-state';
import { ROOT_CATALOGUE_PINS, verifyCatalogueSuccessionPair } from './catalogue-succession';
import type { CataloguePins } from './catalogue-succession';
import { catalogueSigningInput, verifyCatalogueBlacklistPair } from './catalogue-trust';
import { verifyCatalogueIndexV2Pair } from './catalogue-v2';

const NOW = new Date('2027-09-02T00:00:00Z');
const bytes = (text: string) => new TextEncoder().encode(text);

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
const pub = ({ publicKey, keyId }: Key) => ({ publicKey, keyId });

async function signed(payload: object, role: SignatureEnvelope['role'], key: Key): Promise<CataloguePair> {
  const sig = await signAsync(await catalogueSigningInput(payload, role), key.privateKey);
  const envelope = { alg: 'ed25519', keyId: key.keyId, role, sig: Buffer.from(sig).toString('base64url') };
  return { json: JSON.stringify(payload), signatureJson: JSON.stringify(envelope) };
}

let oldKey: Key;
let newKey: Key;
let thirdKey: Key;
let successionKey: Key;
let pins: CataloguePins;
beforeAll(async () => {
  [oldKey, newKey, thirdKey, successionKey] = await Promise.all([testKey(1), testKey(2), testKey(3), testKey(4)]);
  pins = { keys: { [oldKey.keyId]: oldKey.publicKey }, generationFloor: 10, successionKey: pub(successionKey) };
});

const statement = (overrides: object = {}) => ({
  schema: 'appliance.catalogue-succession/v1',
  catalogue: 'appliance',
  number: 1,
  issuedAt: '2027-09-01T10:00:00.000Z',
  keys: [pub(newKey)],
  generationFloor: 500,
  ...overrides,
});
const named = (overrides: object = {}, key = successionKey) => signed(statement(overrides), 'succession', key);

const index = (generation: number, key: Key, overrides: object = {}) =>
  signed(
    {
      schema: 'appliance.catalogue-index/v2',
      catalogue: 'appliance',
      generation,
      issuedAt: '2027-09-01T00:00:00Z',
      expiresAt: '2027-09-10T00:00:00Z',
      entries: [],
      ...overrides,
    },
    'index',
    key
  );
const blacklist = (generation: number, key: Key) =>
  signed(
    {
      schema: 'appliance.blacklist/v1',
      generation,
      issuedAt: '2027-09-01T00:00:00Z',
      expiresAt: '2027-09-07T00:00:00Z',
      entries: [],
    },
    'blacklist',
    key
  );

function verify(trust: CatalogueTrust, role: CatalogueRole, pair: CataloguePair, now = NOW) {
  const options = {
    envelopeBytes: bytes(pair.signatureJson),
    policy: catalogueTrustPolicy(trust, pins, role, now),
    now,
  };
  return role === 'index'
    ? verifyCatalogueIndexV2Pair({ catalogue: trust.catalogue, indexBytes: bytes(pair.json), ...options })
    : verifyCatalogueBlacklistPair({ blacklistBytes: bytes(pair.json), ...options });
}
const save = async (trust: CatalogueTrust, role: CatalogueRole, pair: CataloguePair, now = NOW) =>
  rememberCatalogueDocument(trust, pins, role, pair, await verify(trust, role, pair, now));

const fresh = () => openCatalogueTrust(undefined, 'appliance', pins);
/** Written to disk and read by the next run. */
const reopen = (trust: CatalogueTrust, next = pins, catalogue = 'appliance') =>
  openCatalogueTrust(JSON.parse(JSON.stringify(storeCatalogueTrust(trust, pins))), catalogue, next);

describe('a succession statement', () => {
  const read = (pair: CataloguePair, key: CataloguePins['successionKey'] = pub(successionKey)) =>
    verifyCatalogueSuccessionPair({
      catalogue: 'appliance',
      statementBytes: bytes(pair.json),
      envelopeBytes: bytes(pair.signatureJson),
      successionKey: key,
    });

  it('is read when the succession key signed it', async () => {
    await expect(read(await named())).resolves.toEqual(statement());
    await expect(read(await named({ keys: [pub(oldKey), pub(newKey)], later: 1 }))).resolves.toMatchObject({
      keys: [pub(oldKey), pub(newKey)],
    });
  });

  it.each([
    ['the catalogue key signed it', () => named({}, oldKey), 'unknown-key'],
    [
      'it was changed',
      async () => ({ ...(await named()), json: JSON.stringify(statement({ number: 2 })) }),
      'bad-signature',
    ],
    ['it was signed in another role', () => signed(statement(), 'index', successionKey), 'wrong-role'],
    ['it is for another catalogue', () => named({ catalogue: 'ada-example' }), 'wrong-catalogue'],
    ['it names no key', () => named({ keys: [] }), 'invalid-schema'],
    ['it names three', () => named({ keys: [pub(oldKey), pub(newKey), pub(thirdKey)] }), 'invalid-schema'],
    [
      'a key id belongs to another key',
      () => named({ keys: [{ ...pub(newKey), keyId: oldKey.keyId }] }),
      'key-id-mismatch',
    ],
    ['it makes the succession key a catalogue key', () => named({ keys: [pub(successionKey)] }), 'invalid-schema'],
    ['it has no number', () => named({ number: 0 }), 'invalid-schema'],
    ['it has no floor', () => named({ generationFloor: null }), 'invalid-schema'],
    ['it is too large', () => named({ later: 'x'.repeat(64 * 1024) }), 'oversize'],
  ] as const)('is refused when %s', async (_, make, code) => {
    await expect(read(await make())).rejects.toMatchObject({ code });
  });

  it('is refused by a version that has no succession key, as this one', async () => {
    expect(ROOT_CATALOGUE_PINS.successionKey).toBeNull();
    await expect(read(await named(), ROOT_CATALOGUE_PINS.successionKey)).rejects.toMatchObject({ code: 'unknown-key' });
  });
});

describe('taking over a succession statement', () => {
  it('trusts exactly the keys it names, drops what others signed, and keeps this in the next run', async () => {
    let trust = await save(
      await save(await fresh(), 'index', await index(20, oldKey)),
      'blacklist',
      await blacklist(30, oldKey)
    );
    expect(trust).toMatchObject({ highestGeneration: { index: 20, blacklist: 30 } });
    trust = await acceptCatalogueSuccession(trust, pins, await named());
    for (const state of [trust, await reopen(trust)]) {
      expect(state.keys).toEqual({ [newKey.keyId]: newKey.publicKey });
      expect(state.saved).toEqual({});
      expect(state.succession?.number).toBe(1);
      await expect(verify(state, 'index', await index(900, oldKey))).rejects.toMatchObject({ code: 'unknown-key' });
      await expect(verify(state, 'index', await index(499, newKey))).rejects.toMatchObject({
        code: 'generation-below-floor',
      });
      await expect(verify(state, 'index', await index(500, newKey))).resolves.toBeTruthy();
      await expect(verify(state, 'blacklist', await blacklist(500, newKey))).resolves.toBeTruthy();
    }
  });

  it('lowers a generation that a thief drove up', async () => {
    const trust = await save(await fresh(), 'index', await index(Number.MAX_SAFE_INTEGER, oldKey));
    const next = await acceptCatalogueSuccession(trust, pins, await named());
    expect(next.highestGeneration).toEqual({ index: 500, blacklist: 500 });
  });

  it('keeps what a key signed that is still named', async () => {
    const trust = await save(await fresh(), 'index', await index(600, oldKey));
    const next = await acceptCatalogueSuccession(trust, pins, await named({ keys: [pub(oldKey), pub(newKey)] }));
    expect(next.saved.index?.keyId).toBe(oldKey.keyId);
  });

  it('only goes up in number', async () => {
    const second = await acceptCatalogueSuccession(await fresh(), pins, await named({ number: 2 }));
    for (const number of [1, 2]) {
      await expect(
        acceptCatalogueSuccession(second, pins, await named({ number, keys: [pub(thirdKey)] }))
      ).rejects.toMatchObject({ code: 'succession-not-newer' });
    }
    const third = await acceptCatalogueSuccession(second, pins, await named({ number: 3, keys: [pub(thirdKey)] }));
    expect(Object.keys(third.keys)).toEqual([thirdKey.keyId]);
  });

  it('never makes the succession key good for a document', async () => {
    const trust = await acceptCatalogueSuccession(await fresh(), pins, await named());
    for (const state of [await fresh(), trust]) {
      await expect(verify(state, 'index', await index(900, successionKey))).rejects.toMatchObject({
        code: 'unknown-key',
      });
      await expect(verify(state, 'blacklist', await blacklist(900, successionKey))).rejects.toMatchObject({
        code: 'unknown-key',
      });
    }
  });
});

describe('a release with other pins', () => {
  it('starts from its own when a statement was held', async () => {
    const held = await acceptCatalogueSuccession(await fresh(), pins, await named());
    const newSuccession = { ...pins, successionKey: pub(thirdKey) };
    const newCatalogueKey = { ...pins, keys: { [newKey.keyId]: newKey.publicKey } };
    for (const next of [newSuccession, newCatalogueKey, { ...pins, successionKey: null }]) {
      expect(await reopen(held, next)).toEqual(await openCatalogueTrust(undefined, 'appliance', next));
    }
  });

  it('starts from its own when the catalogue key is another, so that a high generation does not stay', async () => {
    const trust = await save(await fresh(), 'index', await index(Number.MAX_SAFE_INTEGER, oldKey));
    const next = await reopen(trust, { ...pins, keys: { [newKey.keyId]: newKey.publicKey } });
    expect(next.highestGeneration.index).toBe(0);
  });

  it('keeps everything when it is the first with a succession key', async () => {
    const trust = await save(await fresh(), 'index', await index(20, oldKey));
    const stored = storeCatalogueTrust(trust, { ...pins, successionKey: null });
    expect(await openCatalogueTrust(stored, 'appliance', pins)).toEqual(trust);
  });
});

describe('what is remembered', () => {
  it('counts the two documents apart, and refuses an older one of each', async () => {
    const trust = await reopen(await save(await fresh(), 'index', await index(20, oldKey)));
    await expect(verify(trust, 'index', await index(19, oldKey))).rejects.toMatchObject({
      code: 'generation-below-floor',
    });
    await expect(verify(trust, 'blacklist', await blacklist(12, oldKey))).resolves.toBeTruthy();
  });

  it('checks again when it saves, because the state may have moved on since the check', async () => {
    const start = await fresh();
    const pair = await index(20, oldKey);
    const verified = await verify(start, 'index', pair);
    const ahead = await save(start, 'index', await index(21, oldKey));
    expect(() => rememberCatalogueDocument(ahead, pins, 'index', pair, verified)).toThrow('below floor');
    const succeeded = await acceptCatalogueSuccession(start, pins, await named());
    expect(() => rememberCatalogueDocument(succeeded, pins, 'index', pair, verified)).toThrow('no longer trusted');
  });

  it('keeps the good copy and the generation when a newer Appliance is needed, until an index can be used', async () => {
    const good = await save(await fresh(), 'index', await index(20, oldKey));
    await expect(verify(good, 'index', await index(21, oldKey, { requires: ['later'] }))).rejects.toMatchObject({
      code: 'needs-newer-appliance',
    });
    const told = await reopen(rememberNeedsNewer(good));
    expect(told).toEqual({ ...good, needsNewer: true });
    expect((await save(told, 'blacklist', await blacklist(21, oldKey))).needsNewer).toBe(true);
    expect((await save(told, 'index', await index(22, oldKey))).needsNewer).toBe(false);
  });

  it('refuses a clock that runs behind', async () => {
    const trust = await reopen(await save(await fresh(), 'index', await index(20, oldKey)));
    const earlier = new Date(NOW.getTime() - 1);
    expect(() => catalogueTrustPolicy(trust, pins, 'blacklist', earlier)).toThrow('clock moved backwards');
  });

  it('is not taken from another catalogue, or from a damaged state', async () => {
    const stored = storeCatalogueTrust(await fresh(), pins);
    await expect(openCatalogueTrust(stored, 'ada-example', pins)).rejects.toMatchObject({ code: 'wrong-catalogue' });
    for (const damaged of [
      null,
      {},
      { ...stored, schema: 'x' },
      { ...stored, highestGeneration: { index: -1, blacklist: 0 } },
    ]) {
      await expect(openCatalogueTrust(damaged, 'appliance', pins)).rejects.toMatchObject({ code: 'invalid-schema' });
    }
    // A statement that was tampered with is not a reason to trust the old key again.
    const held = storeCatalogueTrust(await acceptCatalogueSuccession(await fresh(), pins, await named()), pins);
    held.succession!.json = JSON.stringify(statement({ keys: [pub(thirdKey)] }));
    await expect(openCatalogueTrust(held, 'appliance', pins)).rejects.toMatchObject({ code: 'bad-signature' });
  });
});

describe('meeting a new signer', () => {
  async function memory(use = pins): Promise<CatalogueTrustStore> {
    let state = await openCatalogueTrust(undefined, 'appliance', use);
    return { pins: use, read: async () => state, update: async (change) => (state = await change(state)) };
  }
  const check = (pair: CataloguePair) => (trust: CatalogueTrust) => verify(trust, 'index', pair);

  it('fetches the statement once, and then takes the document', async () => {
    const store = await memory();
    const fetchStatement = vi.fn(() => named());
    await expect(checkWithSuccession(store, check(await index(501, newKey)), fetchStatement)).resolves.toMatchObject({
      payload: { generation: 501 },
    });
    await checkWithSuccession(store, check(await index(502, newKey)), fetchStatement);
    expect(fetchStatement).toHaveBeenCalledTimes(1);
  });

  it('does not ask for one otherwise', async () => {
    const fetchStatement = vi.fn(() => named());
    await checkWithSuccession(await memory(), check(await index(20, oldKey)), fetchStatement);
    await expect(
      checkWithSuccession(await memory(), check(await index(1, oldKey)), fetchStatement)
    ).rejects.toMatchObject({ code: 'generation-below-floor' });
    // Without a pinned succession key there is nothing to check a statement with.
    const unpinned = await memory({ ...pins, successionKey: null });
    await expect(checkWithSuccession(unpinned, check(await index(501, newKey)), fetchStatement)).rejects.toMatchObject({
      code: 'unknown-key',
    });
    expect(fetchStatement).not.toHaveBeenCalled();
  });

  it.each([
    ['there is none', () => Promise.reject(new Error('404'))],
    ['the catalogue key signed it', () => named({}, oldKey)],
    ['it names other keys', () => named({ keys: [pub(thirdKey)] })],
  ])('refuses the document when %s', async (_, fetchStatement) => {
    await expect(
      checkWithSuccession(await memory(), check(await index(501, newKey)), fetchStatement)
    ).rejects.toMatchObject({
      code: 'unknown-key',
    });
  });

  it('goes on when another process took over the same statement first', async () => {
    const store = await memory();
    const fetchStatement = async () => {
      const pair = await named();
      await store.update((trust) => acceptCatalogueSuccession(trust, pins, pair));
      return pair;
    };
    await expect(checkWithSuccession(store, check(await index(501, newKey)), fetchStatement)).resolves.toBeTruthy();
  });
});
