import { crc32, deflateRawSync } from 'node:zlib';

export interface Item {
  name: string;
  data?: string | Buffer;
  /** With the type, as in `0o100644`; 0 for a zip without modes. */
  mode?: number;
  stored?: boolean;
  /** What the zip states instead of the real size. */
  size?: number;
  crc?: number;
  flags?: number;
}

export const link = (name: string, target: string): Item => ({ name, data: target, mode: 0o120777 });
export const folder = (name: string): Item => ({ name: `${name}/`, mode: 0o040755 });

/** A zip with these entries, also ones that a packing tool would not make. */
export const zip = (...items: Item[]): Buffer => pack(items, false);
/** The same with the end records of ZIP64, as archiver writes them from 65,536 entries on. */
export const zip64 = (...items: Item[]): Buffer => pack(items, true);

function pack(items: Item[], large: boolean): Buffer {
  const parts: Buffer[] = [];
  const list: Buffer[] = [];
  let offset = 0;
  for (const item of items) {
    const data = Buffer.from(item.data ?? '');
    const packed = item.stored ? data : deflateRawSync(data);
    const name = Buffer.from(item.name);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(name.length, 26);
    const entry = Buffer.alloc(46);
    entry.writeUInt32LE(0x02014b50, 0);
    entry.writeUInt16LE(3 << 8, 4);
    entry.writeUInt16LE(item.flags ?? 0, 8);
    entry.writeUInt16LE(item.stored ? 0 : 8, 10);
    entry.writeUInt16LE((12 << 11) | (30 << 5) | 2, 12);
    entry.writeUInt16LE((45 << 9) | (3 << 5) | 4, 14);
    entry.writeUInt32LE(item.crc ?? crc32(data), 16);
    entry.writeUInt32LE(packed.length, 20);
    entry.writeUInt32LE(item.size ?? data.length, 24);
    entry.writeUInt16LE(name.length, 28);
    entry.writeUInt32LE(((item.mode ?? 0o100644) << 16) >>> 0, 38);
    entry.writeUInt32LE(offset, 42);
    parts.push(local, name, packed);
    list.push(entry, name);
    offset += 30 + name.length + packed.length;
  }
  const size = list.reduce((sum, { length }) => sum + length, 0);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(large ? 0xffff : items.length, 8);
  end.writeUInt16LE(large ? 0xffff : items.length, 10);
  end.writeUInt32LE(large ? 0xffffffff : size, 12);
  end.writeUInt32LE(large ? 0xffffffff : offset, 16);
  const record = Buffer.alloc(large ? 56 + 20 : 0);
  if (large) {
    record.writeUInt32LE(0x06064b50, 0);
    record.writeBigUInt64LE(44n, 4);
    record.writeBigUInt64LE(BigInt(items.length), 24);
    record.writeBigUInt64LE(BigInt(items.length), 32);
    record.writeBigUInt64LE(BigInt(size), 40);
    record.writeBigUInt64LE(BigInt(offset), 48);
    record.writeUInt32LE(0x07064b50, 56);
    record.writeBigUInt64LE(BigInt(offset + size), 64);
    record.writeUInt32LE(1, 72);
  }
  return Buffer.concat([...parts, ...list, record, end]);
}
