import { createHash, generateKeyPairSync, sign, type KeyObject } from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  acceptCatalogueSuccession,
  canonicaliseJson,
  catalogueTrustPolicy,
  rememberCatalogueDocument,
  rememberNeedsNewer,
  verifyCatalogueBlacklistPair,
  verifyCatalogueIndexV2Pair,
  type CataloguePins,
  type CatalogueRole,
  type CatalogueTrust,
} from '@appliance.sh/sdk';
import { loadBlacklist } from '../appliance-runtime-install';
import { loadCatalogueIndex } from './catalogue-index';
import { catalogueTrustFile, catalogueTrustStore } from './catalogue-trust-store';

interface Key {
  privateKey: KeyObject;
  keyId: string;
  publicKey: string;
}
function testKey(): Key {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const raw = Buffer.from(publicKey.export({ format: 'jwk' }).x!, 'base64url');
  return {
    privateKey,
    keyId: `ed25519:sha256:${createHash('sha256').update(raw).digest('hex')}`,
    publicKey: `ed25519:${raw.toString('base64url')}`,
  };
}
const pub = ({ keyId, publicKey }: Key) => ({ keyId, publicKey });
function signed(payload: object, role: string, key: Key) {
  const digest = createHash('sha256').update(canonicaliseJson(payload)).digest();
  const sig = sign(null, Buffer.concat([Buffer.from(`appliance/${role}\0`), digest]), key.privateKey);
  const envelope = { alg: 'ed25519', keyId: key.keyId, role, sig: sig.toString('base64url') };
  // A statement has only one form.
  const json = role === 'succession' ? `${canonicaliseJson(payload)}\n` : JSON.stringify(payload);
  return { json, signatureJson: JSON.stringify(envelope) };
}

const NOW = new Date('2026-10-03T00:00:00Z');
const dates = { issuedAt: '2026-10-01T00:00:00Z', expiresAt: '2026-10-08T00:00:00Z' };
const indexV1 = (generation: number, key: Key) =>
  signed({ schema: 'appliance.catalogue-index/v1', generation, ...dates, entries: [] }, 'index', key);
const indexV2 = (generation: number, key: Key, catalogue = 'appliance') =>
  signed({ schema: 'appliance.catalogue-index/v2', catalogue, generation, ...dates, entries: [] }, 'index', key);
const blacklist = (generation: number, key: Key) =>
  signed(
    { schema: 'appliance.blacklist/v1', generation, ...dates, entries: [{ appId: 'bad', reason: 'malware' }] },
    'blacklist',
    key
  );

let home: string;
let root: string;
let key: Key;
let successionKey: Key;
let pins: CataloguePins;
beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'catalogue-trust-'));
  root = path.join(home, 'runtime');
  key = testKey();
  successionKey = testKey();
  pins = {
    keys: { [key.keyId]: key.publicKey },
    generationFloor: 2,
    successionKey: pub(successionKey),
    successionNumber: 0,
  };
});
afterEach(() => fs.rmSync(home, { recursive: true, force: true }));

const store = (catalogue = 'appliance', use = pins) => catalogueTrustStore(root, catalogue, use);
async function save(trust: CatalogueTrust, role: CatalogueRole, pair: ReturnType<typeof signed>) {
  const options = {
    envelopeBytes: Buffer.from(pair.signatureJson),
    policy: catalogueTrustPolicy(trust, pins, role, NOW),
    now: NOW,
  };
  const verified =
    role === 'index'
      ? await verifyCatalogueIndexV2Pair({ catalogue: trust.catalogue, indexBytes: Buffer.from(pair.json), ...options })
      : await verifyCatalogueBlacklistPair({ blacklistBytes: Buffer.from(pair.json), ...options });
  return rememberCatalogueDocument(trust, pins, role, pair, verified);
}

/** The files 1.68 has, made by the code that makes them. */
async function saveAs168(indexGeneration: number, blacklistGeneration: number, signer = key, now = NOW) {
  const policy = { keys: { [signer.keyId]: signer.publicKey }, generationFloor: 2 };
  const fetcher = async (url: string | URL | Request) => {
    const pair = String(url).includes('/index.json')
      ? indexV1(indexGeneration, signer)
      : blacklist(blacklistGeneration, signer);
    return String(url).includes('.sig?')
      ? new Response(pair.signatureJson)
      : new Response(pair.json, { headers: { 'X-Appliance-Catalogue-Snapshot': 'a'.repeat(64) } });
  };
  const origin = 'https://example.test';
  await loadCatalogueIndex({ root, origin, fetch: fetcher, policy, now });
  await loadBlacklist({ root, catalogueOrigin: origin, fetcher, policy, now, networkInstall: true });
}
const files = () =>
  Object.fromEntries(
    fs
      .readdirSync(path.join(home, 'catalogue'))
      .sort()
      .map((name) => [name, fs.readFileSync(path.join(home, 'catalogue', name), 'utf8')])
  );

describe('the trust state of a catalogue', () => {
  it('is kept for each catalogue apart, and read back as it was written', async () => {
    const root1 = await store().update((trust) => save(trust, 'index', indexV2(8, key)));
    const child = await store('ada-example').update(async (trust) =>
      rememberNeedsNewer(await save(trust, 'index', indexV2(3, key, 'ada-example')))
    );
    expect(await store().read()).toEqual(root1);
    expect(await store('ada-example').read()).toEqual(child);
    expect(Object.keys(files())).toEqual(['trust-ada-example.json', 'trust-appliance.json']);
    if (process.platform !== 'win32') {
      expect(fs.statSync(catalogueTrustFile(root, 'appliance')).mode & 0o777).toBe(0o600);
    }
  });

  it.each(['../x', '..', 'a/b', 'a\\b', 'A1', 'local', 'v2', '', 'a.b'])('has no file for %j', (id) => {
    expect(() => catalogueTrustStore(root, id, pins)).toThrow('Not a catalogue id');
  });

  it('loses no change when several are made at once', async () => {
    const change = (role: CatalogueRole, pair: ReturnType<typeof signed>) =>
      store().update((trust) => save(trust, role, pair));
    await Promise.all([
      change('index', indexV2(8, key)),
      change('blacklist', blacklist(9, key)),
      store().update((trust) => rememberNeedsNewer(trust)),
    ]);
    expect(await store().read()).toMatchObject({
      highestGeneration: { index: 8, blacklist: 9 },
      saved: { index: { keyId: key.keyId }, blacklist: { keyId: key.keyId } },
    });
  });

  it('writes nothing when nothing changes, or when a change fails', async () => {
    await store().update((trust) => trust);
    await expect(store().update(() => Promise.reject(new Error('refused')))).rejects.toThrow('refused');
    expect(fs.existsSync(path.join(home, 'catalogue'))).toBe(false);
  });

  it('is not guessed when the file is damaged', async () => {
    await store().update(rememberNeedsNewer);
    fs.writeFileSync(catalogueTrustFile(root, 'appliance'), '{"schema":');
    await expect(store().read()).rejects.toThrow('not valid JSON');
    fs.writeFileSync(catalogueTrustFile(root, 'appliance'), '{}');
    await expect(store().read()).rejects.toMatchObject({ code: 'invalid-schema' });
  });
});

describe('coming from 1.68', () => {
  it('carries over the generations and the block list', async () => {
    await saveAs168(8, 9);
    const trust = await store().read();
    expect(trust).toMatchObject({ highestGeneration: { index: 8, blacklist: 9 }, maxSeenWallClock: NOW.toISOString() });
    expect(JSON.parse(trust.saved.blacklist!.json).entries).toEqual([{ appId: 'bad', reason: 'malware' }]);
    // There is no saved index of the new format to carry over.
    expect(trust.saved.index).toBeUndefined();
    await expect(save(trust, 'index', indexV2(7, key))).rejects.toMatchObject({ code: 'generation-below-floor' });
    await expect(save(trust, 'index', indexV2(8, key))).resolves.toBeTruthy();
  });

  it('counts the desktop file too, and only for this catalogue', async () => {
    await saveAs168(8, 9);
    const { json, signatureJson } = indexV1(12, key);
    fs.writeFileSync(
      path.join(home, 'catalogue', 'verified-pair.json'),
      JSON.stringify({
        indexJson: json,
        signatureJson,
        fetchedAt: NOW.toISOString(),
        highestGeneration: 12,
        maxSeenWallClock: NOW.toISOString(),
      })
    );
    expect((await store().read()).highestGeneration.index).toBe(12);
    expect((await store('ada-example').read()).highestGeneration).toEqual({ index: 2, blacklist: 2 });
  });

  it('leaves the files of 1.68 as they are, and 1.68 goes on from them', async () => {
    await saveAs168(8, 9);
    const before = files();
    await store().update((trust) => save(trust, 'index', indexV2(20, key)));
    await store().update((trust) => save(trust, 'blacklist', blacklist(21, key)));
    const { 'trust-appliance.json': own, ...after } = files();
    expect(own).toBeTruthy();
    expect(after).toEqual(before);
    // Back on 1.68, which moves on by itself (the block list after six hours), and forward again.
    await saveAs168(30, 31, key, new Date(NOW.getTime() + 7 * 3_600_000));
    expect(await store().read()).toMatchObject({
      highestGeneration: { index: 30, blacklist: 31 },
      saved: { blacklist: { json: blacklist(31, key).json }, index: { json: indexV2(20, key).json } },
    });
  });

  it('believes nothing there that a pinned key did not sign', async () => {
    await saveAs168(8, 9, testKey());
    expect(await store().read()).toMatchObject({ highestGeneration: { index: 2, blacklist: 2 }, saved: {} });
    fs.writeFileSync(path.join(home, 'catalogue', 'verified-cli-index.json'), '{');
    await expect(store().read()).resolves.toBeTruthy();
  });

  it('believes nothing there after a succession, however high it is', async () => {
    await saveAs168(Number.MAX_SAFE_INTEGER, Number.MAX_SAFE_INTEGER);
    const next = testKey();
    const statement = signed(
      {
        schema: 'appliance.catalogue-succession/v1',
        catalogue: 'appliance',
        number: 1,
        issuedAt: dates.issuedAt,
        keys: [pub(next)],
        generationFloor: 500,
      },
      'succession',
      successionKey
    );
    await store().update((trust) => acceptCatalogueSuccession(trust, pins, statement));
    const trust = await store().read();
    expect(trust).toMatchObject({
      keys: { [next.keyId]: next.publicKey },
      highestGeneration: { index: 500, blacklist: 500 },
      saved: {},
    });
    await expect(save(trust, 'index', indexV2(501, next))).resolves.toBeTruthy();
  });
});
