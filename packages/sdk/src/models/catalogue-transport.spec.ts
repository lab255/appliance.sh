import { expect, it, vi } from 'vitest';
import { CatalogueTransportError, fetchCataloguePair } from './catalogue-transport';
import { catalogueCutoverFloor, CatalogueTrustError, CATALOGUE_INDEX_MAX_BYTES } from './catalogue-trust';

const snapshot = 'a'.repeat(64);
const latest = () => new Response('{}\n', { headers: { 'X-Appliance-Catalogue-Snapshot': snapshot } });

it.each(['missing', 'mismatch'])('retries a complete latest pair exactly once on %s', async (failure) => {
  const fetcher = vi.fn(async () => latest());
  if (failure === 'missing')
    fetcher.mockResolvedValueOnce(latest()).mockResolvedValueOnce(new Response('', { status: 404 }));
  const verify = vi.fn(async () => 'verified');
  if (failure === 'mismatch') verify.mockRejectedValueOnce(new CatalogueTrustError('bad-signature', 'race'));
  await expect(
    fetchCataloguePair({ origin: 'https://example.test', role: 'index', fetch: fetcher, verify })
  ).resolves.toMatchObject({ verified: 'verified' });
  expect(fetcher).toHaveBeenCalledTimes(4);
  expect(fetcher.mock.calls[0]).toEqual(fetcher.mock.calls[2]);
});

it('keeps a failed check as the answer when the second try gets none, or another one', async () => {
  const refusal = new CatalogueTrustError('bad-signature', 'changed');
  const down = async () => new Response('', { status: 503 });
  const gone = async () => {
    throw new TypeError('fetch failed', { cause: Object.assign(new Error(), { code: 'ENOTFOUND' }) });
  };
  for (const second of [down, gone, async () => new Response('{}')]) {
    const fetcher = vi.fn(second).mockResolvedValueOnce(latest()).mockResolvedValueOnce(latest());
    const verify = vi.fn().mockRejectedValue(refusal);
    await expect(
      fetchCataloguePair({ origin: 'https://example.test', role: 'index', fetch: fetcher, verify })
    ).rejects.toBe(refusal);
    expect(fetcher).toHaveBeenCalledTimes(3);
  }
  const verify = vi.fn().mockRejectedValueOnce(refusal).mockRejectedValue(new CatalogueTrustError('expired', 'old'));
  await expect(
    fetchCataloguePair({ origin: 'https://example.test', role: 'index', fetch: async () => latest(), verify })
  ).rejects.toBe(refusal);
});

it('rejects untrusted snapshot links and malformed IDs without fetching them', async () => {
  for (const headers of [
    { 'X-Appliance-Catalogue-Snapshot': '../evil' },
    {
      'X-Appliance-Catalogue-Snapshot': snapshot,
      Link: `<https://evil.test/catalogue/index.json.sig?snapshot=${snapshot}>`,
    },
  ]) {
    const fetcher = vi.fn(async () => new Response('{}', { headers }));
    await expect(
      fetchCataloguePair({ origin: 'https://example.test', role: 'index', fetch: fetcher, verify: async () => true })
    ).rejects.toThrow('Invalid catalogue');
    expect(fetcher).toHaveBeenCalledTimes(1);
  }
});

it('bounds streamed bytes before calling the verifier', async () => {
  const verify = vi.fn();
  const fetcher = vi.fn(
    async () =>
      new Response(new Uint8Array(CATALOGUE_INDEX_MAX_BYTES + 1), {
        headers: { 'X-Appliance-Catalogue-Snapshot': snapshot },
      })
  );
  await expect(
    fetchCataloguePair({ origin: 'https://example.test', role: 'index', fetch: fetcher, verify })
  ).rejects.toMatchObject({ code: 'oversize' });
  expect(verify).not.toHaveBeenCalled();
});

it('computes cutover above the reviewed legacy maximum and refuses unsafe inventory', () => {
  expect(catalogueCutoverFloor(1)).toBe(2);
  expect(catalogueCutoverFloor(202610030001)).toBe(202610030002);
  for (const value of [0, -1, NaN, 1.5, Number.MAX_SAFE_INTEGER]) expect(() => catalogueCutoverFloor(value)).toThrow();
});

it.each([
  '</_next/x.js>; rel=preload',
  '</_next/x.js>; title="preload, </catalogue/index.json.sig?snapshot=wrong>"; rel=preload',
  String.raw`</_next/x.js>; title="escaped \" quote, </catalogue/index.json.sig?snapshot=wrong>"; rel=preload`,
  '<https://other.test/unrelated>; rel=preload',
])('ignores unrelated platform links: %s', async (platformLink) => {
  const link = `${platformLink}, </catalogue/index.json.sig?snapshot=${snapshot}>; rel="signature", </_next/y.js>; rel=preload`;
  const fetcher = vi.fn(
    async () => new Response('{}', { headers: { 'X-Appliance-Catalogue-Snapshot': snapshot, Link: link } })
  );
  await expect(
    fetchCataloguePair({ origin: 'https://example.test', role: 'index', fetch: fetcher, verify: async () => true })
  ).resolves.toMatchObject({ verified: true });
  expect(fetcher.mock.calls).toHaveLength(2);
});

it.each([
  `https://evil.test/catalogue/index.json.sig?snapshot=${snapshot}`,
  '/catalogue/index.json.sig?snapshot=wrong',
  `/catalogue/index.json.sig?snapshot=${snapshot}#fragment`,
])('rejects a wrong signature target alongside unrelated and valid links: %s', async (target) => {
  const fetcher = vi.fn(
    async () =>
      new Response('{}', {
        headers: {
          'X-Appliance-Catalogue-Snapshot': snapshot,
          Link: `</_next/x.js>; rel=preload, </catalogue/index.json.sig?snapshot=${snapshot}>; rel="signature", <${target}>; rel="signature"`,
        },
      })
  );
  await expect(
    fetchCataloguePair({ origin: 'https://example.test', role: 'index', fetch: fetcher, verify: async () => true })
  ).rejects.toThrow('Invalid catalogue signature link');
  expect(fetcher).toHaveBeenCalledTimes(1);
});

const coded = (code: string) => Object.assign(new Error('it broke'), { code });
const get = (fetcher: () => Promise<Response>) =>
  fetchCataloguePair({ origin: 'https://example.test', role: 'index', fetch: fetcher, verify: async () => true }).then(
    () => undefined,
    (error) => error
  );

it('says that nobody answered only for codes that mean it, with the words as they were', async () => {
  const cause = coded('ENOTFOUND');
  for (const failure of [new TypeError('fetch failed', { cause }), coded('ConnectionRefused')]) {
    const error = await get(() => Promise.reject(failure));
    expect(error).toBeInstanceOf(CatalogueTransportError);
    expect(error).toMatchObject({ code: 'no-answer', message: failure.message, cause: failure.cause ?? failure });
  }
  // A bad certificate, a redirect, or something unheard of is not that, whatever it says.
  for (const failure of [
    new TypeError('fetch failed', { cause: coded('DEPTH_ZERO_SELF_SIGNED_CERT') }),
    new TypeError('fetch failed', { cause: new Error('unexpected redirect') }),
    coded('UnexpectedRedirect'),
    new Error('ECONNREFUSED'),
  ])
    expect(await get(() => Promise.reject(failure))).toBe(failure);
});

it('says so too when the answer breaks off', async () => {
  const body = () =>
    new ReadableStream({ pull: (it) => it.error(new TypeError('terminated', { cause: coded('UND_ERR_SOCKET') })) });
  const headers = { 'X-Appliance-Catalogue-Snapshot': snapshot };
  expect(await get(async () => new Response(body(), { headers }))).toMatchObject({
    code: 'no-answer',
    message: 'terminated',
  });
});

it.each([
  [500, 'server-error'],
  [503, 'server-error'],
  [403, 'request-refused'],
  [404, 'request-refused'],
])('tells a server in trouble from one that refuses: %s', async (status, code) => {
  const error = await get(async () => new Response('', { status }));
  expect(error).toMatchObject({ code, message: `catalogue request failed (${status})` });
  // Also for the signature. The first 404 there is tried again.
  const fetcher = vi.fn(async () => latest());
  for (let n = 0; n < 2; n++)
    fetcher.mockResolvedValueOnce(latest()).mockResolvedValueOnce(new Response('', { status }));
  expect(await get(fetcher)).toMatchObject({ code });
});

it('knows an answer that is no catalogue', async () => {
  expect(await get(async () => new Response('<html>Log in to this network'))).toMatchObject({ code: 'invalid-answer' });
});
