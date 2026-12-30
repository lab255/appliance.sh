import assert from 'node:assert/strict';
import { test } from 'node:test';
import { before, compare, FILES, missing } from './latest-release.mjs';

test('versions are compared by number', () => {
  assert.ok(compare('v1.10.0', 'v1.9.9') > 0);
  assert.ok(compare('v1.75.0', 'v2.0.0') < 0);
  assert.equal(compare('v1.75.0', 'v1.75.0'), 0);
  assert.throws(() => compare('v1.75.0-rc.1', 'v1.75.0'), /not a version/);
});

test('the mark goes back to the newest one before, that people can get', () => {
  const release = (tagName, more) => ({ tagName, isDraft: false, isPrerelease: false, ...more });
  const list = [
    release('v1.76.0'),
    release('v1.9.0'),
    release('v1.75.1', { isDraft: true }),
    release('v1.75.0'),
    release('v1.75.2', { isPrerelease: true }),
    release('v1.77.0'),
    release('preview'),
  ];
  assert.equal(before('v1.76.0', list), 'v1.75.0');
  assert.equal(before('v1.9.0', list), undefined);
});

test('a release without one of its files is not complete', () => {
  const all = FILES.map((name) => ({ name, state: 'uploaded', size: 1 }));
  assert.equal(new Set(FILES).size, FILES.length);
  assert.deepEqual(missing([...all, { name: 'more', state: 'uploaded', size: 1 }]), []);
  assert.deepEqual(missing(all.slice(1)), [FILES[0]]);
  assert.deepEqual(
    missing([{ ...all[0], state: 'starter' }, { ...all[1], size: 0 }, ...all.slice(2)]),
    FILES.slice(0, 2)
  );
});
