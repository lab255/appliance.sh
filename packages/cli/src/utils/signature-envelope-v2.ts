import { createHash, createPublicKey, verify } from 'node:crypto';
import { canonicalJsonBytes } from './bundle-digest.js';

// Version 2 of the signature envelope: two signatures over the same bytes, by
// one pair of keys, and both have to be right. The reader in Rust
// (packages/signature-envelope) has the same rules and the same test files, so
// a change here needs the same change there.

const ENVELOPE = 'appliance.signature/v2';
/** The one set of algorithms this reader knows, in the order of the key id. */
const ALGS = 'ed25519+ml-dsa-65';
const MAX_DEPTH = 64;

/** What each kind of key may sign. There is no kind that may sign everything. */
const ROLES = {
  delegation: ['delegation'],
  document: ['index', 'blacklist'],
} as const;

export type KeyKind = keyof typeof ROLES;
export type RoleOf<Kind extends KeyKind> = (typeof ROLES)[Kind][number];

/** Two raw public keys that only count together. */
export interface PublicKeyPair {
  /** 32 bytes */
  ed25519: Uint8Array;
  /** 1,952 bytes */
  mlDsa65: Uint8Array;
}

export type JsonValue = null | boolean | number | string | JsonValue[] | { [name: string]: JsonValue };

/** Why a document was refused: the first of these, in this order. */
export type RefusalReason =
  | 'role-not-allowed'
  | 'key'
  | 'document-not-canonical'
  | 'envelope-not-canonical'
  | 'envelope-members'
  | 'algs'
  | 'role'
  | 'key-id'
  | 'signature-encoding'
  | 'signature';

export class SignatureEnvelopeV2Error extends Error {
  constructor(readonly reason: RefusalReason) {
    super(`Signed document refused: ${reason}`);
    this.name = 'SignatureEnvelopeV2Error';
  }
}

/**
 * Check a document against its envelope and return what it says. Throws a
 * SignatureEnvelopeV2Error if anything is wrong.
 *
 * The kind of key, the pair and the role are what the caller expects. Nothing
 * of the kind is taken from the envelope: those members are not signed.
 */
export function readSignedDocumentV2<Kind extends KeyKind>(
  kind: Kind,
  pair: PublicKeyPair,
  role: RoleOf<Kind>,
  document: Uint8Array,
  envelope: Uint8Array
): JsonValue {
  if (!Object.keys(ROLES).includes(kind) || !(ROLES[kind] as readonly string[]).includes(role))
    refuse('role-not-allowed');
  if (pair.ed25519.byteLength !== 32 || pair.mlDsa65.byteLength !== 1952 || !isPlainPoint(pair.ed25519)) refuse('key');
  const value = parseCanonical(document) ?? refuse('document-not-canonical');
  const read = parseCanonical(envelope) ?? refuse('envelope-not-canonical');

  const { value: members } = read;
  if (!hasExactly(members, ['algs', 'envelope', 'keyId', 'role', 'sigs'])) return refuse('envelope-members');
  const { sigs } = members;
  if (members.envelope !== ENVELOPE || !hasExactly(sigs, ['ed25519', 'ml-dsa-65'])) return refuse('envelope-members');
  if (members.algs !== ALGS) refuse('algs');
  if (members.role !== role) refuse('role');
  if (members.keyId !== keyId(pair)) refuse('key-id');
  const ed25519 = decodeBase64Url(sigs.ed25519, 64);
  const mlDsa65 = decodeBase64Url(sigs['ml-dsa-65'], 3309);
  if (!ed25519 || !mlDsa65) return refuse('signature-encoding');

  const signed = Buffer.concat([
    Buffer.from(`appliance/v2/${role}/${ALGS}\0`, 'utf8'),
    createHash('sha512').update(document).digest(),
  ]);
  // Always both, and one answer for both.
  const valid = [
    isPlainSignature(ed25519) && isValid(ED25519_SPKI, pair.ed25519, signed, ed25519),
    isValid(ML_DSA_65_SPKI, pair.mlDsa65, signed, mlDsa65),
  ];
  if (!valid.every(Boolean)) refuse('signature');
  return value.value;
}

function refuse(reason: RefusalReason): never {
  throw new SignatureEnvelopeV2Error(reason);
}

/**
 * Parse bytes that are exactly the canonical form (RFC 8785) of their value,
 * or return undefined. As a repeated name is kept once, it is refused as well.
 */
function parseCanonical(bytes: Uint8Array): { value: JsonValue } | undefined {
  try {
    const value = new Parser(Buffer.from(bytes).toString('utf8')).document();
    // Bytes, not text: decoding replaces what is no UTF-8.
    return canonicalJsonBytes(value).equals(bytes) ? { value } : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Reads what canonical JSON can have, and may take more: the comparison after
 * it is exact. It refuses what the comparison does not find: nesting that is
 * too deep for some reader, and half a surrogate pair as an escape.
 *
 * It reads each member name as a separate string.
 */
class Parser {
  private at = 0;

  constructor(private readonly text: string) {}

  document(): JsonValue {
    const value = this.value(0);
    if (this.at !== this.text.length) throw new SyntaxError();
    return value;
  }

  private value(depth: number): JsonValue {
    const next = this.text[this.at];
    if (next === '"') return this.string();
    if (next === '[') return this.list(']', depth, () => this.value(depth + 1));
    if (next === '{') {
      return Object.fromEntries(
        this.list('}', depth, (): [string, JsonValue] => {
          const name = this.string();
          this.expect(':');
          return [name, this.value(depth + 1)];
        })
      );
    }
    const plain = /null|true|false|-?\d+/y;
    plain.lastIndex = this.at;
    const [found] = plain.exec(this.text) ?? [];
    if (found === undefined) throw new SyntaxError();
    this.at += found.length;
    const value = JSON.parse(found) as null | boolean | number;
    if (typeof value === 'number' && !Number.isSafeInteger(value)) throw new RangeError();
    return value;
  }

  private list<Item>(end: string, depth: number, item: () => Item): Item[] {
    if (depth === MAX_DEPTH) throw new RangeError();
    const items: Item[] = [];
    this.at += 1;
    if (this.text[this.at] !== end) {
      items.push(item());
      while (this.text[this.at] === ',') {
        this.at += 1;
        items.push(item());
      }
    }
    this.expect(end);
    return items;
  }

  private string(): string {
    const start = this.at;
    this.expect('"');
    while (this.text[this.at] !== '"') {
      if (this.at >= this.text.length) throw new SyntaxError();
      this.at += this.text[this.at] === '\\' ? 2 : 1;
    }
    this.at += 1;
    const value = JSON.parse(this.text.slice(start, this.at)) as string;
    if (/\p{Surrogate}/u.test(value)) throw new SyntaxError();
    return value;
  }

  private expect(character: string): void {
    if (this.text[this.at] !== character) throw new SyntaxError();
    this.at += 1;
  }
}

function hasExactly(value: JsonValue, names: string[]): value is { [name: string]: JsonValue } {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const own = Object.keys(value);
  return own.length === names.length && names.every((name) => own.includes(name));
}

// What the libraries disagree on for Ed25519, or change between versions, is
// decided here before they are asked. The numbers are big-endian, and all of one
// length, so they compare as text.
/** p = 2^255 - 19: the coordinates are below it. */
const FIELD = '7fffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffed';
/** L: the order of the group, which S is below. */
const ORDER = '1000000000000000000000000000000014def9dea2f79cd65812631a5cf5d3ed';
/** y of the eight points of small order, which are these with either sign. */
const SMALL_ORDER = [
  '0000000000000000000000000000000000000000000000000000000000000001',
  '7fffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffec',
  '0000000000000000000000000000000000000000000000000000000000000000',
  '05fc536d880238b13933c6d305acdfd5f098eff289f4c345b027b2c28f95e826',
  '7a03ac9277fdc74ec6cc392cfa53202a0f67100d760b3cba4fd84d3d706a17c7',
];

/**
 * A key, or R, in the one way to write it, and not of small order. With a key of
 * small order, a signature can be valid for many documents.
 */
function isPlainPoint(encoded: Uint8Array): boolean {
  const point = Buffer.from(encoded);
  // The highest bit is the sign of x.
  point[31]! &= 0x7f;
  const y = point.reverse().toString('hex');
  return y < FIELD && !SMALL_ORDER.includes(y);
}

/** Exported only for its test. */
export function isPlainSignature(signature: Uint8Array): boolean {
  const s = Buffer.from(signature.subarray(32)).reverse().toString('hex');
  return isPlainPoint(signature.subarray(0, 32)) && s < ORDER;
}

/** The pair has one id, over the set, its order, and both keys with their lengths. */
function keyId(pair: PublicKeyPair): string {
  const hash = createHash('sha256').update(length(2, ALGS.length)).update(ALGS, 'utf8');
  for (const key of [pair.ed25519, pair.mlDsa65]) hash.update(length(4, key.byteLength)).update(key);
  return `pair:sha256:${hash.digest('hex')}`;
}

function length(bytes: number, value: number): Buffer {
  const buffer = Buffer.alloc(bytes);
  buffer.writeUIntBE(value, 0, bytes);
  return buffer;
}

function decodeBase64Url(text: JsonValue, size: number): Buffer | undefined {
  if (typeof text !== 'string') return undefined;
  const decoded = Buffer.from(text, 'base64url');
  // Buffer skips what it cannot read, so only the way back shows it.
  return decoded.length === size && decoded.toString('base64url') === text ? decoded : undefined;
}

// What comes before the raw key in its DER form (RFC 8410 and RFC 9881).
const ED25519_SPKI = Buffer.from('302a300506032b6570032100', 'hex');
const ML_DSA_65_SPKI = Buffer.from('308207b2300b0609608648016503040312038207a100', 'hex');

/**
 * The plain form of both algorithms, for ML-DSA with no context.
 *
 * For Ed25519 that is S*B = R + k*A with k = SHA-512(R || A || M) mod L, where R
 * is compared as it is written and nothing is multiplied by 8. So never a
 * function that checks many signatures at once.
 */
function isValid(spki: Buffer, key: Uint8Array, signed: Buffer, signature: Buffer): boolean {
  try {
    const publicKey = createPublicKey({ key: Buffer.concat([spki, key]), format: 'der', type: 'spki' });
    return verify(null, signed, publicKey, signature);
  } catch {
    return false;
  }
}
