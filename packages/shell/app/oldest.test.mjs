// Checks scripts/oldest.mjs, by which the package is only made if each program in it
// starts on the oldest macOS that it is for. It builds small programs of its own:
//
//   node --test app/oldest.test.mjs

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { builtFor, checkOldest, newerThan } from '../scripts/oldest.mjs';

const home = mkdtempSync(join(tmpdir(), 'appliance-oldest-'));
after(() => rmSync(home, { recursive: true, force: true }));
/** A folder with one program that uses this, built for that macOS. */
const make = (
  name,
  macos,
  { before, use },
  libraries = ['-framework', 'AppKit', '-framework', 'IOKit', '-licucore']
) => {
  const [folder, source] = [join(home, name), join(home, `${name}.m`)];
  mkdirSync(folder);
  // Like every real one, it also uses something of the system itself.
  const main = `int main(void) { return puts("") + ((long)${use} == 0); }`;
  writeFileSync(source, `#include <stdio.h>\n${before}\n${main}\n`);
  const target = `arm64-apple-macos${macos}`;
  const options = ['-w', '-target', target, ...libraries];
  execFileSync('xcrun', ['clang', source, ...options, '-o', join(folder, 'program')], { stdio: 'pipe' });
  return folder;
};
const program = (name) => join(home, name, 'program');
// Declared here, as other languages do it: the compiler does not know that it may be missing.
const declared = (name) => ({ before: `extern int ${name}(void);`, use: `&${name}` });
const HEADING = { before: 'extern id const NSAccessibilityHeadingRole;', use: 'NSAccessibilityHeadingRole' };
const CLASS = {
  before: '#import <objc/objc.h>\n@interface NSGlassEffectView\n+ (id)alloc;\n@end',
  use: '[NSGlassEffectView alloc]',
};
const OLD = { before: '#import <AppKit/AppKit.h>', use: 'NSAccessibilityButtonRole' };
const WEAK = { before: '#import <AppKit/AppKit.h>', use: '&NSAccessibilityHeadingRole' };
const named = () => '13.5';

test('a constant, a function and a class that came later are found', () => {
  for (const [name, its, found] of [
    ['constant', HEADING, 'NSAccessibilityHeadingRole (26.0)'],
    ['function', declared('os_sync_wait_on_address'), 'os_sync_wait_on_address (14.4)'],
    ['class', CLASS, 'NSGlassEffectView (26.0)'],
  ]) {
    const folder = make(name, '13.5', its);
    assert.deepEqual(newerThan('13.5', program(name)), [found]);
    assert.deepEqual(newerThan('26.0', program(name)), []);
    assert.throws(() => checkOldest(folder, named), { message: `program does not start on macOS 13.5: ${found}` });
  }
});

test('one that no header has needs a date of its own', () => {
  make('unknown', '13.5', declared('sandbox_check'));
  assert.deepEqual(newerThan('13.5', program('unknown')), ['sandbox_check (not in undated.txt)']);
  make('dated', '11.0', declared('ubrk_clone'));
  assert.deepEqual(newerThan('11.0', program('dated')), ['ubrk_clone (12.3)']);
  assert.deepEqual(newerThan('12.3', program('dated')), []);
  // As in a library for Node, which looks for what is not in it when it is loaded.
  make('bundle', '13.5', declared('napi_or_not'), ['-bundle', '-undefined', 'dynamic_lookup']);
  assert.deepEqual(newerThan('13.5', program('bundle')), []);
  make('other-bundle', '13.5', HEADING, ['-bundle', '-undefined', 'dynamic_lookup']);
  assert.deepEqual(newerThan('13.5', program('other-bundle')), ['NSAccessibilityHeadingRole (not in undated.txt)']);
});

test('one that was there, or that may be missing, is not', () => {
  checkOldest(make('old', '13.5', OLD), named);
  checkOldest(make('weak', '13.5', WEAK), named);
  checkOldest(make('kit', '13.5', declared('IOObjectRelease')), named);
});

test('each says that it is for that macOS or an older one, and starts on what it says', () => {
  const newer = make('newer', '14.0', OLD);
  assert.equal(builtFor(program('newer')), '14.0');
  assert.throws(() => checkOldest(newer, named), { message: 'program is built for macOS 14.0, not 13.5' });
  assert.throws(() => checkOldest(make('older', '11.0', HEADING), named), /does not start on macOS 11\.0/);
  // By number, and not as text.
  checkOldest(make('much-older', '11.0', OLD), named);
  assert.throws(() => checkOldest(make('minor', '13.10', OLD), named), /13\.10, not 13\.5/);
});

/** With another tool in the place of Apple's. */
const instead = (tool, does, then) => {
  const { PATH } = process.env;
  const tools = mkdtempSync(join(home, 'tools-'));
  writeFileSync(join(tools, tool), `#!/bin/sh\n${does}\n`, { mode: 0o755 });
  process.env.PATH = `${tools}:${PATH}`;
  try {
    then();
  } finally {
    process.env.PATH = PATH;
  }
};

test('another form of a function has a date of its own', () => {
  const line = (name) => `                 (undefined) external _${name} (from libSystem)`;
  const says = (name) => `cat <<'END'\n${line('puts')}\n${line(name)}\nEND`;
  instead('nm', says('fts_open$NFTS'), () =>
    assert.deepEqual(newerThan('13.5', program('old')), ['fts_open$NFTS (not in undated.txt)'])
  );
  instead('nm', says('poll$NOCANCEL'), () => assert.deepEqual(newerThan('13.5', program('old')), []));
});

test('what can’t be checked does not pass', () => {
  const empty = join(home, 'empty');
  mkdirSync(empty);
  assert.throws(() => checkOldest(empty, named), /there is no program/);
  assert.throws(() => newerThan('13.5', join(home, 'constant.m')));
  for (const [tool, does, why] of [
    ['xcrun', 'exit 1', /the compiler failed/],
    ['xcrun', 'kill -TERM $$', /the compiler failed/],
    ['xcrun', 'exit 0', /does not say what is too new/],
    ['xcrun', 'echo "clang: error: no such SDK" >&2; exit 0', /no such SDK/],
    ['nm', 'exit 0', /it has no symbols/],
    ['nm', 'echo "U _NSAccessibilityHeadingRole"', /can’t be checked: U _NS/],
  ])
    instead(tool, does, () => assert.throws(() => newerThan('13.5', program('constant')), why, does));
});
