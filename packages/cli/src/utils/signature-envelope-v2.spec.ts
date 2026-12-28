import { createHash, createPrivateKey, createPublicKey, sign, verify } from 'node:crypto';
import * as fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { keyIdForPublicKey, signEnvelope, verifyEnvelope } from './bundle-sign.js';
import { canonicalizeJson } from './bundle-digest.js';
import {
  isPlainSignature,
  readSignedDocumentV2,
  SignatureEnvelopeV2Error,
  type PublicKeyPair,
} from './signature-envelope-v2.js';

if (process.versions.bun && !('runIf' in it))
  throw new Error('In Bun these tests need the version of .github/actions/bun/install.mjs, or a newer one.');

// The reader in Rust runs the same files (packages/signature-envelope/tests).
const testdata = new URL('../../../signature-envelope/testdata/', import.meta.url);
const read = (name: string) => JSON.parse(fs.readFileSync(new URL(name, testdata), 'utf8'));

interface VectorKey {
  ed25519: string;
  'ml-dsa-65': string;
}
/** The other pairs are made from A, and have no private keys. */
type SeededPair = 'A' | 'B';
type DocumentRole = 'index' | 'blacklist';
const vectors: {
  keys: Record<string, VectorKey> & Record<SeededPair, { ed25519Seed: string; 'ml-dsa-65Seed': string }>;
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
const ed25519KeyOf = (name: SeededPair) =>
  privateKeyOf('302e020100300506032b657004220420', vectors.keys[name].ed25519Seed);
const mlDsa65KeyOf = (name: SeededPair) =>
  privateKeyOf('3034020100300b060960864801650304031204228020', vectors.keys[name]['ml-dsa-65Seed']);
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
    for (const name of ['A', 'B'] as const) {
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

// Whatever comes in, the reader answers with one of its reasons: `answer`
// throws every other error again.
describe('signature envelope version 2, with damage', { timeout: 30_000 }, () => {
  const pair = pairOf('A');
  const check = (keys: PublicKeyPair, document: Uint8Array, envelope: Uint8Array) =>
    answer(() => readSignedDocumentV2('document', keys, 'index', document, envelope));

  const ENVELOPE_REASONS = [
    'envelope-not-canonical',
    'envelope-members',
    'algs',
    'role',
    'key-id',
    'signature-encoding',
    'signature',
  ];

  it('refuses every change of one byte, and every shorter text', () => {
    const document = Buffer.from('{"a":[1,"\\n"]}');
    const envelope = envelopeFor(document, 'index');
    expect(check(pair, document, envelope)).toBe('accept');
    const next = randomBytes(1);
    const reasons = new Set<string>();
    const changed = (bytes: Buffer, at: number, bit: number) => {
      const copy = Buffer.from(bytes);
      copy[at]! ^= 1 << bit;
      return copy;
    };
    for (let at = 0; at < document.length; at += 1) {
      expect(check(pair, document.subarray(0, at), envelope), `document to ${at}`).toBe('document-not-canonical');
      for (let bit = 0; bit < 8; bit += 1) {
        const reason = check(pair, changed(document, at, bit), envelope);
        expect(['document-not-canonical', 'signature'], `document ${at}, ${bit}`).toContain(reason);
        reasons.add(`document: ${reason}`);
      }
    }
    for (let at = 0; at < envelope.length; at += 1) {
      expect(check(pair, document, envelope.subarray(0, at)), `envelope to ${at}`).toBe('envelope-not-canonical');
      const reason = check(pair, document, changed(envelope, at, next(1)[0]! % 8));
      expect(ENVELOPE_REASONS, `envelope ${at}`).toContain(reason);
      reasons.add(`envelope: ${reason}`);
    }
    // The damage went as far as each check.
    const all = ENVELOPE_REASONS.map((reason) => `envelope: ${reason}`);
    expect([...reasons].sort()).toEqual(['document: document-not-canonical', 'document: signature', ...all].sort());
  });

  it('refuses random bytes', () => {
    const next = randomBytes(2);
    const document = Buffer.from('1');
    const envelope = envelopeFor(document, 'index');
    for (let count = 0; count < 1000; count += 1) {
      const bytes = next(next(1)[0]!);
      expect(check(pair, bytes, envelope)).toBe('document-not-canonical');
      expect(check(pair, document, bytes)).toBe('envelope-not-canonical');
    }
  });

  it('refuses keys and signatures of every length', () => {
    const next = randomBytes(3);
    const document = Buffer.from('1');
    const members = JSON.parse(envelopeFor(document, 'index').toString());
    const lengths = (right: number) => [0, 1, right - 1, right, right + 1, 100_000];
    for (const [name, right] of [
      ['ed25519', 64],
      ['ml-dsa-65', 3309],
    ] as const) {
      for (const length of lengths(right)) {
        const sigs = { ...members.sigs, [name]: next(length).toString('base64url') };
        const envelope = Buffer.from(canonicalizeJson({ ...members, sigs }));
        expect(check(pair, document, envelope)).toBe(length === right ? 'signature' : 'signature-encoding');
      }
    }
    // Also with an envelope that names these keys.
    const checkKeys = (keys: PublicKeyPair) => {
      const hash = createHash('sha256').update('\0\x11ed25519+ml-dsa-65');
      for (const key of [keys.ed25519, keys.mlDsa65]) {
        const length = Buffer.alloc(4);
        length.writeUInt32BE(key.byteLength);
        hash.update(length).update(key);
      }
      const named = { ...members, keyId: `pair:sha256:${hash.digest('hex')}` };
      return check(keys, document, Buffer.from(canonicalizeJson(named)));
    };
    expect(checkKeys(pair)).toBe('accept');
    for (const length of lengths(32))
      expect(checkKeys({ ...pair, ed25519: next(length) })).toBe(length === 32 ? 'signature' : 'key');
    for (const length of lengths(1952))
      expect(checkKeys({ ...pair, mlDsa65: next(length) })).toBe(length === 1952 ? 'signature' : 'key');
    for (let count = 0; count < 200; count += 1) {
      expect(checkKeys({ ed25519: next(32), mlDsa65: next(1952) })).toBe('signature');
      expect(checkKeys({ ed25519: next(32), mlDsa65: pair.mlDsa65 })).toBe('signature');
      expect(checkKeys({ ed25519: pair.ed25519, mlDsa65: next(1952) })).toBe('signature');
    }
  });

  /** The same bytes in every run. */
  function randomBytes(seed: number) {
    let count = 0;
    return (length: number): Buffer => {
      const blocks: Buffer[] = [];
      for (let size = 0; size < length; size += 64)
        blocks.push(
          createHash('sha512')
            .update(`${seed} ${(count += 1)}`)
            .digest()
        );
      return Buffer.concat(blocks).subarray(0, length);
    };
  }
});

// What the reader is built on, with published cases. In Bun that is not the
// cryptography of Node.js. Bun takes no context for ML-DSA, and the reader never
// gives one, so the cases with a context are left out there.
describe('the algorithms of the runtime', () => {
  const hex = (text: string) => {
    const bytes = Buffer.from(text, 'hex');
    // Buffer stops at what it cannot read.
    if (bytes.toString('hex') !== text.toLowerCase()) throw new Error('This is no hex.');
    return bytes;
  };
  const ED25519 = '302a300506032b6570032100';
  const ML_DSA_65 = '308207b2300b0609608648016503040312038207a100';

  /** Every error goes on to the test: it is no answer about the signature. */
  function isValid(spki: string, message: string, signature: string, context = ''): boolean {
    const key = createPublicKey({ key: hex(spki), format: 'der', type: 'spki' });
    return verify(null, hex(message), context ? { key, context: hex(context) } : key, hex(signature));
  }

  it.each(read('rfc8032-ed25519.json').cases)('Ed25519, RFC 8032: $name', ({ key, message, signature }) => {
    expect(isValid(ED25519 + key, message, signature)).toBe(true);
    expect(isValid(ED25519 + key, `${message}00`, signature)).toBe(false);
  });

  const canRun = (context = '') => !process.versions.bun || context === '';

  for (const { tcId, reason, key, message, context, signature, valid } of read('acvp-ml-dsa-65.json').cases) {
    it.skipIf(!canRun(context))(`ML-DSA-65, ACVP ${tcId}: ${reason}`, () => {
      expect(hex(signature)).toHaveLength(3309);
      expect(isValid(ML_DSA_65 + key, message, signature, context)).toBe(valid);
    });
  }

  interface Wycheproof {
    numberOfTests: number;
    testGroups: Array<{
      publicKey: string | { pk: string };
      publicKeyDer: string;
      tests: Array<{
        tcId: number;
        comment: string;
        flags: string[];
        msg: string;
        ctx?: string;
        sig: string;
        result: 'valid' | 'invalid' | 'acceptable';
      }>;
    }>;
  }
  const wycheproof = (name: string) => {
    const file: Wycheproof = read(`wycheproof/${name}`);
    const tests = file.testGroups.flatMap(({ publicKey, publicKeyDer, tests }) => {
      const key = typeof publicKey === 'string' ? publicKey : publicKey.pk;
      return tests.map((test) => ({ ...test, key, publicKeyDer }));
    });
    expect(tests).toHaveLength(210);
    expect(file.numberOfTests).toBe(210);
    return tests;
  };

  it.each([
    ['LICENSE', '58d1e17ffe5109a7ae296caafcadfdbe6a7d176f0bc4ab01e12a689b0499d8bd'],
    ['ed25519_test.json', 'ea80ffebac085e21cb9d3e903e7fa2b448d96702da5b31f061d0b83b430b74b3'],
    ['mldsa_65_verify_test.json', '1ca235f61928421a173a171780beb00264ae9155dc33c52a11e1766cc7979034'],
  ])('%s of Wycheproof is an unchanged copy', (name, hash) => {
    const file = fs.readFileSync(new URL(`wycheproof/${name}`, testdata));
    expect(createHash('sha256').update(file).digest('hex')).toBe(hash);
  });

  it('ML-DSA-65 agrees with Wycheproof', () => {
    const tests = wycheproof('mldsa_65_verify_test.json');
    const run = tests.filter((test) => canRun(test.ctx));
    expect(run).toHaveLength(process.versions.bun ? 203 : 210);
    // Nine cases have a key of the wrong length or a context that is too long.
    // There the runtime gives an error, and only this one, instead of an answer.
    const errors = { key: 0, context: 0 };
    // For a signature of the wrong length the answer is always no. So another
    // case must not get one, or it would pass without its own fault.
    let cut = 0;
    for (const { tcId, comment, flags, key, publicKeyDer, msg, sig, ctx = '', result } of run) {
      const name = `${tcId}: ${comment}`;
      const check = () => isValid(publicKeyDer, msg, sig, ctx);
      const isCut = hex(sig).length !== 3309;
      expect(isCut, name).toBe(flags.includes('IncorrectSignatureLength'));
      if (isCut) expect(result, name).toBe('invalid');
      cut += Number(isCut);
      if (flags.includes('IncorrectPublicKeyLength')) {
        expect(result, name).toBe('invalid');
        expect(check, name).toThrow('Failed to read asymmetric key');
        errors.key += 1;
        continue;
      }
      expect(publicKeyDer, name).toBe(ML_DSA_65 + key);
      if (ctx.length > 2 * 255) {
        expect(result, name).toBe('invalid');
        expect(check, name).toThrow('context string must be at most 255 bytes');
        errors.context += 1;
        continue;
      }
      expect(check(), name).toBe(result === 'valid');
    }
    expect(cut).toBe(3);
    expect(errors).toEqual({ key: 4, context: process.versions.bun ? 0 : 5 });
  });

  // The file leaves 29 cases open. Eight have a key of small order, which the
  // reader refuses before it asks, as the runtimes do not agree there. The
  // others have a key of mixed order, and every runtime accepts them.
  it('Ed25519 agrees with Wycheproof', () => {
    const open = { small: 0, mixed: 0 };
    let cut = 0;
    for (const { tcId, comment, flags, key, msg, sig, result } of wycheproof('ed25519_test.json')) {
      const name = `${tcId}: ${comment}`;
      const pair = { ed25519: hex(key), mlDsa65: pairOf('A').mlDsa65 };
      const refused = answer(() => readSignedDocumentV2('document', pair, 'index', hex('31'), hex('')));
      if (flags.includes('SmallOrderPublicKey')) {
        expect([result, refused], name).toEqual(['acceptable', 'key']);
        open.small += 1;
        continue;
      }
      expect(refused, name).toBe('envelope-not-canonical');
      if (result === 'acceptable') open.mixed += 1;
      if (hex(sig).length !== 64) {
        expect(result, name).toBe('invalid');
        cut += 1;
      }
      expect(isValid(ED25519 + key, msg, sig), name).toBe(result !== 'invalid');
    }
    expect(open).toEqual({ small: 8, mixed: 21 });
    expect(cut).toBe(12);
  });

  // The library is not asked here. Each half is tested with another half that is
  // in order, so that nothing else can refuse it.
  it('the reader itself refuses the unusual R and S of Wycheproof, and no other', () => {
    const FIELD = BigInt(2) ** BigInt(255) - BigInt(19);
    const ORDER = BigInt(2) ** BigInt(252) + BigInt('27742317777372353535851937790883648493');
    const number = (bytes: Buffer) => BigInt(`0x${Buffer.from(bytes).reverse().toString('hex')}`);
    const small: string[] = read('small-order-keys.json');
    const plainR = Buffer.from(pairOf('A').ed25519);
    const plainS = Buffer.alloc(32);
    const refused = { r: [] as number[], s: [] as number[] };
    let whole = 0;
    for (const { tcId, sig, result } of wycheproof('ed25519_test.json')) {
      const signature = hex(sig);
      // Another length does not get this far.
      if (signature.length !== 64) {
        expect(result).toBe('invalid');
        continue;
      }
      whole += 1;
      const [r, s] = [signature.subarray(0, 32), signature.subarray(32)];
      const isUnusualR = number(r) % BigInt(2) ** BigInt(255) >= FIELD || small.includes(r.toString('hex'));
      const isUnusualS = number(s) >= ORDER;
      expect(isPlainSignature(Buffer.concat([r, plainS])), `R of ${tcId}`).toBe(!isUnusualR);
      expect(isPlainSignature(Buffer.concat([plainR, s])), `S of ${tcId}`).toBe(!isUnusualS);
      expect(isPlainSignature(signature), `${tcId}`).toBe(!isUnusualR && !isUnusualS);
      if (result === 'valid') expect([isUnusualR, isUnusualS], `${tcId}`).toEqual([false, false]);
      if (isUnusualR) refused.r.push(tcId);
      if (isUnusualS) refused.s.push(tcId);
    }
    expect(whole).toBe(198);
    // The test in Rust takes the same list.
    const { r, s } = read('unusual-ed25519-signatures.json');
    expect(refused).toEqual({ r, s });
  });
});
