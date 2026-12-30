// The rights (entitlements) that the programs in a Mac app are signed with.
//
// macOS keeps them twice in a signature, as XML and as DER, and which of the two
// it goes by depends on its version. So both are read, and have to say the same.
// codesign prints nothing for a program without any, and also when it could not
// read them. The hashes that the signature has for the two tell which it is.

import { spawnSync } from 'node:child_process';
import { closeSync, openSync, readdirSync, readSync } from 'node:fs';
import { join, relative } from 'node:path';

const codesign = (...args) => {
  // It prints a hash for each few kilobytes of a program.
  const { status, stdout, stderr, error } = spawnSync('codesign', args, { maxBuffer: 2 ** 28 });
  if (status !== 0) throw new Error(`codesign: ${error?.message ?? stderr}`);
  return { stdout, stderr: String(stderr) };
};

/** What the signature of a program says, as codesign prints it. */
export const readSignature = (file) => ({
  about: codesign('-d', '-vvvvvv', file).stderr,
  xml: codesign('-d', '--entitlements', '-', '--xml', file).stdout,
  der: codesign('-d', '--entitlements', '-', '--der', file).stdout,
});

/** Its rights, each of which is only on. Anything else than that is an error, as is what can’t be read. */
export function rightsIn({ about, xml, der }) {
  if (!/^CodeDirectory .*flags=0x[0-9a-f]+\([^)]*\bruntime\b/m.test(about))
    throw new Error('it is not signed with the hardened runtime');
  // The second is always there, so these are what was asked for.
  const hash = (slot) => about.match(new RegExp(`^\\s+-${slot}=([0-9a-f]+)$`, 'm'))?.[1];
  if (!hash(2)) throw new Error('its signature can’t be read');
  const has = (slot) => /[^0]/.test(hash(slot) ?? '0');
  const read = (form, slot, bytes, its) => {
    if (has(slot) !== bytes.length > 0)
      throw new Error(`its rights as ${form} ${has(slot) ? 'can’t be read' : 'are not signed'}`);
    return bytes.length ? its(bytes).sort() : [];
  };
  const [one, other] = [read('XML', 5, xml, fromXml), read('DER', 7, der, fromDer)];
  if (one.join() !== other.join()) throw new Error(`its rights are “${one}” as XML, but “${other}” as DER`);
  return one;
}

function fromXml(bytes) {
  const [, inner] = String(bytes).match(/<plist[^>]*>\s*<dict>(.*)<\/dict>\s*<\/plist>\s*$/s) ?? [];
  const each = /\s*<key>([^<]+)<\/key>\s*<true\s*\/>\s*/g;
  if (inner === undefined || inner.replace(each, '') !== '') throw new Error(`its rights are not only on: ${bytes}`);
  return [...inner.matchAll(each)].map((match) => match[1]);
}

/** [APPLICATION 16] { 1, [CONTEXT 16] { SEQUENCE { UTF8String, TRUE } … } } */
function fromDer(bytes) {
  const wrong = () => new Error(`its rights are not only on: ${bytes.toString('hex')}`);
  /** The values in there, which have to fill it. */
  const parts = (from) => {
    const found = [];
    for (let at = 0; at < from.length; ) {
      const tag = from[at++];
      let length = from[at++];
      if (length > 0x82 || length === 0x80) throw wrong();
      if (length > 0x80) {
        const size = length - 0x80;
        length = from.subarray(at, at + size).reduce((sum, byte) => sum * 256 + byte, 0);
        at += size;
      }
      if (!(at + length <= from.length)) throw wrong();
      found.push([tag, from.subarray(at, (at += length))]);
    }
    return found;
  };
  const only = (list, ...tags) => {
    if (list.length !== tags.length || list.some(([tag], i) => tag !== tags[i])) throw wrong();
    return list.map(([, value]) => value);
  };
  const [whole] = only(parts(bytes), 0x70);
  const [version, dictionary] = only(parts(whole), 0x02, 0xb0);
  if (version.toString('hex') !== '01') throw wrong();
  return parts(dictionary).map((entry) => {
    const [pair] = only([entry], 0x30);
    const [key, value] = only(parts(pair), 0x0c, 0x01);
    if (value.toString('hex') !== 'ff') throw wrong();
    return key.toString();
  });
}

/** The files in a folder that macOS runs, or loads into what it runs. */
export function programsIn(folder) {
  const isProgram = (file) => {
    const start = Buffer.alloc(4);
    const open = openSync(file);
    readSync(open, start);
    closeSync(open);
    return /^(cffaedfe|cefaedfe|cafebabe|cafebabf)$/.test(start.toString('hex'));
  };
  return readdirSync(folder, { recursive: true, withFileTypes: true })
    .filter((file) => file.isFile())
    .map((file) => join(file.parentPath, file.name))
    .filter(isProgram)
    .map((file) => relative(folder, file))
    .sort();
}

/** That a folder has these programs and no others, each with exactly these rights. */
export function checkRights(folder, expected) {
  const [found, known] = [programsIn(folder), Object.keys(expected).sort()];
  if (found.join('\n') !== known.join('\n'))
    throw new Error(`the programs in ${folder} are ${found.join(', ')}, not ${known.join(', ')}`);
  for (const [program, rights] of Object.entries(expected)) {
    let its;
    try {
      its = rightsIn(readSignature(join(folder, program)));
    } catch (error) {
      throw new Error(`${program}: ${error.message}`, { cause: error });
    }
    if (its.join() !== [...rights].sort().join())
      throw new Error(`${program} has the rights “${its.join(', ')}”, not “${rights.join(', ')}”`);
  }
}
