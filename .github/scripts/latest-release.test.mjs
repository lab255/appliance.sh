import assert from 'node:assert/strict';
import { test } from 'node:test';
import { compare, FILES, hold, missing } from './latest-release.mjs';

test('versions are compared by number', () => {
  assert.ok(compare('v1.10.0', 'v1.9.9') > 0);
  assert.ok(compare('v1.75.0', 'v2.0.0') < 0);
  assert.equal(compare('v1.75.0', 'v1.75.0'), 0);
  assert.throws(() => compare('v1.75.0-rc.1', 'v1.75.0'), /not a version/);
});

/** GitHub with this release as the latest, and what it was asked to change. */
const github = (latest) => {
  const changes = [];
  const ask = (...args) => {
    if (args[1] === 'view') return JSON.stringify({ tagName: latest });
    changes.push(args.join(' '));
    return '';
  };
  return { ask, changes };
};

test('the mark goes back to the release that had it, not to one whose files are missing', () => {
  // 1.76.0 is there, but its build failed, so 1.75.0 was still the latest.
  const { ask, changes } = github('v1.77.0');
  assert.match(hold('v1.77.0', 'v1.75.0', ask), /^v1\.75\.0 stays the latest/);
  assert.deepEqual(changes, ['release edit v1.75.0 --latest']);
});

test('the mark stays where someone else put it meanwhile', () => {
  const { ask, changes } = github('v1.76.0');
  assert.match(hold('v1.77.0', 'v1.75.0', ask), /^v1\.76\.0 stays the latest/);
  assert.deepEqual(changes, []);
});

test('without the release that had the mark nothing is changed', () => {
  const { ask, changes } = github('v1.77.0');
  for (const previous of [undefined, '', 'v1.77.0', '--draft'])
    assert.throws(() => hold('v1.77.0', previous, ask), /is not a version|was the latest already/);
  assert.deepEqual(changes, []);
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
