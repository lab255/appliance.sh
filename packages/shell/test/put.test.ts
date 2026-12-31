// A file is written whole or not at all, also while something reads the old one.
// Windows refuses to replace a file that is open, so only there this can fail.

import assert from 'node:assert/strict';
import { mkdir, mkdtemp, open, readdir, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { put } from '../src/put.ts';

test('a file that is open is replaced once it is closed', async (t) => {
  const folder = await mkdtemp(join(tmpdir(), 'put-'));
  t.after(() => rm(folder, { recursive: true }));
  const path = join(folder, 'state.json');
  await put(path, 'old');
  const reader = await open(path);
  const written = put(path, 'new');
  await new Promise((done) => setTimeout(done, 200));
  assert.equal(await reader.readFile('utf8'), 'old');
  await reader.close();
  await written;
  assert.equal(await readFile(path, 'utf8'), 'new');
  assert.deepEqual(await readdir(folder), ['state.json']);
});

test('one that can’t be replaced is an error, and nothing is left beside it', async (t) => {
  const folder = await mkdtemp(join(tmpdir(), 'put-'));
  t.after(() => rm(folder, { recursive: true }));
  await mkdir(join(folder, 'taken'));
  await assert.rejects(put(join(folder, 'taken'), 'new'));
  assert.deepEqual(await readdir(folder), ['taken']);
});

test('of those that are saved at once, the last one stays', async (t) => {
  const folder = await mkdtemp(join(tmpdir(), 'put-'));
  t.after(() => rm(folder, { recursive: true }));
  const path = join(folder, 'kept');
  for (let round = 0; round < 50; round++) {
    await Promise.all(['one', 'two', 'three'].map((text) => put(path, `${text} ${round}`)));
    assert.equal(await readFile(path, 'utf8'), `three ${round}`);
  }
  // One that fails holds up none after it.
  const gone = join(folder, 'gone', 'kept');
  const failed = put(gone, 'one');
  await assert.rejects(failed);
  await mkdir(join(folder, 'gone'));
  await put(gone, 'two');
  assert.equal(await readFile(gone, 'utf8'), 'two');
});
