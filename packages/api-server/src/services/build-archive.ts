import * as fs from 'node:fs';
import * as path from 'node:path';
import { Readable } from 'node:stream';
import { crc32, createInflateRaw } from 'node:zlib';

// Reads and unpacks an uploaded build zip. The list of the zip is checked as a
// whole before the first file is written, and the limits hold while unpacking:
// sizes that the zip states are not taken for granted.

const MIB = 1024 * 1024;

/**
 * For scale: this repository, a monorepo of a dozen packages, is a zip of 93 MB
 * with 2,900 entries, unpacks to 320 MB (3.4:1), and its best compressed large
 * file is 9:1. An npm app that brings its node_modules has some 700 entries.
 */
export interface UnpackLimits {
  /** All files together. Eight times the default upload limit, and all that
   *  the temporary folder of the AWS install holds. */
  maxBytes: number;
  /** Files, links and folders, also folders that only a path names. */
  maxPaths: number;
  /** Work with paths for the whole build, in characters: each path that is
   *  made or looked at counts by its length. Few links can lead far, and
   *  few entries can lie deep. Ten thousand links of a package manager
   *  take some 40 million. */
  maxPathWork: number;
  /** Unpacked size to the size of the zip, from `ratioFromBytes` on. The same
   *  numbers as for app bundles in the CLI. */
  maxRatio: number;
  ratioFromBytes: number;
  /** Space that stays free on the disk; in the VM that is memory. */
  reserveBytes: number;
}

export const UNPACK_LIMITS: Readonly<UnpackLimits> = {
  maxBytes: 4096 * MIB,
  maxPaths: 100_000,
  maxPathWork: 100_000_000,
  maxRatio: 100,
  ratioFromBytes: 64 * MIB,
  reserveBytes: 64 * MIB,
};

const MAX_LIST_BYTES = 32 * MIB;
/** For a file that the server reads as a whole, such as `appliance.json`. */
export const MAX_READ_BYTES = MIB;
const MAX_NAME_BYTES = 4096;
const READ_BYTES = 256 * 1024;
/** Of `maxPathWork`, for each step of a link: a short path is work as well. */
const MIN_STEP_WORK = 256;
const MANIFEST = 'appliance.json';
/** What the server itself opens or makes: plain files, in any letter case. */
const PLAIN_FILES = new Set([MANIFEST, 'Dockerfile'].map(sameName));

/** The rest of `maxPathWork`, for all steps of a build together. */
class PathWork {
  constructor(private left: number) {}
  spend(characters: number): void {
    this.left -= characters;
    if (this.left < 0) throw new Error('Build has too many links or folders, or they lead too far');
  }
}

/** Other requests get their turn while a build is unpacked. */
class Turns {
  private since = performance.now();
  async next(): Promise<void> {
    if (performance.now() - this.since < 10) return;
    await new Promise((resolve) => setImmediate(resolve));
    this.since = performance.now();
  }
}

type Kind = 'file' | 'folder' | 'link';

interface Entry {
  name: string;
  kind: Kind;
  mode: number;
  modified: Date;
  stored: boolean;
  crc: number;
  packedSize: number;
  size: number;
  headerOffset: number;
}

/** The `appliance.json` of a build zip that is not unpacked here. The limits hold
 *  all the same, by the sizes that the zip states. */
export async function readArchiveManifest(
  zipPath: string,
  limits: Readonly<UnpackLimits> = UNPACK_LIMITS
): Promise<string> {
  const file = fs.openSync(zipPath, 'r');
  try {
    const turns = new Turns();
    const entries = await readList(file, turns);
    const folders = await foldersOf(entries, limits.maxPaths, new PathWork(limits.maxPathWork), turns);
    checkSizes(entries, folders, fs.fstatSync(file).size, limits);
    const manifest = entries.get(MANIFEST);
    if (!manifest) throw new Error(`Build missing ${MANIFEST}`);
    return (await readSmall(file, manifest, MAX_READ_BYTES)).toString('utf-8');
  } finally {
    fs.closeSync(file);
  }
}

/** Unpack a build zip into `folder`, which must be new and empty. */
export async function unpackArchive(
  zipPath: string,
  folder: string,
  limits: Readonly<UnpackLimits> = UNPACK_LIMITS
): Promise<void> {
  const file = fs.openSync(zipPath, 'r');
  try {
    const turns = new Turns();
    const work = new PathWork(limits.maxPathWork);
    const entries = await readList(file, turns);
    const folders = await foldersOf(entries, limits.maxPaths, work, turns);
    const bytes = checkSizes(entries, folders, fs.fstatSync(file).size, limits);
    const disk = fs.statfsSync(folder);
    if (bytes + limits.reserveBytes > disk.bavail * disk.bsize) {
      throw new Error(`Not enough space on the server to unpack the build (${Math.ceil(bytes / MIB)} MB)`);
    }
    const targets = new Map<string, string>();
    for (const link of entries.values()) {
      await turns.next();
      if (link.kind === 'link') targets.set(link.name, await readLinkTarget(file, link));
    }

    const at = (name: string) => path.join(folder, ...name.split('/'));
    for (const name of folders) {
      await turns.next();
      fs.mkdirSync(at(name), { recursive: true });
    }
    for (const entry of entries.values()) {
      await turns.next();
      if (entry.kind !== 'file') continue;
      // `wx` makes a new file, or fails: it opens nothing that is there.
      const output = fs.openSync(at(entry.name), 'wx', 0o600);
      try {
        for await (const chunk of contentOf(file, entry)) {
          await turns.next();
          for (let done = 0; done < chunk.length; ) done += fs.writeSync(output, chunk, done);
        }
        fs.fchmodSync(output, entry.mode | 0o400);
        fs.futimesSync(output, entry.modified, entry.modified);
      } finally {
        fs.closeSync(output);
      }
    }
    // Links come last, when nothing is written any more.
    for (const [name, target] of targets) {
      await turns.next();
      fs.symlinkSync(target, at(name));
    }
    await checkUnpacked(folder, targets, turns);
    for (const name of targets.keys()) {
      for (const _ of stepsInside(folder, name, work)) await turns.next();
    }
    for (const entry of [...entries.values()].reverse()) {
      await turns.next();
      if (entry.kind !== 'folder') continue;
      fs.chmodSync(at(entry.name), entry.mode | 0o700);
      fs.utimesSync(at(entry.name), entry.modified, entry.modified);
    }
  } finally {
    fs.closeSync(file);
  }
}

/** Entries by path. A path may only come again for the same file, as when
 *  overlapping `includes` pack it twice. */
async function readList(file: number, turns: Turns): Promise<Map<string, Entry>> {
  const size = fs.fstatSync(file).size;
  const tail = readAt(file, Math.max(0, size - 65_557), Math.min(size, 65_557));
  let end = tail.length - 22;
  while (end >= 0 && !(tail.readUInt32LE(end) === 0x06054b50 && end + 22 + tail.readUInt16LE(end + 20) === tail.length))
    end--;
  if (end < 0) throw new Error('Build is not a zip file, or it is incomplete');
  const { count, countHere, listSize, listOffset, listEnd } = readZip64End(file, size - tail.length + end) ?? {
    count: tail.readUInt16LE(end + 10),
    countHere: tail.readUInt16LE(end + 8),
    listSize: tail.readUInt32LE(end + 12),
    listOffset: tail.readUInt32LE(end + 16),
    listEnd: size - tail.length + end,
  };
  if (countHere !== count || listOffset + listSize > listEnd) throw new Error('Build zip is damaged');
  if (listSize > MAX_LIST_BYTES) throw new Error('Build zip has too many entries');

  const list = readAt(file, listOffset, listSize);
  const entries = new Map<string, Entry>();
  let at = 0;
  for (let i = 0; i < count; i++) {
    await turns.next();
    if (at + 46 > list.length || list.readUInt32LE(at) !== 0x02014b50) throw new Error('Build zip is damaged');
    const extraAt = at + 46 + list.readUInt16LE(at + 28);
    const next = extraAt + list.readUInt16LE(at + 30) + list.readUInt16LE(at + 32);
    if (next > list.length) throw new Error('Build zip is damaged');
    const entry = readListEntry(list, at, extraAt);
    if (entry) {
      const other = entries.get(entry.name);
      if (other && !sameEntry(entry, other)) throw new Error(`Build zip has two different entries: ${entry.name}`);
      if (
        entry.kind === 'link'
          ? PLAIN_FILES.has(sameName(entry.name))
          : entry.kind === 'folder' && entry.name === MANIFEST
      ) {
        throw new Error(`Build's ${entry.name} is not a plain file`);
      }
      entries.set(entry.name, entry);
    }
    at = next;
  }
  return entries;
}

/** The end record of ZIP64, which packing tools add from 65,536 entries on. An
 *  entry of 4 GB, the other use of ZIP64, is above the limits anyway. */
function readZip64End(file: number, end: number) {
  const locator = end < 20 ? undefined : readAt(file, end - 20, 20);
  if (locator?.readUInt32LE(0) !== 0x07064b50) return undefined;
  const at = Number(locator.readBigUInt64LE(8));
  if (at + 56 > end - 20) throw new Error('Build zip is damaged');
  const record = readAt(file, at, 56);
  if (record.readUInt32LE(0) !== 0x06064b50) throw new Error('Build zip is damaged');
  return {
    countHere: Number(record.readBigUInt64LE(24)),
    count: Number(record.readBigUInt64LE(32)),
    listSize: Number(record.readBigUInt64LE(40)),
    listOffset: Number(record.readBigUInt64LE(48)),
    listEnd: at,
  };
}

function readListEntry(list: Buffer, at: number, extraAt: number): Entry | undefined {
  const rawName = decodeName(list.subarray(at + 46, extraAt));
  const name = plainPath(rawName);
  const method = list.readUInt16LE(at + 10);
  if ((list.readUInt16LE(at + 8) & 1) !== 0) throw new Error(`Build zip has an encrypted entry: ${rawName}`);
  if (method !== 0 && method !== 8) throw new Error(`Build zip has an unknown compression: ${rawName}`);

  const attributes = list.readUInt32LE(at + 38) >>> 16;
  const type = attributes & 0o170000;
  const isFolder = rawName.endsWith('/');
  let kind: Kind;
  if (type === 0) kind = isFolder ? 'folder' : 'file';
  else if (type === 0o040000 && isFolder) kind = 'folder';
  else if (type === 0o100000 && !isFolder) kind = 'file';
  else if (type === 0o120000 && !isFolder) kind = 'link';
  else throw new Error(`Build zip has something that is not a file, folder or link: ${rawName}`);
  if (name === '') {
    if (kind === 'folder') return undefined; // the folder itself
    throw new Error('Build zip has an entry without a name');
  }

  return {
    name,
    kind,
    mode: type === 0 ? (isFolder ? 0o755 : 0o644) : attributes & 0o777,
    modified: modifiedTime(list, at, extraAt),
    stored: method === 0,
    crc: list.readUInt32LE(at + 16),
    packedSize: list.readUInt32LE(at + 20),
    size: list.readUInt32LE(at + 24),
    headerOffset: list.readUInt32LE(at + 42),
  };
}

function sameEntry(a: Entry, b: Entry): boolean {
  if (a.kind !== b.kind) return false;
  return a.kind === 'folder' || (a.mode === b.mode && a.size === b.size && a.crc === b.crc);
}

/** Equal for names that some disks take for the same: other letter case or
 *  another Unicode form. */
function sameName(name: string): string {
  return name.normalize('NFKD').toUpperCase().toLowerCase().normalize('NFKD');
}

function decodeName(bytes: Buffer): string {
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    return bytes.toString('latin1');
  }
}

/** The path without `.` and empty parts. Refuses one that is not below the folder. */
function plainPath(name: string): string {
  const parts = name.split('/').filter((part) => part !== '' && part !== '.');
  if (name.startsWith('/') || /[\\\0]|^[A-Za-z]:/.test(name) || parts.includes('..')) {
    throw new Error(`Build zip has a path outside the project: ${JSON.stringify(name)}`);
  }
  if (Buffer.byteLength(name) > MAX_NAME_BYTES) throw new Error('Build zip has a path that is too long');
  return parts.join('/');
}

/** From the extended timestamp, or else the entry's own, which the CLI writes in UTC. */
function modifiedTime(list: Buffer, at: number, extraAt: number): Date {
  const extraEnd = extraAt + list.readUInt16LE(at + 30);
  for (let field = extraAt; field + 4 <= extraEnd; field += 4 + list.readUInt16LE(field + 2)) {
    if (list.readUInt16LE(field) === 0x5455 && field + 9 <= extraEnd && list[field + 4] & 1) {
      return new Date(list.readInt32LE(field + 5) * 1000);
    }
  }
  const time = list.readUInt16LE(at + 12);
  const date = list.readUInt16LE(at + 14);
  return new Date(
    Date.UTC(1980 + (date >> 9), ((date >> 5) & 15) - 1, date & 31, time >> 11, (time >> 5) & 63, (time & 31) * 2)
  );
}

/** Every folder that the paths need, parents first. */
async function foldersOf(
  entries: Map<string, Entry>,
  maxPaths: number,
  work: PathWork,
  turns: Turns
): Promise<Set<string>> {
  const folders = new Set<string>();
  for (const { name, kind } of entries.values()) {
    await turns.next();
    work.spend(name.length);
    const missing: string[] = [];
    let folder = kind === 'folder' ? name : parentOf(name);
    for (; folder !== '' && !folders.has(folder); folder = parentOf(folder)) {
      work.spend(folder.length);
      missing.push(folder);
    }
    for (const name of missing.reverse()) folders.add(name);
    if (folders.size > maxPaths) throw tooManyPaths(maxPaths);
  }
  // On any disk, no path leads through a link of the upload, or is one.
  const links = [...entries.values()].filter((entry) => entry.kind === 'link').map(({ name }) => sameName(name));
  const taken = new Set(links);
  if (taken.size !== links.length) throw new Error('Build zip has two links with the same name');
  for (const name of folders) {
    await turns.next();
    if (taken.has(sameName(name)) || (entries.get(name)?.kind ?? 'folder') !== 'folder') {
      throw new Error(`Build zip has a file or link in the place of a folder: ${name}`);
    }
  }
  if (taken.size > 0) {
    for (const { name, kind } of entries.values()) {
      await turns.next();
      if (kind === 'file' && taken.has(sameName(name))) throw new Error(`Build zip has two different entries: ${name}`);
    }
  }
  return folders;
}

function parentOf(name: string): string {
  return name.slice(0, Math.max(0, name.lastIndexOf('/')));
}

function tooManyPaths(maxPaths: number): Error {
  return new Error(`Build has more than ${maxPaths} files and folders`);
}

function checkSizes(
  entries: Map<string, Entry>,
  folders: Set<string>,
  zipSize: number,
  limits: Readonly<UnpackLimits>
): number {
  let paths = folders.size;
  let bytes = 0;
  for (const { kind, size } of entries.values()) {
    if (kind !== 'folder') paths++;
    bytes += size;
  }
  if (paths > limits.maxPaths) throw tooManyPaths(limits.maxPaths);
  if (bytes > limits.maxBytes) {
    throw new Error(`Build is larger than ${Math.round(limits.maxBytes / MIB)} MB when unpacked`);
  }
  if (bytes > limits.ratioFromBytes && bytes > zipSize * limits.maxRatio) {
    throw new Error(`Build unpacks to more than ${limits.maxRatio} times the size of its zip`);
  }
  return bytes;
}

/**
 * Links are kept when they stay inside the project; package managers make such
 * links in workspaces. Their target may be missing, as `docker build` allows it.
 * `..` may only come first: after a name, that name could be a link itself.
 */
async function readLinkTarget(file: number, link: Entry): Promise<string> {
  const target = (await readSmall(file, link, MAX_NAME_BYTES)).toString('utf-8');
  const parts = target.split('/');
  const up = parts.findIndex((part) => part !== '..');
  const depth = link.name.split('/').length - 1;
  const inside = (up < 0 ? parts.length : up) <= depth && (up < 0 || !parts.slice(up).includes('..'));
  if (target === '' || target.startsWith('/') || /[\\\0]|^[A-Za-z]:/.test(target) || !inside) {
    throw new Error(
      `Build has a link that leads out of the project: ${link.name}. ` +
        'Leave it out (excludes in appliance.json, or .dockerignore), or put a copy in its place.'
    );
  }
  return target;
}

/** Looks at what is on the disk, whatever the zip said. */
async function checkUnpacked(folder: string, links: Map<string, string>, turns: Turns): Promise<void> {
  const open = [''];
  for (let below = open.pop(); below !== undefined; below = open.pop()) {
    for (const found of fs.readdirSync(path.join(folder, below))) {
      await turns.next();
      const name = below ? `${below}/${found}` : found;
      const stat = fs.lstatSync(path.join(folder, name));
      if (stat.isDirectory()) open.push(name);
      else if (stat.isSymbolicLink() ? !links.has(name) : !stat.isFile() || stat.nlink !== 1) {
        throw new Error(`Unexpected file in the unpacked build: ${name}`);
      }
    }
  }
}

/** Follows a path below `folder` as the system would, also when its end is
 *  missing. Returns where it ends, and fails when a step leaves the folder. */
export function followInside(folder: string, name: string): string {
  const steps = stepsInside(folder, name, new PathWork(UNPACK_LIMITS.maxPathWork));
  for (let step = steps.next(); ; step = steps.next()) if (step.done) return step.value;
}

function* stepsInside(folder: string, name: string, work: PathWork): Generator<void, string> {
  const root = fs.realpathSync(folder);
  const steps = name.split('/').reverse();
  let place = root;
  for (let links = 0; steps.length > 0; ) {
    yield;
    const step = steps.pop()!;
    if (step === '' || step === '.') continue;
    const next = path.join(place, step);
    work.spend(Math.max(next.length, MIN_STEP_WORK));
    const stat = fs.lstatSync(next, { throwIfNoEntry: false });
    if (stat?.isSymbolicLink()) {
      const target = fs.readlinkSync(next);
      if (++links > 40 || path.isAbsolute(target)) throw new Error(`Build has a link that leads nowhere: ${name}`);
      steps.push(...target.split(path.sep).reverse());
      continue;
    }
    if (next !== root && !next.startsWith(root + path.sep)) {
      throw new Error(`Build has a path that leads out of the project: ${name}`);
    }
    place = next;
  }
  // The real path is found by looking at every folder from the top.
  work.spend((place.length * place.split(path.sep).length) / 2);
  if (fs.existsSync(place) && fs.realpathSync(place) !== place) {
    throw new Error(`Build has a path that leads out of the project: ${name}`);
  }
  return place;
}

async function readSmall(file: number, entry: Entry, maxBytes: number): Promise<Buffer> {
  if (entry.size > maxBytes) throw new Error(`Build has too large a file: ${entry.name}`);
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of contentOf(file, entry)) {
    size += chunk.length;
    if (size > maxBytes) throw new Error(`Build has too large a file: ${entry.name}`);
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

/** The unpacked bytes. Fails when they are not as many as stated, or changed. */
async function* contentOf(file: number, entry: Entry): AsyncGenerator<Buffer> {
  const header = readAt(file, entry.headerOffset, 30);
  if (header.readUInt32LE(0) !== 0x04034b50) throw new Error('Build zip is damaged');
  const start = entry.headerOffset + 30 + header.readUInt16LE(26) + header.readUInt16LE(28);
  let size = 0;
  let crc = 0;
  const packed = Readable.from(packedBytes(file, start, entry.packedSize));
  const inflate = entry.stored ? undefined : createInflateRaw();
  // An error while reading ends the inflating too, and so this loop.
  if (inflate) packed.on('error', (error) => inflate.destroy(error)).pipe(inflate);
  try {
    for await (const chunk of (inflate ?? packed) as AsyncIterable<Buffer>) {
      size += chunk.length;
      if (size > entry.size) break;
      crc = crc32(chunk, crc);
      yield chunk;
    }
  } finally {
    packed.destroy();
  }
  if (size !== entry.size || crc !== entry.crc) throw new Error(`Build zip is damaged: ${entry.name}`);
}

function* packedBytes(file: number, start: number, size: number): Generator<Buffer> {
  for (let at = 0; at < size; at += READ_BYTES) yield readAt(file, start + at, Math.min(READ_BYTES, size - at));
}

function readAt(file: number, position: number, length: number): Buffer {
  const buffer = Buffer.allocUnsafe(length);
  for (let done = 0; done < length; ) {
    const read = fs.readSync(file, buffer, done, length - done, position + done);
    if (read === 0) throw new Error('Build zip is damaged');
    done += read;
  }
  return buffer;
}
