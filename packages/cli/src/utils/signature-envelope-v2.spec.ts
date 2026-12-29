import { createHash, createPrivateKey, createPublicKey, sign, verify } from 'node:crypto';
import * as fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { keyIdForPublicKey, signEnvelope, verifyEnvelope } from './bundle-sign.js';
import { canonicalizeJson } from './bundle-digest.js';
import { readSignedDocumentV2, SignatureEnvelopeV2Error, type PublicKeyPair } from './signature-envelope-v2.js';

// The reader in Rust runs the same files (packages/signature-envelope/tests).
const testdata = new URL('../../../signature-envelope/testdata/', import.meta.url);
const read = (name: string) => JSON.parse(fs.readFileSync(new URL(name, testdata), 'utf8'));

interface VectorKey {
  ed25519: string;
  'ml-dsa-65': string;
  ed25519Seed: string;
  'ml-dsa-65Seed': string;
}
type DocumentRole = 'index' | 'blacklist';
const vectors: {
  keys: Record<string, VectorKey>;
  preimage: { role: DocumentRole; payloadText: string; signingInputHex: string; ed25519SignatureHex: string };
  cases: Array<{
    name: string;
    expect: 'accept' | 'refuse';
    expectedRole: DocumentRole;
    key: string;
    payloadText: string;
    envelopeText: string;
  }>;
} = read('vectors.json');
const reasons: Record<string, string> = read('reasons.json');

const pairOf = (name: string): PublicKeyPair => ({
  ed25519: Buffer.from(vectors.keys[name]!.ed25519, 'base64url'),
  mlDsa65: Buffer.from(vectors.keys[name]!['ml-dsa-65'], 'base64url'),
});

/** 'accept', or why not. */
function answer(check: () => unknown): string {
  try {
    check();
    return 'accept';
  } catch (error) {
    if (error instanceof SignatureEnvelopeV2Error) return error.reason;
    throw error;
  }
}

// Test keys, from the published seeds.
const privateKeyOf = (prefix: string, seed: string) =>
  createPrivateKey({ key: Buffer.from(prefix + seed, 'hex'), format: 'der', type: 'pkcs8' });
const ed25519KeyOf = (name: string) =>
  privateKeyOf('302e020100300506032b657004220420', vectors.keys[name]!.ed25519Seed);
const mlDsa65KeyOf = (name: string) =>
  privateKeyOf('3034020100300b060960864801650304031204228020', vectors.keys[name]!['ml-dsa-65Seed']);
const keyId = JSON.parse(vectors.cases[0]!.envelopeText).keyId as string;

/** An envelope by pair A that is right for these bytes, whatever they are. */
function envelopeFor(document: Uint8Array, role: string): Buffer {
  const algs = 'ed25519+ml-dsa-65';
  const signed = Buffer.concat([
    Buffer.from(`appliance/v2/${role}/${algs}\0`),
    createHash('sha512').update(document).digest(),
  ]);
  const sigs = {
    ed25519: sign(null, signed, ed25519KeyOf('A')).toString('base64url'),
    'ml-dsa-65': sign(null, signed, mlDsa65KeyOf('A')).toString('base64url'),
  };
  return Buffer.from(canonicalizeJson({ envelope: 'appliance.signature/v2', algs, keyId, role, sigs }));
}

describe('signature envelope version 2', () => {
  it.each(vectors.cases)('$expect: $name', (vector) => {
    const document = Buffer.from(vector.payloadText, 'utf8');
    const envelope = Buffer.from(vector.envelopeText, 'utf8');
    const check = () => readSignedDocumentV2('document', pairOf(vector.key), vector.expectedRole, document, envelope);
    expect(answer(check)).toBe(vector.expect === 'accept' ? 'accept' : reasons[vector.name]);
    if (vector.expect === 'accept') expect(canonicalizeJson(check())).toBe(vector.payloadText);
  });

  it('has a reason for every refused vector', () => {
    const refused = vectors.cases.filter((vector) => vector.expect === 'refuse').map((vector) => vector.name);
    expect(vectors.cases).toHaveLength(56);
    expect(Object.keys(reasons).sort()).toEqual(refused.sort());
  });

  it('makes the keys and the signed bytes of the vectors', () => {
    for (const name of ['A', 'B']) {
      const { ed25519, mlDsa65 } = pairOf(name);
      const der = { format: 'der', type: 'spki' } as const;
      expect(createPublicKey(ed25519KeyOf(name)).export(der).subarray(-32)).toEqual(Buffer.from(ed25519));
      expect(createPublicKey(mlDsa65KeyOf(name)).export(der).subarray(-1952)).toEqual(Buffer.from(mlDsa65));
    }
    const { preimage } = vectors;
    const { sigs } = JSON.parse(envelopeFor(Buffer.from(preimage.payloadText), preimage.role).toString());
    expect(Buffer.from(sigs.ed25519, 'base64url').toString('hex')).toBe(preimage.ed25519SignatureHex);
  });

  // Every one is signed over exactly its bytes, so only the form can refuse it.
  it.each(read('canonical.json') as Array<{ name: string; bytes: string; canonical: boolean }>)(
    'reads a document only in its canonical form: $name',
    ({ bytes, canonical }) => {
      const document = Buffer.from(bytes, 'hex');
      const check = () =>
        readSignedDocumentV2('document', pairOf('A'), 'index', document, envelopeFor(document, 'index'));
      expect(answer(check)).toBe(canonical ? 'accept' : 'document-not-canonical');
      if (canonical) expect(canonicalizeJson(check())).toBe(document.toString());
    }
  );

  it('refuses nesting without end', () => {
    const document = Buffer.from('['.repeat(1_000_000) + ']'.repeat(1_000_000));
    const envelope = envelopeFor(document, 'index');
    expect(answer(() => readSignedDocumentV2('document', pairOf('A'), 'index', document, envelope))).toBe(
      'document-not-canonical'
    );
  });

  it('reads an envelope only in its canonical form', () => {
    const document = Buffer.from('1');
    const envelope = envelopeFor(document, 'index');
    const check = (bytes: Buffer) =>
      answer(() => readSignedDocumentV2('document', pairOf('A'), 'index', document, bytes));
    expect(check(envelope)).toBe('accept');
    expect(check(Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), envelope]))).toBe('envelope-not-canonical');
    expect(check(Buffer.concat([envelope, Buffer.from('\n')]))).toBe('envelope-not-canonical');
    for (const other of ['null', '[]', '"text"', '{}']) expect(check(Buffer.from(other))).toBe('envelope-members');
    const members = JSON.parse(envelope.toString());
    const changed = (change: object) => check(Buffer.from(canonicalizeJson({ ...members, ...change })));
    expect(changed({ envelope: 'appliance.signature/v3' })).toBe('envelope-members');
    expect(changed({ sigs: [] })).toBe('envelope-members');
    expect(changed({ algs: 1 })).toBe('algs');
    expect(changed({ sigs: { ...members.sigs, ed25519: null } })).toBe('signature-encoding');
    // The last character has bits that say nothing. They have to be zero.
    const last = String.fromCharCode(members.sigs.ed25519.charCodeAt(85) + 1);
    expect(changed({ sigs: { ...members.sigs, ed25519: members.sigs.ed25519.slice(0, 85) + last } })).toBe(
      'signature-encoding'
    );
  });

  it('lets a kind of key sign only what it is for', () => {
    const document = Buffer.from('{"a":1}');
    const check = (kind: string, role: string) =>
      answer(() =>
        readSignedDocumentV2(kind as never, pairOf('A'), role as never, document, envelopeFor(document, role))
      );
    expect(check('delegation', 'delegation')).toBe('accept');
    expect(check('document', 'index')).toBe('accept');
    expect(check('document', 'blacklist')).toBe('accept');
    for (const [kind, role] of [
      ['delegation', 'index'],
      ['delegation', 'blacklist'],
      ['document', 'delegation'],
      ['document', 'bundle'],
      ['document', ''],
      ['other', 'index'],
      ['constructor', 'index'],
    ] as const) {
      expect(check(kind, role)).toBe('role-not-allowed');
    }
  });

  it('takes only a whole pair of keys', () => {
    const { ed25519, mlDsa65 } = pairOf('A');
    const document = Buffer.from('1');
    const envelope = envelopeFor(document, 'index');
    const check = (pair: PublicKeyPair) =>
      answer(() => readSignedDocumentV2('document', pair, 'index', document, envelope));
    expect(check({ ed25519: ed25519.subarray(1), mlDsa65 })).toBe('key');
    expect(check({ ed25519, mlDsa65: new Uint8Array() })).toBe('key');
    expect(check({ ed25519: pairOf('B').ed25519, mlDsa65 })).toBe('key-id');
    expect(check({ ed25519, mlDsa65: pairOf('B').mlDsa65 })).toBe('key-id');
  });

  it.each(read('small-order-keys.json') as string[])('refuses the Ed25519 key of small order %s', (key) => {
    const pair = { ed25519: Buffer.from(key, 'hex'), mlDsa65: pairOf('A').mlDsa65 };
    expect(answer(() => readSignedDocumentV2('document', pair, 'index', Buffer.from('1'), Buffer.from('')))).toBe(
      'key'
    );
  });

  it('is not read as version 1, nor version 1 as this', () => {
    const privateKey = ed25519KeyOf('A');
    const { ed25519 } = pairOf('A');
    const one = signEnvelope(1, 'index', { privateKey, keyId: keyIdForPublicKey(ed25519) });
    const document = Buffer.from('1');
    const two = JSON.parse(envelopeFor(document, 'index').toString());
    expect(verifyEnvelope(1, 'index', one, createPublicKey(privateKey))).toBe(true);
    expect(() => verifyEnvelope(1, 'index', two, createPublicKey(privateKey))).toThrow('missing or unknown fields');
    const envelope = Buffer.from(canonicalizeJson(one));
    expect(answer(() => readSignedDocumentV2('document', pairOf('A'), 'index', document, envelope))).toBe(
      'envelope-members'
    );
  });

  // To make the file again: WRITE_TESTDATA=1. The reader in Rust reads it.
  it.runIf(process.env.WRITE_TESTDATA)('writes an envelope for the reader in Rust', () => {
    const document = '{"made":"by the test in Node","text":"caf\u00e9 \u{10000}"}';
    const envelope = envelopeFor(Buffer.from(document), 'index').toString();
    const file = fileURLToPath(new URL('made-in-node.json', testdata));
    fs.writeFileSync(file, `${JSON.stringify({ role: 'index', document, envelope }, null, 2)}\n`);
  });

  it('reads an envelope that was made in Rust', () => {
    const { role, document, envelope } = read('made-in-rust.json');
    const value = readSignedDocumentV2('document', pairOf('A'), role, Buffer.from(document), Buffer.from(envelope));
    expect(value).toEqual(JSON.parse(document));
  });
});

// What the reader is built on, with the vectors of the standards.
describe('the algorithms in Node.js', () => {
  const hex = (text: string) => Buffer.from(text, 'hex');
  const publicKeyOf = (prefix: string, key: string) =>
    createPublicKey({ key: hex(prefix + key), format: 'der', type: 'spki' });

  it.each(read('rfc8032-ed25519.json').cases)('Ed25519, RFC 8032: $name', ({ key, message, signature }) => {
    const publicKey = publicKeyOf('302a300506032b6570032100', key);
    expect(verify(null, hex(message), publicKey, hex(signature))).toBe(true);
    expect(verify(null, hex(`${message}00`), publicKey, hex(signature))).toBe(false);
  });

  // Bun takes no context, and the reader never gives one.
  it.skipIf(process.versions.bun).each(read('acvp-ml-dsa-65.json').cases)('ML-DSA-65, ACVP $tcId: $reason', (test) => {
    const key = publicKeyOf('308207b2300b0609608648016503040312038207a100', test.key);
    expect(verify(null, hex(test.message), { key, context: hex(test.context) }, hex(test.signature))).toBe(test.valid);
  });
});
