// Explicit `/index.js` so Node's native ESM resolver accepts the deep
// import at runtime (it rejects directory imports); bundlers are happy
// either way. Types come from the umbrella entry.
import { signMessage, verifyMessage } from 'http-message-signatures/lib/httpbis/index.js';
// The error classes are dependency-free (plain Error subclasses), so —
// like the httpbis deep import above — pulling them in keeps the
// Node-only `algorithm` module out of browser bundles.
import {
  ExpiredError,
  MalformedSignatureError,
  UnacceptableSignatureError,
  UnknownKeyError,
  UnsupportedAlgorithmError,
} from 'http-message-signatures/lib/errors/index.js';
import type { SigningKey, VerifyingKey } from 'http-message-signatures';

// Universal (Node 18+/browser) HMAC-SHA256 signer/verifier using the
// Web Crypto API. We deep-import only the httpbis submodule so the
// package's `algorithm` module (which requires Node `crypto` +
// `constants`) never enters the module graph in a browser bundle.

export interface SigningCredentials {
  keyId: string;
  secret: string;
}

export interface SignRequestInput {
  method: string;
  url: string;
  headers: Record<string, string>;
  body?: string;
}

export interface VerifyRequestInput {
  method: string;
  url: string;
  headers: Record<string, string | string[]>;
  /** The request has a body, so its `content-digest` must be signed too. */
  hasBody?: boolean;
}

export type KeyLookup<K extends { secret: string } = { secret: string }> = (keyId: string) => Promise<K | null>;

/**
 * Why a signed request was rejected — machine-readable so clients can
 * pick the right recovery (re-mint on `unknown_key`, clock sync on
 * `clock_skew`, "don't mint again" on everything else) instead of
 * pattern-matching opaque 401 text. The first four are produced by the
 * server middleware before signature verification; the rest by
 * `verifySignedRequest`.
 */
export type AuthFailureCause =
  | 'missing_signature'
  | 'missing_digest'
  | 'digest_mismatch'
  | 'invalid_host'
  | 'unknown_key'
  | 'clock_skew'
  | 'malformed_signature'
  | 'signature_mismatch';

export interface VerifyResult<K extends { secret: string } = { secret: string }> {
  verified: boolean;
  /** Id of the key that verified the signature. */
  keyId?: string;
  /** What `keyLookup` returned for that key. */
  key?: K;
  error?: string;
  /** Machine-readable failure classification; absent when verified
   *  (or when the failure defies classification). */
  cause?: AuthFailureCause;
}

const FIELDS_WITH_BODY = ['@method', '@path', '@authority', 'content-type', 'content-digest'];
const FIELDS_WITHOUT_BODY = ['@method', '@path', '@authority'];

function subtle(): SubtleCrypto {
  const c = globalThis.crypto;
  if (!c?.subtle) {
    throw new Error('Web Crypto API not available. Requires Node 18+ or a modern browser.');
  }
  return c.subtle;
}

function toBase64(bytes: Uint8Array): string {
  let binary = '';
  for (let i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i]);
  if (typeof btoa !== 'undefined') return btoa(binary);
  // Node fallback — Buffer is available in Node but not typed here.
  return (
    globalThis as unknown as { Buffer: { from(x: string, enc: string): { toString(e: string): string } } }
  ).Buffer.from(binary, 'binary').toString('base64');
}

function asBytes(data: Uint8Array | ArrayBuffer | string): Uint8Array {
  if (typeof data === 'string') return new TextEncoder().encode(data);
  if (data instanceof Uint8Array) return data;
  return new Uint8Array(data);
}

// http-message-signatures types the signer return as `Buffer` and
// formats the Signature header via `.toString('base64')`. In Node
// that's a real Buffer; in the browser we return a Uint8Array with
// a shadow `toString` so `.toString('base64')` still yields valid
// base64 instead of Uint8Array.prototype.toString's comma-joined
// decimal bytes.
function bufferLike(bytes: Uint8Array): Uint8Array {
  const maybeBuffer = (globalThis as unknown as { Buffer?: { from(b: Uint8Array): Uint8Array } }).Buffer;
  if (maybeBuffer) return maybeBuffer.from(bytes);
  const wrapped = new Uint8Array(bytes);
  Object.defineProperty(wrapped, 'toString', {
    value: function (encoding?: string) {
      if (encoding === 'base64') return toBase64(bytes);
      return Array.prototype.join.call(bytes, ',');
    },
    writable: true,
    configurable: true,
  });
  return wrapped;
}

export async function computeContentDigest(body: string): Promise<string> {
  const hash = await subtle().digest('SHA-256', new TextEncoder().encode(body));
  return `sha-256=:${toBase64(new Uint8Array(hash))}:`;
}

async function importHmacKey(secret: string, usages: KeyUsage[]): Promise<CryptoKey> {
  return subtle().importKey('raw', new TextEncoder().encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, usages);
}

async function hmacSign(secret: string, data: Uint8Array): Promise<Uint8Array> {
  const key = await importHmacKey(secret, ['sign']);
  // `as BufferSource` covers TS 5.7's new Uint8Array<ArrayBufferLike>
  // vs ArrayBufferView<ArrayBuffer> friction — runtime types match.
  const sig = await subtle().sign('HMAC', key, data as BufferSource);
  return new Uint8Array(sig);
}

async function hmacVerify(secret: string, data: Uint8Array, signature: Uint8Array): Promise<boolean> {
  const key = await importHmacKey(secret, ['verify']);
  return subtle().verify('HMAC', key, signature as BufferSource, data as BufferSource);
}

export async function signRequest(
  credentials: SigningCredentials,
  request: SignRequestInput
): Promise<Record<string, string>> {
  const hasBody = !!request.body;
  const fields = hasBody ? FIELDS_WITH_BODY : FIELDS_WITHOUT_BODY;

  const headers: Record<string, string> = { ...request.headers };
  if (hasBody) {
    headers['content-digest'] = await computeContentDigest(request.body!);
  }

  // Upstream types the signer's data/return as Buffer, but the runtime
  // only uses the Uint8Array surface. Cast so this module stays usable
  // in the browser where Buffer isn't available.
  const signer = {
    id: credentials.keyId,
    alg: 'hmac-sha256',
    sign: async (data: Uint8Array) => {
      const bytes = await hmacSign(credentials.secret, asBytes(data));
      return bufferLike(bytes);
    },
  } as unknown as SigningKey;

  const signed = await signMessage(
    {
      key: signer,
      fields,
      params: ['keyid', 'alg', 'created', 'expires'],
    },
    { method: request.method, url: request.url, headers }
  );

  const result: Record<string, string> = {};
  if (hasBody && headers['content-digest']) {
    result['content-digest'] = headers['content-digest'];
  }
  if (signed.headers['Signature']) {
    result['signature'] = signed.headers['Signature'] as string;
  }
  if (signed.headers['Signature-Input']) {
    result['signature-input'] = signed.headers['Signature-Input'] as string;
  }
  return result;
}

/**
 * Map a `verifyMessage` rejection to a cause. ExpiredError covers both
 * "too old" (created outside maxAge/notAfter — on a local appliance
 * that's guest-clock skew, not replay) and "expired"; the other
 * VerificationError subclasses are all structural problems with the
 * signature material. Unclassified errors get no cause so callers fall
 * back to their cause-less behavior.
 */
function classifyVerifyError(err: unknown): AuthFailureCause | undefined {
  if (err instanceof ExpiredError) return 'clock_skew';
  if (err instanceof UnknownKeyError) return 'unknown_key';
  if (
    err instanceof MalformedSignatureError ||
    err instanceof UnacceptableSignatureError ||
    err instanceof UnsupportedAlgorithmError
  ) {
    return 'malformed_signature';
  }
  // Thrown (as a plain Error) when only one of signature /
  // signature-input is present.
  if (err instanceof Error && err.message.includes('Incomplete signature headers')) return 'malformed_signature';
  return undefined;
}

const MEMBER_NAME = '[a-z*][a-z0-9_.*-]*';
const SIGNATURE_INPUT = new RegExp(
  `^(${MEMBER_NAME})=\\(("[^"\\\\;]+"(?: "[^"\\\\;]+")*)\\)((?:;[a-z]+=(?:"[^"\\\\]*"|[0-9]{1,15}))+)$`
);
const SIGNATURE = new RegExp(`^(${MEMBER_NAME})=:[A-Za-z0-9+/]+={0,2}:$`);

/** The value of a header that must occur exactly once, whatever the case of its name. */
function singleHeader(headers: VerifyRequestInput['headers'], name: string): string {
  const values = Object.entries(headers).flatMap(([key, value]) => (key.toLowerCase() === name ? value : []));
  if (values.length === 0) throw new MalformedSignatureError(`Missing ${name} header`);
  if (values.length > 1) throw new MalformedSignatureError(`Repeated ${name} header`);
  return values[0]!;
}

/**
 * Read the one signature of a request, in the form `signRequest` writes
 * it: one label, plain component names and each parameter once. Every
 * decision about the caller is made from this one signature, so a
 * request with several, or with anything ambiguous, is refused.
 */
function readSignature(request: VerifyRequestInput): { keyId: string } {
  const signature = SIGNATURE.exec(singleHeader(request.headers, 'signature').trim());
  const input = SIGNATURE_INPUT.exec(singleHeader(request.headers, 'signature-input').trim());
  if (!signature || !input) throw new MalformedSignatureError('Malformed signature headers');
  if (signature[1] !== input[1]) throw new MalformedSignatureError('Signature labels do not match');

  const fields = input[2]!.split(' ').map((field) => field.slice(1, -1));
  if (new Set(fields).size !== fields.length) throw new MalformedSignatureError('Repeated signed field');
  if (request.hasBody && !fields.includes('content-digest')) {
    throw new UnacceptableSignatureError('The content digest is not signed');
  }

  const params = new Map<string, string>();
  for (const [, name, value] of input[3]!.matchAll(/;([a-z]+)=("[^"]*"|[0-9]+)/g)) {
    if (params.has(name!)) throw new MalformedSignatureError('Repeated signature parameter');
    params.set(name!, value!);
  }
  if (params.get('alg') !== '"hmac-sha256"') throw new UnsupportedAlgorithmError('Unsupported key algorithm');
  for (const name of ['created', 'expires']) {
    if (params.get(name)?.startsWith('"')) throw new MalformedSignatureError(`Malformed ${name} parameter`);
  }
  const keyId = /^"([^"]+)"$/.exec(params.get('keyid') ?? '')?.[1];
  if (!keyId) throw new MalformedSignatureError('Missing key id');
  return { keyId };
}

export async function verifySignedRequest<K extends { secret: string }>(
  request: VerifyRequestInput,
  keyLookup: KeyLookup<K>
): Promise<VerifyResult<K>> {
  try {
    const { keyId } = readSignature(request);
    const key = await keyLookup(keyId);
    if (!key) throw new UnknownKeyError('Unknown key');

    const result = await verifyMessage(
      {
        // The key is settled above, before the library runs: it can only
        // confirm this one, never choose another.
        keyLookup: async (params): Promise<VerifyingKey | null> => {
          if (params.keyid !== keyId) return null;
          const verifier = async (data: Uint8Array, signature: Uint8Array) =>
            hmacVerify(key.secret, asBytes(data), asBytes(signature));
          return {
            id: keyId,
            algs: ['hmac-sha256'],
            verify: verifier,
          } as unknown as VerifyingKey;
        },
        requiredFields: ['@method', '@path', '@authority'],
        requiredParams: ['keyid', 'alg', 'created'],
        maxAge: 300,
        // Clock-skew slack between the signing client (the host) and the
        // verifying server (a microVM guest). The guest clock can lag the
        // host by several seconds and is not NTP-synced, so 1s was far too
        // tight: a host-signed `created` lands in the guest's "future" and
        // EVERY signature is rejected as too-old/future-dated — surfacing
        // as an opaque 401, independent of the key. maxAge (300s) stays the
        // real replay bound; this only absorbs reasonable skew. The complete
        // fix is syncing the guest clock to the host (tracked separately).
        tolerance: 15,
      },
      { method: request.method, url: request.url, headers: request.headers }
    );

    if (result === true) return { verified: true, keyId, key };
    return { verified: false, error: 'Signature verification failed', cause: 'signature_mismatch' };
  } catch (err) {
    return {
      verified: false,
      error: err instanceof Error ? err.message : String(err),
      cause: classifyVerifyError(err),
    };
  }
}
