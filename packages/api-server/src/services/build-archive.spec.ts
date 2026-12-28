import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { followInside, readArchiveManifest, unpackArchive, UNPACK_LIMITS } from './build-archive';
import { folder, link, zip, zip64, type Item } from '../../test/build-zip';

const manifest: Item = { name: 'appliance.json', data: '{"name":"a"}' };

let dir: string;
let out: string;
let zipPath: string;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'build-archive-spec-'));
  out = path.join(dir, 'out');
  zipPath = path.join(dir, 'build.zip');
  fs.mkdirSync(out);
});

afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

function unpack(items: Item[], limits = {}): Promise<void> {
  fs.writeFileSync(zipPath, zip(...items));
  return unpackArchive(zipPath, out, { ...UNPACK_LIMITS, ...limits });
}

/** Refused before anything is written. */
async function refused(items: Item[], message: RegExp, limits = {}): Promise<void> {
  await expect(unpack(items, limits)).rejects.toThrow(message);
  expect(fs.readdirSync(out)).toEqual([]);
  expect(fs.readdirSync(dir).sort()).toEqual(['build.zip', 'out']);
}

describe('unpackArchive', () => {
  it('unpacks files and folders with their content, mode and time', async () => {
    const large = Buffer.alloc(3_000_000, 'abcdefg');
    await unpack([
      manifest,
      folder('empty'),
      { name: 'bin/start.sh', data: '#!/bin/sh\n', mode: 0o100755 },
      { name: 'data/large.bin', data: large },
      { name: 'data/stored.bin', data: large, stored: true },
      { name: 'data/none' },
      { name: 'data/grüße.txt', data: 'hi', mode: 0 },
    ]);
    const stat = (name: string) => fs.statSync(path.join(out, name));
    expect(fs.readFileSync(path.join(out, 'appliance.json'), 'utf-8')).toBe('{"name":"a"}');
    expect(stat('empty').isDirectory()).toBe(true);
    expect(stat('bin/start.sh').mode & 0o7777).toBe(0o755);
    expect(stat('data/grüße.txt').mode & 0o7777).toBe(0o644);
    expect(stat('bin/start.sh').mtime.toISOString()).toBe('2025-03-04T12:30:04.000Z');
    expect(fs.readFileSync(path.join(out, 'data/large.bin')).equals(large)).toBe(true);
    expect(fs.readFileSync(path.join(out, 'data/stored.bin')).equals(large)).toBe(true);
    expect(stat('data/none').size).toBe(0);
  });

  it('keeps only the access bits of a mode', async () => {
    await unpack([{ name: 'a', data: 'x', mode: 0o106755 }]);
    expect(fs.statSync(path.join(out, 'a')).mode & 0o7777).toBe(0o755);
  });

  it('takes the same file twice, as overlapping includes pack it', async () => {
    const items = [{ name: 'a.js', data: 'x' }, folder('b'), link('c', 'a.js')];
    await unpack([...items, ...items]);
    expect(fs.readFileSync(path.join(out, 'c'), 'utf-8')).toBe('x');
    await expect(unpack([link('d', 'a'), link('d', 'b')])).rejects.toThrow(/two different entries: d/);
  });

  it.each([
    ['content', { name: 'a.js', data: 'y' }],
    ['mode', { name: 'a.js', data: 'x', mode: 0o100755 }],
    ['kind', link('a.js', 'b.js')],
    ['spelling of the path', { name: './/a.js', data: 'y' }],
  ])('refuses two entries of one path with another %s', async (_, other) => {
    await refused([{ name: 'a.js', data: 'x' }, other], /two different entries: a\.js/);
    await refused([other, { name: 'a.js', data: 'x' }], /two different entries: a\.js/);
  });

  it.each(['../a', 'a/../../b', 'a/..', '/a', 'C:/a', 'C:a', 'a\\b', 'a\0b'])('refuses the path %j', async (name) => {
    await refused([{ name, data: 'x' }], /path outside the project/);
  });

  it.each([
    ['a pipe', 0o010644, 'a'],
    ['a device', 0o060644, 'a'],
    ['a socket', 0o140644, 'a'],
    ['a folder without its slash', 0o040755, 'a'],
    ['a file with a slash', 0o100644, 'a/'],
    ['a link with a slash', 0o120777, 'a/'],
  ])('refuses %s', async (_, mode, name) => {
    await refused([{ name, mode, data: 'b' }], /not a file, folder or link/);
  });

  it('refuses a file in the place of a folder', async () => {
    await refused([{ name: 'a' }, { name: 'a/b' }], /in the place of a folder: a/);
  });

  it.each([
    ['encrypted entries', { flags: 1 }, /encrypted/],
    ['another checksum', { crc: 1 }, /damaged: a/],
    ['more content than stated', { size: 4 }, /damaged: a/],
    ['less content than stated', { size: 40 }, /damaged: a/],
  ])('refuses %s', async (_, lie, message) => {
    for (const stored of [false, true]) {
      fs.rmSync(out, { recursive: true });
      fs.mkdirSync(out);
      await expect(unpack([{ name: 'a', data: 'some content', stored, ...lie }])).rejects.toThrow(message);
    }
  });

  it('refuses a file that is no zip, or is cut short', async () => {
    const whole = zip(manifest, { name: 'a', data: 'x' });
    for (const bytes of [Buffer.alloc(0), Buffer.from('text'), whole.subarray(0, -3), whole.subarray(20)]) {
      fs.writeFileSync(zipPath, bytes);
      await expect(unpackArchive(zipPath, out)).rejects.toThrow(/not a zip file|damaged/);
    }
  });
});

describe('limits', () => {
  const file = (name: string, size: number): Item => ({ name, data: Buffer.alloc(size, 'x'), stored: true });

  it('holds the unpacked size of all files together', async () => {
    await refused([file('a', 600), file('b', 600)], /larger than/, { maxBytes: 1199 });
    await unpack([file('a', 600), file('b', 600)], { maxBytes: 1200 });
  });

  it('counts files, and folders that only a path names', async () => {
    await refused([file('a/b/c', 1), file('d', 1)], /more than 3 files and folders/, { maxPaths: 3 });
    await refused([file('a/b/c/d/e/f', 1)], /more than 3 files and folders/, { maxPaths: 3 });
    await unpack([file('a/b/c', 1), file('d', 1)], { maxPaths: 4 });
  });

  it('holds the ratio to the zip, but not for small builds', async () => {
    const items = [{ name: 'a', data: Buffer.alloc(1_000_000) }];
    await refused(items, /more than 100 times/, { ratioFromBytes: 999_999 });
    await unpack(items, { ratioFromBytes: 1_000_000 });
  });

  it('leaves space on the disk', async () => {
    await refused([file('a', 1)], /Not enough space/, { reserveBytes: 2 ** 60 });
  });
});

describe('links', () => {
  it('keeps links that stay inside, also when their target is missing', async () => {
    const links = {
      'packages/web/node_modules/@m/lib': '../../../lib',
      'node_modules/express': '.pnpm/express@4/node_modules/express',
      'packages/lib/self': '.',
      'packages/lib/root': '../..',
      'packages/lib/through': 'root/packages/lib/main.js',
    };
    await unpack([
      ...Object.entries(links).map(([name, target]) => link(name, target)),
      { name: 'packages/lib/main.js', data: 'main' },
    ]);
    for (const [name, target] of Object.entries(links)) expect(fs.readlinkSync(path.join(out, name))).toBe(target);
    expect(fs.readFileSync(path.join(out, 'packages/web/node_modules/@m/lib/main.js'), 'utf-8')).toBe('main');
    expect(fs.readFileSync(path.join(out, 'packages/lib/through'), 'utf-8')).toBe('main');
  });

  it.each([
    ['a', '..'],
    ['a', '../b'],
    ['a', '/b'],
    ['a', ''],
    ['a', 'C:/b'],
    ['a', '..\\b'],
    ['a/b/c', '../../../d'],
    ['a/b/c', './../../../d'],
    ['a/b/c', 'd/../e'],
    ['a/b/c', '../d/..'],
  ])('refuses the link %j to %j', async (name, target) => {
    await refused([link(name, target)], /leads out of the project/);
  });

  it('judges a target by where it ends, not by how it reads', async () => {
    const items = [folder('d'), link('a/b/c/x', '../../../d'), link('a/b/c/y', 'x/../../foo')];
    await refused(items, /leads out of the project: a\/b\/c\/y/);
  });

  it('refuses links in a circle', async () => {
    await expect(unpack([link('a', 'b'), link('b', 'a')])).rejects.toThrow(/leads nowhere/);
  });

  it.each([
    ['the same name', 'lib', 'lib/a.js'],
    ['another letter case', 'Lib', 'lib/a.js'],
    ['another Unicode form', 'caf\u00e9', 'cafe\u0301/a.js'],
    ['a folder further up', 'x/lib', 'x/LIB/b/c/a.js'],
  ])('refuses a file below a link, with %s', async (_, name, file) => {
    for (const items of [
      [link(name, 'other'), { name: file }],
      [{ name: file }, link(name, 'other')],
    ]) {
      await refused(items, /in the place of a folder/);
    }
  });

  it('refuses a link that differs from a file or link only in letter case', async () => {
    await refused([link('A', 'b'), { name: 'a' }], /two different entries/);
    await refused([link('A', 'b'), link('a', 'c')], /two links with the same name/);
  });

  it.each(['appliance.json', 'Dockerfile', 'APPLIANCE.json', 'dockerfile'])('refuses %s as a link', async (name) => {
    await refused([link(name, 'other')], /not a plain file/);
  });

  it('leaves names alone that differ only in letter case, without links', async () => {
    fs.writeFileSync(zipPath, zip(manifest, { name: 'README' }, { name: 'readme' }, folder('dockerfile')));
    expect(await readArchiveManifest(zipPath)).toBe('{"name":"a"}');
  });
});

describe('work with paths', () => {
  /** Links that lead through 38 others, each over the whole depth of the folders. */
  const chained = (depth: number, count: number): Item[] => {
    const deep = Array(depth).fill('d').join('/');
    const next = (n: number) => `${'../'.repeat(depth)}${deep}/${n < 38 ? `u${n + 1}` : 'end'}`;
    return [
      { name: `${deep}/end`, data: 'x' },
      ...Array.from({ length: 38 }, (_, n) => link(`${deep}/u${n + 1}`, next(n + 1))),
      ...Array.from({ length: count }, (_, n) => link(`t${n}`, `${deep}/u1`)),
    ];
  };
  const files = (count: number, name: (n: number) => string, stored = false): Item[] =>
    Array.from({ length: count }, (_, n) => ({ name: name(n), data: 'x', stored }));

  it('has one limit for all links together', async () => {
    await unpack(chained(5, 1), { maxPathWork: 5_000_000 });
    fs.rmSync(out, { recursive: true });
    fs.mkdirSync(out);
    await expect(unpack(chained(5, 400), { maxPathWork: 5_000_000 })).rejects.toThrow(/too many links or folders/);
  });

  it('counts a step of a link also when its path is short', async () => {
    await expect(unpack(chained(1, 200), { maxPathWork: 5_000_000 })).rejects.toThrow(/too many links or folders/);
  });

  it('counts folders before it makes them', async () => {
    const deep = files(20, (n) => `${n}/${'d/'.repeat(200)}x`);
    await refused(deep, /too many links or folders/, { maxPathWork: 500_000 });
  });

  it.each([
    ['links that lead far', chained(100, 400), /too many links or folders/],
    ['many links', Array.from({ length: 5000 }, (_, n) => link(`l${n}`, 'missing')), undefined],
    ['many stored files', files(5000, (n) => `${n % 50}/${n}`, true), undefined],
    ['deep folders', files(20, (n) => `${n}/${'d/'.repeat(200)}x`), undefined],
  ])(
    'leaves other requests their turn: %s',
    async (_, items, message) => {
      fs.writeFileSync(zipPath, zip(...items));
      // The time of the processor, so that a busy computer doesn't count.
      const used = () => process.cpuUsage().user + process.cpuUsage().system;
      let last = used();
      let longest = 0;
      const turn = () => {
        longest = Math.max(longest, used() - last);
        last = used();
      };
      const timer = setInterval(turn, 1);
      const done = unpackArchive(zipPath, out, { ...UNPACK_LIMITS, maxPathWork: 20_000_000 });
      await (message ? expect(done).rejects.toThrow(message) : done);
      turn();
      clearInterval(timer);
      expect(longest / 1000).toBeLessThan(200);
    },
    30_000
  );
});

describe('ZIP64', () => {
  it('reads a zip of more entries than the older format counts', async () => {
    const items = Array.from({ length: 65_600 }, (_, n) => ({ name: `f/${n % 200}/${n}`, data: '' }));
    fs.writeFileSync(zipPath, zip64(manifest, ...items));
    expect(await readArchiveManifest(zipPath)).toBe('{"name":"a"}');
    await expect(readArchiveManifest(zipPath, { ...UNPACK_LIMITS, maxPaths: 65_600 })).rejects.toThrow(/more than/);
  }, 30_000);

  it('unpacks it, and refuses an end record that does not fit', async () => {
    const whole = zip64(manifest, { name: 'a', data: 'x' });
    fs.writeFileSync(zipPath, whole);
    await unpackArchive(zipPath, out);
    expect(fs.readdirSync(out).sort()).toEqual(['a', 'appliance.json']);
    const record = whole.length - 22 - 20 - 56;
    for (const [at, value] of [
      [record, 0n], // its signature
      [record + 24, 1n], // entries here
      [record + 32, 2n ** 60n], // entries
      [record + 40, 2n ** 60n], // size of the list
      [record + 48, 2n ** 60n], // place of the list
      [record + 56 + 8, 2n ** 60n], // place of the record
    ] as const) {
      const bytes = Buffer.from(whole);
      bytes.writeBigUInt64LE(value, at);
      fs.writeFileSync(zipPath, bytes);
      await expect(readArchiveManifest(zipPath)).rejects.toThrow(/damaged/);
    }
  });
});

describe('followInside', () => {
  it('follows links step by step, also to a missing end', () => {
    fs.mkdirSync(path.join(out, 'a/b/c'), { recursive: true });
    fs.mkdirSync(path.join(out, 'd'));
    fs.symlinkSync('../../../d', path.join(out, 'a/b/c/x'));
    fs.symlinkSync('x/../../foo', path.join(out, 'a/b/c/y'));
    fs.symlinkSync('x/missing', path.join(out, 'a/b/c/z'));
    const root = fs.realpathSync(out);
    expect(followInside(out, 'a/b/c/x')).toBe(path.join(root, 'd'));
    expect(followInside(out, 'a/b/c/z')).toBe(path.join(root, 'd/missing'));
    expect(followInside(out, 'a/b/../b')).toBe(path.join(root, 'a/b'));
    expect(() => followInside(out, 'a/b/c/y')).toThrow(/leads out of the project/);
    expect(() => followInside(out, '../build.zip')).toThrow(/leads out of the project/);
  });
});

describe('readArchiveManifest', () => {
  const read = (...items: Item[]) => {
    fs.writeFileSync(zipPath, zip(...items));
    return readArchiveManifest(zipPath);
  };

  it('reads it without unpacking, whatever links there are', async () => {
    expect(await read(link('node_modules/lib', '../../lib'), manifest)).toBe('{"name":"a"}');
    expect(fs.readdirSync(dir).sort()).toEqual(['build.zip', 'out']);
  });

  it('needs a plain file', async () => {
    await expect(read({ name: 'a' })).rejects.toThrow('Build missing appliance.json');
    await expect(read(link('appliance.json', 'a'))).rejects.toThrow(/not a plain file/);
    await expect(read(folder('appliance.json'))).rejects.toThrow(/not a plain file/);
  });

  it('stops at its size limit, whatever size the zip states', async () => {
    const data = Buffer.alloc(2 * 1024 * 1024, ' ');
    await expect(read({ name: 'appliance.json', data })).rejects.toThrow(/too large a file/);
    await expect(read({ name: 'appliance.json', data, size: 10 })).rejects.toThrow(/damaged/);
  });

  it('holds the limits of the whole build', async () => {
    fs.writeFileSync(zipPath, zip(manifest, { name: 'a', data: 'x', size: 5000 }));
    await expect(readArchiveManifest(zipPath, { ...UNPACK_LIMITS, maxBytes: 4999 })).rejects.toThrow(/larger than/);
    await expect(readArchiveManifest(zipPath, { ...UNPACK_LIMITS, maxPaths: 1 })).rejects.toThrow(/more than 1/);
  });
});
