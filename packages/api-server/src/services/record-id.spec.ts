import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { generateId } from '@appliance.sh/sdk';
import type { S3Client } from '@aws-sdk/client-s3';
import { FilesystemObjectStore } from './filesystem-object-store';
import { isRecordId } from './record-id';
import { S3ObjectStore } from './s3-object-store';
import { StorageService } from './storage.service';

const UUID = '019cd2f7-cd13-7a74-838f-1308847e3149';

/** Not one plain lower-case name. */
const OTHER = [
  '',
  '.',
  '..',
  '../b/one',
  '..\\b\\one',
  'a/one',
  'a\\one',
  '/one',
  'one.',
  'one ',
  ' one',
  '.one',
  'one.json',
  'one\0',
  'one\n',
  'one:two',
  'One',
  'ONE',
  '%2e%2e',
  'óne',
  'con',
  'nul',
  'com1',
  'lpt9',
  '-one',
  'x'.repeat(129),
];

describe('record ids', () => {
  it('fit every form a release has made', () => {
    // v1.18.0, v1.19.0, since v1.20.0, since v1.52.0, since v1.58.0
    const ids = [UUID, `ak_${UUID}`];
    for (const prefix of ['proj', 'env', 'dep', 'project', 'environment', 'deployment', 'apikey', 'build', 'invite']) {
      ids.push(`${prefix}_${UUID}`);
    }
    ids.push(`selfupdate_${UUID}`, 'a'.repeat(64), 'cloud', generateId('project'), generateId('apikey'));
    for (const id of ids) expect(isRecordId(id), id).toBe(true);
  });

  it('are one plain lower-case name', () => {
    for (const id of [...OTHER, undefined, null, 1, ['one']]) expect(isRecordId(id), String(id)).toBe(false);
  });
});

describe('storage by id', () => {
  let parent: string;
  let storage: StorageService;

  beforeEach(() => {
    parent = mkdtempSync(join(tmpdir(), 'record-id-'));
    for (const folder of ['data/a', 'data/b', 'data-2/a']) mkdirSync(join(parent, folder), { recursive: true });
    writeFileSync(join(parent, 'data/a/one.json'), '{"id":"one","from":"a"}');
    writeFileSync(join(parent, 'data/b/one.json'), '{"id":"one","from":"b"}');
    writeFileSync(join(parent, 'data-2/a/one.json'), '{"id":"one","from":"data-2"}');
    storage = new StorageService(new FilesystemObjectStore(join(parent, 'data')));
  });
  afterEach(() => rmSync(parent, { recursive: true, force: true }));

  it('finds, writes and deletes nothing but plain names', async () => {
    expect(await storage.get('a', 'one')).toEqual({ id: 'one', from: 'a' });
    for (const id of [...OTHER, '../../data-2/a/one']) {
      expect(await storage.get('a', id), id).toBeNull();
      expect(await storage.getVersioned('a', id), id).toBeNull();
      await storage.delete('a', id);
      await expect(storage.set('a', id, { id }), id).rejects.toThrow('Invalid record id');
      await expect(storage.setIfAbsent('a', id, { id }), id).rejects.toThrow('Invalid record id');
      await expect(storage.setIfVersion('a', id, { id }, 'v'), id).rejects.toThrow('Invalid record id');
    }
    for (const collection of ['..', 'a/../b', '']) {
      await expect(storage.getAll(collection)).rejects.toThrow('Invalid record id');
      await expect(storage.filter(collection, () => true)).rejects.toThrow('Invalid record id');
    }
    for (const file of ['data/a/one.json', 'data/b/one.json', 'data-2/a/one.json']) {
      expect(existsSync(join(parent, file)), file).toBe(true);
    }
  });

  it('returns a record only under its own id', async () => {
    writeFileSync(join(parent, 'data/a/two.json'), '{"id":"one"}');
    writeFileSync(join(parent, 'data/a/copy of one.json'), '{"id":"one"}');
    writeFileSync(join(parent, 'data/a/no-id.json'), '{"environmentId":"x"}');
    expect(await storage.get('a', 'two')).toBeNull();
    expect(await storage.getVersioned('a', 'two')).toBeNull();
    expect(await storage.getAll('a')).toHaveLength(2);
  });

  it('is checked once more by path', async () => {
    const files = new FilesystemObjectStore(join(parent, 'data'));
    for (const key of [
      '../data-2/a/one.json',
      'a/../b/one.json',
      'a//one.json',
      '/a/one.json',
      'a\\one.json',
      'a/one.json.',
      'a/c:one.json',
      'a/\0',
      '',
    ]) {
      await expect(files.get(key), key).rejects.toThrow('Refusing key outside store root');
      await expect(files.set(key, 'x'), key).rejects.toThrow('Refusing key outside store root');
      await expect(files.delete(key), key).rejects.toThrow('Refusing key outside store root');
    }
    await expect(files.list('../data-2/')).rejects.toThrow('Refusing key outside store root');
  });

  it('sends S3 the same plain keys', async () => {
    vi.stubEnv('AWS_ACCESS_KEY_ID', 'test');
    vi.stubEnv('AWS_SECRET_ACCESS_KEY', 'test');
    const store = new S3ObjectStore('bucket', 'us-east-1');
    const sent: string[] = [];
    (store as unknown as { client: S3Client }).client.middlewareStack.add(
      () => async (args) => {
        const request = args.request as { method: string; path: string };
        sent.push(`${request.method} ${request.path}`);
        throw Object.assign(new Error('not sent'), { name: 'NoSuchKey' });
      },
      { step: 'finalizeRequest', priority: 'low' }
    );
    const s3 = new StorageService(store);

    expect(await s3.get('a', `project_${UUID}`)).toBeNull();
    expect(sent).toEqual([`GET /a/project_${UUID}.json`]);
    for (const id of OTHER) {
      expect(await s3.get('a', id)).toBeNull();
      await s3.delete('a', id);
      await expect(s3.set('a', id, {})).rejects.toThrow('Invalid record id');
    }
    expect(sent).toHaveLength(1);

    // What the SDK itself makes of such a key: it doesn't resolve it.
    expect(await store.get('a/../b/one.json')).toBeNull();
    expect(sent[1]).toBe('GET /a/../b/one.json');
    vi.unstubAllEnvs();
  });
});
