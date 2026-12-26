import { getPublicKeyAsync, signAsync } from '@noble/ed25519';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import type { SignatureEnvelope } from './catalogue';
import {
  acceptCatalogueSuccession,
  catalogueTrustPolicy,
  checkCatalogueSuccession,
  checkWithSuccession,
  openCatalogueTrust,
  rememberCatalogueDocument,
  rememberNeedsNewer,
  storeCatalogueTrust,
} from './catalogue-state';
import type {
  CataloguePair,
  CatalogueRole,
  CatalogueTrust,
  CatalogueTrustStore,
  FetchedSuccession,
} from './catalogue-state';
import { ROOT_CATALOGUE_PINS, verifyCatalogueSuccessionPair } from './catalogue-succession';
import type { CataloguePins } from './catalogue-succession';
import { canonicaliseJson, catalogueSigningInput, verifyCatalogueBlacklistPair } from './catalogue-trust';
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
  const json = role === 'succession' ? served(payload) : JSON.stringify(payload);
  return { json, signatureJson: JSON.stringify(envelope) };
}
/** The only form a statement has. */
const served = (payload: object) => `${canonicaliseJson(payload)}\n`;

let oldKey: Key;
let newKey: Key;
let thirdKey: Key;
let successionKey: Key;
let pins: CataloguePins;
beforeAll(async () => {
  [oldKey, newKey, thirdKey, successionKey] = await Promise.all([testKey(1), testKey(2), testKey(3), testKey(4)]);
  pins = {
    keys: { [oldKey.keyId]: oldKey.publicKey },
    generationFloor: 10,
    successionKey: pub(successionKey),
    successionNumber: 0,
  };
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
    ['it was changed', async () => ({ ...(await named()), json: served(statement({ number: 2 })) }), 'bad-signature'],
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
    ['it names one twice', () => named({ keys: [pub(newKey), pub(newKey)] }), 'invalid-schema'],
    [
      'a key is written in another form',
      () => {
        // The last character has two bits that belong to no byte.
        const last = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
        const publicKey = newKey.publicKey.replace(/.$/, (c) => last[last.indexOf(c) + 1]!);
        return named({ keys: [{ ...pub(newKey), publicKey }] });
      },
      'invalid-schema',
    ],
    [
      'its schema is a later one',
      () => named({ schema: 'appliance.catalogue-succession/v2' }),
      'needs-newer-appliance',
    ],
    ['a later field has a fraction', () => named({ later: [{ part: 0.5 }] }), 'invalid-schema'],
    ['a later field has a large number', () => named({ later: 2 ** 53 }), 'invalid-schema'],
    ['it is too large', () => named({ later: 'x'.repeat(64 * 1024) }), 'oversize'],
  ] as const)('is refused when %s', async (_, make, code) => {
    await expect(read(await make())).rejects.toMatchObject({ code });
  });

  it('ignores what it does not know, also in a key', async () => {
    const later = { later: { revoked: true }, keys: [{ ...pub(newKey), until: '2020-01-01' }] };
    await expect(read(await named(later))).resolves.toEqual(statement());
  });

  it.each(['schema', 'catalogue', 'number', 'issuedAt', 'keys', 'generationFloor'])(
    'is refused without its %s',
    async (field) => {
      const { [field]: _, ...rest } = statement() as Record<string, unknown>;
      await expect(read(await signed(rest, 'succession', successionKey))).rejects.toMatchObject({
        code: 'invalid-schema',
      });
    }
  );

  it.each([
    ['no line break', (text: string) => text.trimEnd()],
    ['two line breaks', (text: string) => `${text}\n`],
    ['a space', (text: string) => text.replace(':', ': ')],
    ['a byte order mark', (text: string) => `\ufeff${text}`],
    ['its fields in another order', () => `${JSON.stringify(statement())}\n`],
    // The last one counts when it is read, so the signature is still right.
    ['a field twice', (text: string) => text.replace('"number":1', '"number":7,"number":1')],
    ['a number written differently', (text: string) => text.replace('"number":1', '"number":1.0')],
  ])('is refused with %s, although its signature is right', async (_, change) => {
    const pair = await named();
    const json = change(pair.json);
    expect(json).not.toBe(pair.json);
    await expect(read({ ...pair, json })).rejects.toMatchObject({
      code: 'invalid-schema',
      message: expect.stringContaining('canonical form'),
    });
  });

  it('is refused with an error of its own when it cannot be read at all', async () => {
    const { signatureJson } = await named();
    for (const json of ['{', 'null', '[]', '{"later":"\\ud800"}', `${'['.repeat(30_000)}${']'.repeat(30_000)}`]) {
      await expect(read({ json, signatureJson })).rejects.toMatchObject({ name: 'CatalogueTrustError' });
    }
    await expect(
      verifyCatalogueSuccessionPair({
        catalogue: 'appliance',
        statementBytes: new Uint8Array([0xff]),
        envelopeBytes: bytes(signatureJson),
        successionKey: pub(successionKey),
      })
    ).rejects.toMatchObject({ code: 'invalid-json' });
  });

  it('is refused by a version that has no succession key, as this one', async () => {
    expect(ROOT_CATALOGUE_PINS).toMatchObject({ successionKey: null, successionNumber: 0 });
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
    await expect(
      acceptCatalogueSuccession(second, pins, await named({ number: 1, keys: [pub(thirdKey)] }))
    ).rejects.toMatchObject({ code: 'succession-not-newer' });
    // The one it holds, or another with its number, is nothing new.
    expect(await acceptCatalogueSuccession(second, pins, await named({ number: 2, keys: [pub(thirdKey)] }))).toBe(
      second
    );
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
  /** Twice, because the second time the state was written under the new pins. */
  async function openedBy(next: CataloguePins, held: CatalogueTrust) {
    const once = await reopen(held, next);
    const again = JSON.parse(JSON.stringify(storeCatalogueTrust(once, next)));
    expect(await openCatalogueTrust(again, 'appliance', next)).toEqual(once);
    return once;
  }
  const keysOf = (...keys: Key[]) => Object.fromEntries(keys.map((key) => [key.keyId, key.publicKey]));
  /** A planned change that got to its end: statement 1 named both keys, and 2 the new one alone. */
  async function changed() {
    let trust = await acceptCatalogueSuccession(await fresh(), pins, await named({ keys: [pub(oldKey), pub(newKey)] }));
    trust = await acceptCatalogueSuccession(trust, pins, await named({ number: 2 }));
    trust = await save(trust, 'index', await index(600, newKey));
    return save(trust, 'blacklist', await blacklist(605, newKey));
  }

  it('keeps a later statement than its own, and all that was saved under it', async () => {
    const held = await changed();
    // Built while statement 1 was the latest, and installed after statement 2; and one from before both.
    const during = { ...pins, keys: keysOf(oldKey, newKey), successionNumber: 1 };
    for (const next of [during, pins]) {
      const trust = await openedBy(next, held);
      expect(trust).toEqual(held);
      expect(trust.keys).toEqual(keysOf(newKey));
      expect(trust.saved.blacklist?.keyId).toBe(newKey.keyId);
      expect(trust.highestGeneration).toEqual({ index: 600, blacklist: 605 });
      await expect(verify(trust, 'index', await index(9999, oldKey))).rejects.toMatchObject({ code: 'unknown-key' });
    }
  });

  it.each([
    ['knows a later one', () => ({ keys: keysOf(thirdKey), successionNumber: 3 })],
    ['has another succession key', () => ({ successionKey: pub(thirdKey) })],
    [
      'has another succession key, and the number and keys of the statement held',
      () => ({ successionKey: pub(thirdKey), successionNumber: 2, keys: keysOf(newKey) }),
    ],
    ['has another succession key and a lower number', () => ({ successionKey: pub(thirdKey), successionNumber: 1 })],
    ['has none', () => ({ successionKey: null })],
  ])('starts from its own when it %s', async (_, change) => {
    const next = { ...pins, ...change(), generationFloor: 700 };
    const trust = await openedBy(next, await changed());
    expect(trust).toEqual(await openCatalogueTrust(undefined, 'appliance', next));
    // Never at zero, but where that release starts.
    expect(trust).toMatchObject({ keys: next.keys, saved: {}, highestGeneration: { index: 700, blacklist: 700 } });
  });

  // `keys`: whether the stored state trusts the pinned ones. `signed`: by the succession key pinned now.
  it.each([
    { number: 'lower', keys: 'same', signed: true, kept: false },
    { number: 'lower', keys: 'same', signed: false, kept: false },
    { number: 'lower', keys: 'different', signed: true, kept: false },
    { number: 'lower', keys: 'different', signed: false, kept: false },
    { number: 'equal', keys: 'same', signed: true, kept: true },
    { number: 'equal', keys: 'same', signed: false, kept: false },
    { number: 'equal', keys: 'different', signed: true, kept: false },
    { number: 'equal', keys: 'different', signed: false, kept: false },
    { number: 'higher', keys: 'same', signed: true, kept: true },
    { number: 'higher', keys: 'same', signed: false, kept: false },
    { number: 'higher', keys: 'different', signed: true, kept: true },
    { number: 'higher', keys: 'different', signed: false, kept: false },
  ])('$number number, $keys keys, signed: $signed: kept is $kept', async ({ number, keys, signed, kept }) => {
    const held = await changed();
    const next = {
      ...pins,
      keys: keysOf(keys === 'same' ? newKey : thirdKey),
      successionNumber: { lower: 3, equal: 2, higher: 1 }[number]!,
      successionKey: pub(signed ? successionKey : thirdKey),
      generationFloor: 700,
    };
    expect(await openedBy(next, held)).toEqual(kept ? held : await openCatalogueTrust(undefined, 'appliance', next));
  });

  it.each([
    // The number of the release that wrote the state, and of the one that reads it.
    { wrote: 1, reads: 1, keys: 'same', kept: true },
    { wrote: 1, reads: 1, keys: 'different', kept: false },
    { wrote: 1, reads: 2, keys: 'same', kept: false },
    { wrote: 2, reads: 1, keys: 'same', kept: false },
    { wrote: 1, reads: 1, keys: 'same', succession: 'different', kept: false },
    { wrote: 1, reads: 1, keys: 'same', succession: 'dropped', kept: false },
  ])('no statement held: $wrote then $reads, $keys keys, $succession succession key: kept is $kept', async (row) => {
    const { wrote, reads, keys, succession, kept } = row;
    const before = { ...pins, successionNumber: wrote };
    const trust = await save(await fresh(), 'index', await index(20, oldKey));
    const next = { ...pins, successionNumber: reads, keys: keysOf(keys === 'same' ? oldKey : newKey) };
    if (succession) next.successionKey = succession === 'dropped' ? null : pub(thirdKey);
    const stored = JSON.parse(JSON.stringify(storeCatalogueTrust(trust, before)));
    expect(await openCatalogueTrust(stored, 'appliance', next)).toEqual(
      kept ? trust : await openCatalogueTrust(undefined, 'appliance', next)
    );
  });

  it('ends a change of key that was called off, also where statement 1 was followed', async () => {
    // Statement 1 named both keys. Statement 2 names the old one alone, and a release pins that.
    let held = await acceptCatalogueSuccession(await fresh(), pins, await named({ keys: [pub(oldKey), pub(newKey)] }));
    held = await save(held, 'index', await index(600, newKey));
    const next = { ...pins, successionNumber: 2, generationFloor: 700 };
    const trust = await openedBy(next, held);
    expect(trust.keys).toEqual(keysOf(oldKey));
    expect(trust).toEqual(await openCatalogueTrust(undefined, 'appliance', next));
    await expect(verify(trust, 'index', await index(9999, newKey))).rejects.toMatchObject({ code: 'unknown-key' });
    // And statement 1 does not bring the other key back.
    const first = await named({ keys: [pub(oldKey), pub(newKey)] });
    await expect(acceptCatalogueSuccession(trust, next, first)).rejects.toMatchObject({ code: 'succession-not-newer' });
  });

  it('does not keep a forged statement because the pinned keys are the ones of the release before', async () => {
    // It has the number that the new release pins, and names a key that the release does not.
    const held = await acceptCatalogueSuccession(await fresh(), pins, await named({ keys: [pub(thirdKey)] }));
    expect((await openedBy({ ...pins, successionNumber: 1 }, held)).keys).toEqual(keysOf(oldKey));
  });

  it('never compares a statement with a number below the pinned one', async () => {
    const held = await acceptCatalogueSuccession(await fresh(), pins, await named());
    const later = { ...pins, successionNumber: 3 };
    await expect(acceptCatalogueSuccession(held, later, await named({ number: 2 }))).rejects.toMatchObject({
      code: 'succession-not-newer',
    });
  });

  it('checks the statement held again, and does not keep one that was changed', async () => {
    const during = { ...pins, keys: keysOf(oldKey, newKey), successionNumber: 1 };
    const stored = storeCatalogueTrust(await changed(), pins);
    const { json, signatureJson } = stored.succession!;
    for (const spoiled of [
      { json: json.replace('"number":2', '"number":3'), signatureJson },
      { json: json.trimEnd(), signatureJson },
      { json: '', signatureJson },
      { json, signatureJson: '{}' },
      await named({ number: 2 }, oldKey),
      await named({ number: 2, catalogue: 'ada-example' }),
      await named({ number: 2, keys: [pub(successionKey)] }),
    ]) {
      expect(await openCatalogueTrust({ ...stored, succession: spoiled }, 'appliance', during)).toEqual(
        await openCatalogueTrust(undefined, 'appliance', during)
      );
    }
  });

  it('starts from its own when the catalogue key is another, so that a high generation does not stay', async () => {
    const trust = await save(await fresh(), 'index', await index(Number.MAX_SAFE_INTEGER, oldKey));
    const next = await reopen(trust, { ...pins, keys: { [newKey.keyId]: newKey.publicKey } });
    expect(next.highestGeneration).toEqual({ index: 10, blacklist: 10 });
  });

  it('refuses the statement that brings a replaced key back', async () => {
    // Statement 1 named the new key, statement 2 the third in its place, and a release pins that.
    const later = { ...pins, keys: { [thirdKey.keyId]: thirdKey.publicKey }, successionNumber: 2 };
    const start = await openCatalogueTrust(undefined, 'appliance', later);
    await expect(acceptCatalogueSuccession(start, later, await named())).rejects.toMatchObject({
      code: 'succession-not-newer',
    });
    expect(await acceptCatalogueSuccession(start, later, await named({ number: 2 }))).toBe(start);
    // With the number left at 0, it would.
    const forgotten = { ...later, successionNumber: 0 };
    expect((await acceptCatalogueSuccession(start, forgotten, await named())).keys).toHaveProperty([newKey.keyId]);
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
    held.succession!.json = served(statement({ keys: [pub(thirdKey)] }));
    await expect(openCatalogueTrust(held, 'appliance', pins)).rejects.toMatchObject({ code: 'bad-signature' });
  });
});

async function memory(use = pins): Promise<CatalogueTrustStore> {
  let state = await openCatalogueTrust(undefined, 'appliance', use);
  return { pins: use, read: async () => state, update: async (change) => (state = await change(state)) };
}

describe('looking for a statement at each refresh', () => {
  const none = { json: null, signatureJson: null };
  /** Answers with these, one after the other, and counts. */
  const site = (...answers: FetchedSuccession[]) => vi.fn(async () => answers.shift()!);

  it('completes a planned change, which nothing else would', async () => {
    const store = await memory();
    const both = await named({ keys: [pub(oldKey), pub(newKey)] });
    expect(await checkCatalogueSuccession(store, site(both))).toMatchObject({ outcome: 'accepted' });
    // The site signs with the new key now, so no signer is unknown and nothing is asked for.
    const never = site();
    const see = (key: Key, generation: number, files = never) =>
      index(generation, key).then((pair) => checkWithSuccession(store, (trust) => verify(trust, 'index', pair), files));
    await see(newKey, 600);
    await see(oldKey, 601);
    expect(never).not.toHaveBeenCalled();

    const alone = await named({ number: 2 });
    expect(await checkCatalogueSuccession(store, site(alone))).toMatchObject({ outcome: 'accepted' });
    await see(newKey, 602);
    await expect(see(oldKey, 603, site(alone))).rejects.toMatchObject({ code: 'unknown-key' });
  });

  it('has nothing new when there is none yet, or the one it holds', async () => {
    const store = await memory();
    const before = await store.read();
    expect(await checkCatalogueSuccession(store, site(none))).toEqual({ outcome: 'nothing-new', trust: before });
    await checkCatalogueSuccession(store, site(await named()));
    const held = await store.read();
    expect(await checkCatalogueSuccession(store, site(await named()))).toEqual({ outcome: 'nothing-new', trust: held });
  });

  it('does not ask without a pinned succession key', async () => {
    const files = site();
    const store = await memory({ ...pins, successionKey: null });
    expect(await checkCatalogueSuccession(store, files)).toMatchObject({ outcome: 'nothing-new' });
    expect(files).not.toHaveBeenCalled();
  });

  it('fetches both files once more when they do not belong together', async () => {
    const [first, second] = [await named(), await named({ number: 2 })];
    const mixed = { json: second.json, signatureJson: first.signatureJson };
    for (const wrong of [mixed, { ...first, json: null }, { ...first, signatureJson: null }]) {
      const files = site(wrong, second);
      expect(await checkCatalogueSuccession(await memory(), files)).toMatchObject({ outcome: 'accepted' });
      expect(files).toHaveBeenCalledTimes(2);

      const store = await memory();
      const before = await store.read();
      const again = site(wrong, wrong, second);
      const result = await checkCatalogueSuccession(store, again);
      expect(result).toMatchObject({ outcome: 'failed', error: { message: expect.stringMatching(/./) } });
      expect(again).toHaveBeenCalledTimes(2);
      expect(await store.read()).toBe(before);
    }
  });

  it.each([
    ['there is no answer', () => Promise.reject(new Error('offline')), 'offline'],
    ['it is gone', async () => none, 'gone'],
    ['it is an older one', () => named(), 'older'],
    ['its schema is a later one', () => named({ number: 3, schema: 'x/v2' }), 'needs a newer version'],
    ['it is malformed', () => named({ number: 3, keys: [] }), 'malformed'],
  ])('says so, without failing and without another try, when %s', async (_, answer, why) => {
    const store = await memory();
    await checkCatalogueSuccession(store, site(await named({ number: 2 })));
    const held = await store.read();
    const files = vi.fn(answer);
    const result = await checkCatalogueSuccession(store, files);
    expect(result).toMatchObject({ outcome: 'failed', trust: held });
    expect(result).toHaveProperty('error.message', expect.stringContaining(why));
    expect(files).toHaveBeenCalledTimes(1);
    expect(await store.read()).toBe(held);
  });

  it('returns what the store holds by then when another process was faster', async () => {
    const later = await named({ number: 2 });
    const mixed = { json: later.json, signatureJson: (await named()).signatureJson };
    for (const [answer, outcome] of [
      [() => Promise.reject(new Error('offline')), 'failed'],
      [async () => mixed, 'failed'],
      [async () => none, 'nothing-new'],
    ] as const) {
      const store = await memory();
      const files = async () => {
        await store.update((trust) => (trust.succession ? trust : acceptCatalogueSuccession(trust, pins, later)));
        return answer();
      };
      const result = await checkCatalogueSuccession(store, files);
      expect(result.outcome).toBe(outcome);
      expect(result.trust.succession?.number).toBe(2);
      expect(result.trust).toBe(await store.read());
    }
  });

  it('does not fail when the new state cannot be written', async () => {
    const store = { ...(await memory()), update: () => Promise.reject(new Error('disk full')) };
    const result = await checkCatalogueSuccession(store, site(await named()));
    expect(result).toMatchObject({ outcome: 'failed', trust: { keys: pins.keys }, error: { message: 'disk full' } });
  });
});

describe('meeting a new signer', () => {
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

  it('says that a newer Appliance is needed when the statement does', async () => {
    const later = () => named({ schema: 'appliance.catalogue-succession/v2' });
    await expect(checkWithSuccession(await memory(), check(await index(501, newKey)), later)).rejects.toMatchObject({
      code: 'needs-newer-appliance',
    });
  });

  it('takes the document when this look failed and another process had the statement', async () => {
    const store = await memory();
    const pair = await named();
    const fetchStatement = async () => {
      await store.update((trust) => acceptCatalogueSuccession(trust, pins, pair));
      throw new Error('offline');
    };
    await expect(checkWithSuccession(store, check(await index(501, newKey)), fetchStatement)).resolves.toBeTruthy();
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
