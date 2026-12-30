// Checks scripts/rights.mjs, by which the package is only made if each program in
// it has exactly the rights it should have. It signs small programs of its own, for
// this computer only:
//
//   node --test app/rights.test.mjs

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { copyFileSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { checkRights, programsIn, readSignature, rightsIn } from '../scripts/rights.mjs';

const folder = realpathSync(mkdtempSync(join(tmpdir(), 'appliance-rights-')));
after(() => rmSync(folder, { recursive: true, force: true }));
const apart = realpathSync(mkdtempSync(join(tmpdir(), 'appliance-rights-parts-')));
after(() => rmSync(apart, { recursive: true, force: true }));

const run = (command, ...args) => execFileSync(command, args, { stdio: ['ignore', 'pipe', 'pipe'] });
writeFileSync(join(apart, 'main.c'), 'int main(void) { return 0; }\n');
run('cc', join(apart, 'main.c'), '-o', join(apart, 'program'));
const JIT = 'com.apple.security.cs.allow-jit';
const DYLD = 'com.apple.security.cs.allow-dyld-environment-variables';
const make = (name, rights = {}, ...options) => {
  const file = join(folder, name);
  const list = join(apart, 'rights.plist');
  copyFileSync(join(apart, 'program'), file);
  writeFileSync(list, JSON.stringify(rights));
  run('plutil', '-convert', 'xml1', list);
  const its = Object.keys(rights).length ? ['--entitlements', list] : [];
  run('codesign', '--force', '--sign', '-', ...(options.length ? options : ['--options', 'runtime']), ...its, file);
  return readSignature(file);
};
const none = make('none');
const one = make('one', { [JIT]: true });
const many = make('many', Object.fromEntries(Array.from({ length: 9 }, (_, i) => [`${DYLD}.${i}`, true])));
const nothing = Buffer.alloc(0);

test('the rights of a program are read, in both forms', () => {
  assert.deepEqual(rightsIn(none), []);
  assert.deepEqual(rightsIn(one), [JIT]);
  assert.equal(rightsIn(many).length, 9);
  // One as large as Node, for which codesign prints megabytes.
  assert.ok(readSignature(process.execPath).about.length > 2 ** 20);
});

test('rights that could not be read are not taken for none', () => {
  assert.throws(() => rightsIn({ ...one, xml: nothing }), /as XML can’t be read/);
  assert.throws(() => rightsIn({ ...one, der: nothing }), /as DER can’t be read/);
  assert.throws(() => rightsIn({ ...one, xml: nothing, der: nothing }), /can’t be read/);
  assert.throws(() => rightsIn({ about: '', xml: nothing, der: nothing }), /hardened runtime/);
  const about = none.about.replace(/^\s+-\d+=.*\n/gm, '');
  assert.throws(() => rightsIn({ about, xml: nothing, der: nothing }), /its signature can’t be read/);
  assert.throws(() => readSignature(join(apart, 'main.c')), /codesign/);
});

test('the two forms say the same, and only that a right is on', () => {
  assert.throws(() => rightsIn({ ...one, xml: many.xml }), /as XML, but/);
  assert.throws(() => rightsIn({ ...one, der: many.der }), /as XML, but/);
  assert.throws(() => rightsIn({ ...none, xml: one.xml }), /as XML are not signed/);
  assert.throws(() => rightsIn({ ...none, der: one.der }), /as DER are not signed/);
  assert.throws(() => rightsIn({ ...one, der: one.der.subarray(0, -1) }), /not only on/);
  assert.throws(() => rightsIn(make('off', { [JIT]: false })), /not only on/);
  assert.throws(() => rightsIn(make('list', { 'keychain-access-groups': ['example'] })), /not only on/);
});

test('a program without the hardened runtime is refused', () => {
  assert.throws(() => rightsIn(make('soft', {}, '--timestamp=none')), /hardened runtime/);
});

test('a folder has exactly the programs and rights that are given', () => {
  for (const name of ['many', 'off', 'list', 'soft']) rmSync(join(folder, name), { force: true });
  writeFileSync(join(folder, 'text'), 'not a program');
  assert.deepEqual(programsIn(folder), ['none', 'one']);
  checkRights(folder, { none: [], one: [JIT] });
  assert.throws(() => checkRights(folder, { none: [], one: [] }), /one has the rights/);
  assert.throws(() => checkRights(folder, { none: [JIT], one: [JIT] }), /none has the rights “”/);
  assert.throws(() => checkRights(folder, { none: [], one: [JIT, DYLD] }), /one has the rights/);
  assert.throws(() => checkRights(folder, { one: [JIT] }), /the programs in/);
});
