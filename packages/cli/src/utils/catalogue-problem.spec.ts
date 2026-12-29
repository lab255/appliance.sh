import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { canonicaliseJson, CatalogueTransportError, CatalogueTrustError } from '@appliance.sh/sdk';
import { installBundle } from '../appliance-runtime-install';
import { searchCatalogue } from '../appliance-runtime-search';
import { catalogueProblem } from './catalogue-problem';
import { loadBlacklist } from '../appliance-runtime-install';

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
function publishes(
  generation: number,
  { by = ours, change = (json: string) => json, issuedAt = '2026-10-01T00:00:00Z', role = 'index' } = {}
): typeof fetch {
  const payload = {
    schema: role === 'index' ? 'appliance.catalogue-index/v1' : `appliance.${role}/v1`,
    generation,
    issuedAt,
    expiresAt: '2026-10-08T00:00:00Z',
    entries: [],
  };
  const digest = createHash('sha256').update(canonicaliseJson(payload)).digest();
  const sig = sign(null, Buffer.concat([Buffer.from(`appliance/${role}\0`), digest]), by.privateKey);
  const envelope = { alg: 'ed25519', keyId: by.keyId, role, sig: sig.toString('base64url') };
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

/** Answers `calls` requests like the first of them, the next like the second, and so on. */
const then = (first: typeof fetch, calls: number, second: typeof fetch): typeof fetch => {
  let n = 0;
  return (...request) => (n++ % (calls + 1) < calls ? first : second)(...request);
};
const changed = publishes(9, { change: (json) => json.replace('9', '10') });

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
    ['changed', changed, 'unverified', 'bad-signature'],
    ['changed, and then a server in trouble', then(changed, 2, answers(503)), 'unverified', 'bad-signature'],
    ['valid for too long', publishes(9, { issuedAt: '2026-09-01T00:00:00Z' }), 'unverified', 'invalid-validity'],
    ['from later than this clock', publishes(9, { issuedAt: '2026-10-05T00:00:00Z' }), 'unknown', 'not-yet-valid'],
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

  it.each(FAILURES)(
    'and installs from the saved list only if none came that was refused: %s',
    async (_, fetcher, code, reason) => {
      await search(publishes(8));
      const url = 'https://example.test/journal.zip';
      const install = installBundle(url, {
        root: path.join(directory, 'runtime'),
        catalogueOrigin: 'https://example.test',
        fetcher: async (...request) => (request[0].toString() === url ? new Response('an app') : fetcher(...request)),
        policy,
        now,
      });
      const error = await install.catch((error) => error);
      // With the saved list it goes on, and stops at what is no bundle.
      if (code === 'unverified') expect(catalogueProblem(error)).toEqual({ code, reason });
      else expect(error.message).toMatch(/zip/i);
    }
  );

  it('says when the list came, not when the saved one was looked at again', async () => {
    expect(await search(publishes(8))).toMatchObject({ fetchedAt: now.toISOString() });
    const later = new Date('2026-10-05T00:00:00Z');
    expect(await search(answers(503), later)).toMatchObject({
      fetchedAt: now.toISOString(),
      verifiedAt: later.toISOString(),
    });
    // The one that the app of before saved says so itself, or it is not known.
    const file = path.join(directory, 'catalogue', 'verified-cli-index.json');
    const native = path.join(directory, 'catalogue', 'verified-pair.json');
    const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
    fs.rmSync(file);
    fs.writeFileSync(native, JSON.stringify({ ...saved, fetchedAt: '2026-10-02T00:00:00Z' }));
    expect(await search(answers(503), later)).toMatchObject({ fetchedAt: '2026-10-02T00:00:00Z' });
    fs.writeFileSync(native, JSON.stringify(saved));
    expect(await search(answers(503), later)).not.toHaveProperty('fetchedAt');
  });

  it('an older list than one already seen is not used', async () => {
    await search(publishes(8));
    expect(await search(publishes(7))).toMatchObject({ problem: 'unverified' });
  });

  const blocks = { role: 'blacklist' };
  const altered = publishes(9, { ...blocks, change: (json) => json.replace('9', '10') });
  it.each<[string, typeof fetch, string, string]>([
    ['changed', altered, 'unverified', 'bad-signature'],
    ['changed, and then a server in trouble', then(altered, 2, answers(503)), 'unverified', 'bad-signature'],
    ['signed by someone else', publishes(9, { ...blocks, by: other }), 'unverified', 'unknown-key'],
    ['older than one may be', publishes(1, blocks), 'unverified', 'generation-below-floor'],
    ['older than the saved one', publishes(7, blocks), 'unverified', 'generation-below-floor'],
    ['from later than this clock', publishes(9, { ...blocks, issuedAt: '2026-10-05T00:00:00Z' }), 'unknown', ''],
    ['a server in trouble', answers(503), 'unreachable', ''],
    ['no network', breaks('ENOTFOUND'), 'unreachable', ''],
    ['refused by the server', answers(403), 'unknown', ''],
  ])('a block list that was refused stops an install, and nothing else: %s', async (_, fetcher, code, reason) => {
    const load = (fetcher: typeof fetch, at: Date, use: { networkInstall: boolean; preOpen?: boolean }) =>
      loadBlacklist({
        root: path.join(directory, 'runtime'),
        catalogueOrigin: 'https://example.test',
        fetcher,
        policy,
        now: at,
        ...use,
      });
    const later = new Date('2026-10-03T07:00:00Z');
    await load(publishes(8, blocks), now, { networkInstall: true });
    const saved = path.join(directory, 'catalogue', 'verified-blacklist.json');
    const before = fs.readFileSync(saved, 'utf8');
    const kept = { payload: { generation: 8 } };
    const install = load(fetcher, later, { networkInstall: true });
    if (code === 'unverified') expect(catalogueProblem(await install.catch((e) => e))).toEqual({ code, reason });
    else expect(await install).toMatchObject(kept);
    // To open what is installed, or install from a file, the saved one still does.
    expect(await load(fetcher, later, { networkInstall: false, preOpen: true })).toMatchObject(kept);
    expect(await load(fetcher, later, { networkInstall: false })).toMatchObject(kept);
    // Nothing new is installed with one that has expired.
    const expired = new Date('2026-10-08T00:00:01Z');
    const late = await load(fetcher, expired, { networkInstall: true }).catch((error) => error);
    if (code === 'unverified') expect(catalogueProblem(late)).toEqual({ code, reason });
    else
      expect(late.message).toMatch(
        /list of blocked apps has expired.* Check the internet connection and the computer's clock/
      );
    expect(await load(fetcher, expired, { networkInstall: false, preOpen: true })).toMatchObject(kept);
    expect(await load(fetcher, expired, { networkInstall: false })).toMatchObject(kept);
    expect(fs.readFileSync(saved, 'utf8')).toBe(before);
  });

  it('is not guessed from what an error says', () => {
    for (const text of ['catalogue signature could not be verified', 'catalogue request failed (503)', 'ECONNREFUSED'])
      expect(catalogueProblem(new Error(text))).toEqual({ code: 'unknown', reason: 'other' });
    expect(catalogueProblem(new CatalogueTrustError('expired', '')).code).toBe('unknown');
    expect(catalogueProblem(new CatalogueTransportError('invalid-answer', '')).code).toBe('unknown');
  });

  it('is unknown for a code that has no place here', () => {
    for (const code of ['from-later', 'toString']) {
      expect(catalogueProblem(new CatalogueTrustError(code as 'expired', ''))).toEqual({
        code: 'unknown',
        reason: 'other',
      });
      expect(catalogueProblem(new CatalogueTransportError(code as 'no-answer', ''))).toEqual({
        code: 'unknown',
        reason: 'other',
      });
    }
  });
});
