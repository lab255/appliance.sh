import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { canonicaliseJson, CatalogueTransportError, CatalogueTrustError } from '@appliance.sh/sdk';
import { searchCatalogue } from '../appliance-runtime-search';
import { catalogueProblem } from './catalogue-problem';

function signer() {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const raw = Buffer.from(publicKey.export({ format: 'jwk' }).x!, 'base64url');
  const keyId = `ed25519:sha256:${createHash('sha256').update(raw).digest('hex')}`;
  return { privateKey, keyId, wire: `ed25519:${raw.toString('base64url')}` };
}
const [ours, other] = [signer(), signer()];
const policy = { keys: { [ours.keyId]: ours.wire }, generationFloor: 2 };
const now = new Date('2026-10-03T00:00:00Z');

/** Answers with a list, as it is signed, and as `change` leaves it. */
function publishes(generation: number, { by = ours, change = (json: string) => json } = {}): typeof fetch {
  const payload = {
    schema: 'appliance.catalogue-index/v1',
    generation,
    issuedAt: '2026-10-01T00:00:00Z',
    expiresAt: '2026-10-08T00:00:00Z',
    entries: [],
  };
  const digest = createHash('sha256').update(canonicaliseJson(payload)).digest();
  const sig = sign(null, Buffer.concat([Buffer.from('appliance/index\0'), digest]), by.privateKey);
  const envelope = { alg: 'ed25519', keyId: by.keyId, role: 'index', sig: sig.toString('base64url') };
  return async (url) =>
    String(url).includes('.sig?')
      ? new Response(JSON.stringify(envelope))
      : new Response(change(JSON.stringify(payload)), {
          headers: { 'X-Appliance-Catalogue-Snapshot': 'a'.repeat(64) },
        });
}
const answers = (status: number) => async () => new Response('', { status });
const breaks = (code: string) => async () => {
  throw new TypeError('fetch failed', { cause: Object.assign(new Error(), { code }) });
};

let directory: string;
beforeEach(() => (directory = fs.mkdtempSync(path.join(os.tmpdir(), 'catalogue-problem-'))));
afterEach(() => fs.rmSync(directory, { recursive: true, force: true }));
const search = (fetcher: typeof fetch, at = now) =>
  searchCatalogue('', {
    root: path.join(directory, 'runtime'),
    origin: 'https://example.test',
    fetch: fetcher,
    policy,
    now: at,
  });

describe('what is wrong with the catalogue', () => {
  const FAILURES: Array<[string, typeof fetch, string, string]> = [
    ['changed', publishes(9, { change: (json) => json.replace('9', '10') }), 'unverified', 'bad-signature'],
    ['signed by someone else', publishes(9, { by: other }), 'unverified', 'unknown-key'],
    ['older than one may be', publishes(1), 'unverified', 'generation-below-floor'],
    ['no JSON', publishes(9, { change: () => 'no' }), 'unverified', 'invalid-json'],
    ['a server in trouble', answers(503), 'unreachable', 'server-error'],
    ['no network', breaks('ENOTFOUND'), 'unreachable', 'no-answer'],
    ['refused by the server', answers(403), 'unknown', 'request-refused'],
    ['a bad certificate', breaks('DEPTH_ZERO_SELF_SIGNED_CERT'), 'unknown', 'other'],
  ];

  it.each(FAILURES)('%s', async (_, fetcher, code, reason) => {
    const error = await search(fetcher).catch((error) => error);
    expect(catalogueProblem(error)).toEqual({ code, reason });
  });

  it.each(FAILURES)('and with a saved list, that is still what it shows: %s', async (_, fetcher, code) => {
    expect(await search(publishes(8))).not.toHaveProperty('problem');
    const saved = path.join(directory, 'catalogue', 'verified-cli-index.json');
    const before = fs.readFileSync(saved, 'utf8');
    expect(await search(fetcher)).toMatchObject({ entries: [], stale: false, problem: code });
    expect(await search(fetcher, new Date('2026-10-09T00:00:00Z'))).toMatchObject({ stale: true, problem: code });
    expect(fs.readFileSync(saved, 'utf8')).toBe(before);
  });

  it('an older list than one already seen is not used', async () => {
    await search(publishes(8));
    expect(await search(publishes(7))).toMatchObject({ problem: 'unverified' });
  });

  it('is not guessed from what an error says', () => {
    for (const text of ['catalogue signature could not be verified', 'catalogue request failed (503)', 'ECONNREFUSED'])
      expect(catalogueProblem(new Error(text))).toEqual({ code: 'unknown', reason: 'other' });
    expect(catalogueProblem(new CatalogueTrustError('expired', '')).code).toBe('unknown');
    expect(catalogueProblem(new CatalogueTransportError('invalid-answer', '')).code).toBe('unknown');
  });
});
