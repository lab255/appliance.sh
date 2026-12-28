import { describe, it, expect, afterEach, vi } from 'vitest';
import { signRequest, verifySignedRequest, computeContentDigest } from './index';

const TEST_CREDENTIALS = {
  keyId: 'ak_test-key',
  secret: 'sk_test-secret-value-1234567890',
};

const TEST_HOST = 'api.test.local';

describe('computeContentDigest', () => {
  it('should produce consistent sha-256 digest', async () => {
    const body = '{"name":"test"}';
    const digest1 = await computeContentDigest(body);
    const digest2 = await computeContentDigest(body);
    expect(digest1).toBe(digest2);
    expect(digest1).toMatch(/^sha-256=:.+:$/);
  });

  it('should produce different digests for different bodies', async () => {
    const digest1 = await computeContentDigest('{"a":1}');
    const digest2 = await computeContentDigest('{"a":2}');
    expect(digest1).not.toBe(digest2);
  });
});

describe('signRequest', () => {
  it('should produce signature and signature-input headers for GET', async () => {
    const result = await signRequest(TEST_CREDENTIALS, {
      method: 'GET',
      url: `http://${TEST_HOST}/api/v1/test`,
      headers: { 'content-type': 'application/json' },
    });

    expect(result).toHaveProperty('signature');
    expect(result).toHaveProperty('signature-input');
    expect(result).not.toHaveProperty('content-digest');
  });

  it('should include content-digest for POST with body', async () => {
    const body = JSON.stringify({ name: 'test' });
    const result = await signRequest(TEST_CREDENTIALS, {
      method: 'POST',
      url: `http://${TEST_HOST}/api/v1/test`,
      headers: { 'content-type': 'application/json' },
      body,
    });

    expect(result).toHaveProperty('signature');
    expect(result).toHaveProperty('signature-input');
    expect(result).toHaveProperty('content-digest');
    expect(result['content-digest']).toMatch(/^sha-256=:.+:$/);
  });

  it('should include keyId in signature-input', async () => {
    const result = await signRequest(TEST_CREDENTIALS, {
      method: 'GET',
      url: `http://${TEST_HOST}/api/v1/test`,
      headers: {},
    });

    expect(result['signature-input']).toContain(`keyid="${TEST_CREDENTIALS.keyId}"`);
  });

  it('should include hmac-sha256 algorithm in signature-input', async () => {
    const result = await signRequest(TEST_CREDENTIALS, {
      method: 'GET',
      url: `http://${TEST_HOST}/api/v1/test`,
      headers: {},
    });

    expect(result['signature-input']).toContain('alg="hmac-sha256"');
  });
});

describe('verifySignedRequest', () => {
  it('should verify a valid signed GET request', async () => {
    const url = `http://${TEST_HOST}/api/v1/test`;
    const headers: Record<string, string> = {
      'content-type': 'application/json',
    };

    const sigHeaders = await signRequest(TEST_CREDENTIALS, {
      method: 'GET',
      url,
      headers,
    });

    const result = await verifySignedRequest(
      {
        method: 'GET',
        url,
        headers: { ...headers, ...sigHeaders, host: TEST_HOST },
      },
      async (keyId) => {
        if (keyId === TEST_CREDENTIALS.keyId) {
          return { secret: TEST_CREDENTIALS.secret };
        }
        return null;
      }
    );

    expect(result.verified).toBe(true);
    expect(result.keyId).toBe(TEST_CREDENTIALS.keyId);
  });

  it('should verify a valid signed POST request with body', async () => {
    const url = `http://${TEST_HOST}/api/v1/test`;
    const body = JSON.stringify({ name: 'test' });
    const headers: Record<string, string> = {
      'content-type': 'application/json',
    };

    const sigHeaders = await signRequest(TEST_CREDENTIALS, {
      method: 'POST',
      url,
      headers,
      body,
    });

    const result = await verifySignedRequest(
      {
        method: 'POST',
        url,
        headers: { ...headers, ...sigHeaders, host: TEST_HOST },
      },
      async (keyId) => {
        if (keyId === TEST_CREDENTIALS.keyId) {
          return { secret: TEST_CREDENTIALS.secret };
        }
        return null;
      }
    );

    expect(result.verified).toBe(true);
  });

  it('should reject request signed with wrong secret', async () => {
    const url = `http://${TEST_HOST}/api/v1/test`;
    const headers: Record<string, string> = {
      'content-type': 'application/json',
    };

    const sigHeaders = await signRequest(TEST_CREDENTIALS, {
      method: 'GET',
      url,
      headers,
    });

    const result = await verifySignedRequest(
      {
        method: 'GET',
        url,
        headers: { ...headers, ...sigHeaders, host: TEST_HOST },
      },
      async () => ({ secret: 'wrong-secret' })
    );

    expect(result.verified).toBe(false);
  });

  it('should reject when key lookup returns null', async () => {
    const url = `http://${TEST_HOST}/api/v1/test`;
    const headers: Record<string, string> = {};

    const sigHeaders = await signRequest(TEST_CREDENTIALS, {
      method: 'GET',
      url,
      headers,
    });

    const result = await verifySignedRequest(
      {
        method: 'GET',
        url,
        headers: { ...headers, ...sigHeaders, host: TEST_HOST },
      },
      async () => null
    );

    expect(result.verified).toBe(false);
  });
});

describe('verifySignedRequest failure causes', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  const url = `http://${TEST_HOST}/api/v1/test`;

  async function signedHeaders(): Promise<Record<string, string>> {
    const sigHeaders = await signRequest(TEST_CREDENTIALS, { method: 'GET', url, headers: {} });
    return { ...sigHeaders, host: TEST_HOST };
  }

  const lookupReal = async (keyId: string) =>
    keyId === TEST_CREDENTIALS.keyId ? { secret: TEST_CREDENTIALS.secret } : null;

  it('classifies a key-store miss as unknown_key', async () => {
    const headers = await signedHeaders();
    const result = await verifySignedRequest({ method: 'GET', url, headers }, async () => null);
    expect(result.verified).toBe(false);
    expect(result.cause).toBe('unknown_key');
  });

  it('classifies a wrong secret as signature_mismatch', async () => {
    const headers = await signedHeaders();
    const result = await verifySignedRequest({ method: 'GET', url, headers }, async () => ({
      secret: 'wrong-secret',
    }));
    expect(result.verified).toBe(false);
    expect(result.cause).toBe('signature_mismatch');
  });

  it('classifies a stale created timestamp as clock_skew', async () => {
    // Sign 10 minutes in the "past" (beyond maxAge 300s + tolerance):
    // the verifier throws ExpiredError('Signature is too old'). On a
    // local appliance this shape is guest-clock skew, not replay.
    vi.useFakeTimers();
    vi.setSystemTime(Date.now() - 10 * 60 * 1000);
    const headers = await signedHeaders();
    vi.useRealTimers();

    const result = await verifySignedRequest({ method: 'GET', url, headers }, lookupReal);
    expect(result.verified).toBe(false);
    expect(result.cause).toBe('clock_skew');
  });

  it('classifies a future-dated created timestamp as clock_skew', async () => {
    // Host clock ahead of the verifier — the historical microVM 401.
    vi.useFakeTimers();
    vi.setSystemTime(Date.now() + 10 * 60 * 1000);
    const headers = await signedHeaders();
    vi.useRealTimers();

    const result = await verifySignedRequest({ method: 'GET', url, headers }, lookupReal);
    expect(result.verified).toBe(false);
    expect(result.cause).toBe('clock_skew');
  });

  it('classifies corrupted signature bytes as malformed_signature', async () => {
    const headers = await signedHeaders();
    // Not a structured-field byte sequence -> MalformedSignatureError.
    headers['signature'] = 'sig1=notbytes';
    const result = await verifySignedRequest({ method: 'GET', url, headers }, lookupReal);
    expect(result.verified).toBe(false);
    expect(result.cause).toBe('malformed_signature');
  });

  it('classifies a signature-input without its signature as malformed_signature', async () => {
    const headers = await signedHeaders();
    delete headers['signature'];
    const result = await verifySignedRequest({ method: 'GET', url, headers }, lookupReal);
    expect(result.verified).toBe(false);
    expect(result.cause).toBe('malformed_signature');
  });

  it('carries no cause on success', async () => {
    const headers = await signedHeaders();
    const result = await verifySignedRequest({ method: 'GET', url, headers }, lookupReal);
    expect(result.verified).toBe(true);
    expect(result.cause).toBeUndefined();
  });
});

describe('the form of a signature', () => {
  const url = 'http://localhost:3000/api/v1/projects';
  const other = { keyId: 'ak_other', secret: 'sk_other-secret' };
  const secrets: Record<string, string> = {
    [TEST_CREDENTIALS.keyId]: TEST_CREDENTIALS.secret,
    [other.keyId]: other.secret,
  };
  const lookup = async (keyId: string) => (secrets[keyId] ? { id: keyId, secret: secrets[keyId]! } : null);

  const signed = async (credentials = TEST_CREDENTIALS, body?: string) => ({
    ...(body ? { 'content-type': 'application/json' } : {}),
    ...(await signRequest(credentials, {
      method: body ? 'POST' : 'GET',
      url,
      headers: { 'content-type': 'application/json' },
      body,
    })),
  });
  const check = (headers: Record<string, string | string[]>, hasBody = false) =>
    verifySignedRequest({ method: hasBody ? 'POST' : 'GET', url, headers, hasBody }, lookup);
  const relabel = (value: string, label: string) => value.replace(/^[^=]+=/, `${label}=`);
  /** Sign with the test key over any `signature-input` text. */
  const signOver = async (fields: string, params: string) => {
    const { createHmac } = await import('node:crypto');
    const values: Record<string, string> = {
      '@method': 'GET',
      '@path': '/api/v1/projects',
      '@authority': 'localhost:3000',
    };
    const lines = [...fields.matchAll(/"([^"]+)"[^ ]*/g)].map((m) => `${m[0]}: ${values[m[1]!] ?? ''}`);
    const base = [...lines, `"@signature-params": (${fields})${params}`].join('\n');
    const bytes = createHmac('sha256', TEST_CREDENTIALS.secret).update(base).digest('base64');
    return { signature: `sig=:${bytes}:`, 'signature-input': `sig=(${fields})${params}` };
  };
  const FIELDS = '"@method" "@path" "@authority"';
  const now = () => Math.floor(Date.now() / 1000);
  const params = () => `;keyid="${TEST_CREDENTIALS.keyId}";alg="hmac-sha256";created=${now()}`;

  it('returns the stored key that verified the signature', async () => {
    const result = await check(await signed(other));
    expect(result).toMatchObject({ verified: true, keyId: other.keyId, key: { id: other.keyId } });
  });

  it('accepts a hand-written signature in the same form', async () => {
    expect((await check(await signOver(FIELDS, params()))).verified).toBe(true);
    expect((await check(await signOver(FIELDS, `${params()};expires=${now() + 60};nonce="n1"`))).verified).toBe(true);
  });

  it('accepts exactly one signature', async () => {
    const [a, b] = [await signed(), await signed(other)];
    for (const [first, second] of [
      [a, b],
      [b, a],
      [a, a],
    ] as const) {
      for (const labels of [
        ['sig1', 'sig2'],
        ['sig', 'sig'],
      ] as const) {
        const list = (name: 'signature' | 'signature-input') => [
          relabel(first[name]!, labels[0]),
          relabel(second[name]!, labels[1]),
        ];
        const joined = {
          signature: list('signature').join(', '),
          'signature-input': list('signature-input').join(', '),
        };
        const repeated = { signature: list('signature'), 'signature-input': list('signature-input') };
        expect(await check(joined)).toMatchObject({ verified: false, cause: 'malformed_signature' });
        expect(await check(repeated)).toMatchObject({ verified: false, cause: 'malformed_signature' });
      }
    }
    expect(await check({ ...a, Signature: b.signature! })).toMatchObject({ cause: 'malformed_signature' });
  });

  it('needs the same label in both headers', async () => {
    const headers = await signed();
    headers['signature'] = relabel(headers['signature']!, 'other');
    expect(await check(headers)).toMatchObject({ verified: false, cause: 'malformed_signature' });
  });

  it('accepts each parameter once and only in its own type', async () => {
    for (const text of [
      `;keyid="${other.keyId}"${params()}`,
      `${params()};keyid="${other.keyId}"`,
      `${params()};alg="hmac-sha256"`,
      `${params()};created=${now()}`,
      `${params()};expires=${now() + 60};expires=${now() + 90}`,
      `${params()};expires="later"`,
      `${params()};expires=1.5`,
      `;keyid=1;alg="hmac-sha256";created=${now()}`,
      `;keyid="";alg="hmac-sha256";created=${now()}`,
      `;alg="hmac-sha256";created=${now()}`,
      `;keyid="${TEST_CREDENTIALS.keyId}";created=${now()}`,
      `;keyid="${TEST_CREDENTIALS.keyId}";alg="rsa-v1_5-sha256";created=${now()}`,
      `;keyid="${TEST_CREDENTIALS.keyId}";alg="hmac-sha256"`,
    ]) {
      expect(await check(await signOver(FIELDS, text)), text).toMatchObject({
        verified: false,
        cause: 'malformed_signature',
      });
    }
  });

  it('needs method, path and authority, each once and without parameters', async () => {
    for (const fields of [
      '',
      '"@method" "@path"',
      '"@method" "@authority"',
      '"@path" "@authority"',
      '"@method" "@path" "@path" "@authority"',
      '"@method";req "@path" "@authority"',
      `"@method" "@path" "@authority" "x-note";keyid="${other.keyId}"`,
    ]) {
      expect(await check(await signOver(fields, params())), fields).toMatchObject({
        verified: false,
        cause: 'malformed_signature',
      });
    }
  });

  it('keeps the time limits', async () => {
    const at = (created: number, more = '') =>
      signOver(FIELDS, `;keyid="${TEST_CREDENTIALS.keyId}";alg="hmac-sha256";created=${created}${more}`);
    expect((await check(await at(now() - 250))).verified).toBe(true);
    expect(await check(await at(now() - 330))).toMatchObject({ verified: false, cause: 'clock_skew' });
    expect(await check(await at(now() + 60))).toMatchObject({ verified: false, cause: 'clock_skew' });
    expect(await check(await at(now() - 60, `;expires=${now() - 30}`))).toMatchObject({ cause: 'clock_skew' });
  });

  it('needs a signed content digest when there is a body', async () => {
    expect((await check(await signed(TEST_CREDENTIALS, '{}'), true)).verified).toBe(true);
    const { signature, 'signature-input': input } = await signOver(FIELDS, params());
    const headers = { signature, 'signature-input': input, 'content-digest': await computeContentDigest('{}') };
    expect(await check(headers, true)).toMatchObject({ verified: false, cause: 'malformed_signature' });
  });
});
