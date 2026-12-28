// Good and bad signed lists. install.sh, install.ps1 and the npm package each have
// their own reader, and the tests of all three use these, so that they agree.
import { createHash, generateKeyPairSync, sign } from 'node:crypto';

/** A key only for tests. */
export function testKey() {
  const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  return {
    publicKey: publicKey.export({ format: 'der', type: 'spki' }).toString('base64'),
    pem: privateKey.export({ format: 'pem', type: 'sec1' }),
    sign: (content) => sign('sha256', content, privateKey),
    /** r and s without DER, which is another format for the same signature. */
    signRaw: (content) => sign('sha256', content, { key: privateKey, dsaEncoding: 'ieee-p1363' }),
  };
}

export const fileLine = (name, content) =>
  `file ${createHash('sha256').update(content).digest('hex')} ${Buffer.byteLength(content)} ${name}\n`;

export const manifestText = (part, version, files) =>
  `appliance-install-v1\npart ${part}\nversion ${version}\n${files.map(([name, content]) => fileLine(name, content)).join('')}`;

/** `[what, list, signature?]` for a list of one file that must be refused. The
 *  test signs the list itself when there is no signature. */
export function badManifests({ part, version, name, content, key }) {
  const good = manifestText(part, version, [[name, content]]);
  const line = fileLine(name, content);
  const [, hash, size] = line.trim().split(' ');
  const otherPart = part === 'cli' ? 'desktop' : 'cli';
  const changed = (from, to) => good.replace(from, () => to);
  return [
    ['another purpose', changed('install-v1', 'install-v2')],
    ['the other part', changed(`part ${part}`, `part ${otherPart}`)],
    ['another version', changed(`version ${version}`, 'version 9.9.9')],
    ['a version that only starts the same', changed(`version ${version}`, `version ${version}0`)],
    ['no version', changed(`version ${version}\n`, '')],
    ['two versions', changed(`version ${version}\n`, `version ${version}\nversion ${version}\n`)],
    [
      'the first lines in another order',
      changed(`part ${part}\nversion ${version}`, `version ${version}\npart ${part}`),
    ],
    ['an empty line before it', `\n${good}`],
    ['an empty line in it', changed('file', '\nfile')],
    ['an empty line after it', `${good}\n`],
    ['no line feed at the end', good.trimEnd()],
    ['Windows line ends', good.replaceAll('\n', '\r\n')],
    ['a byte order mark', `\ufeff${good}`],
    ['a character that is not ASCII', `${good}file ${hash} 1 \u00e4\n`],
    ['a zero byte', `${good}\0\n`],
    ['a zero byte in a line', changed(name, `${name}\0`)],
    ['a tab for a space', changed(` ${size} `, `\t${size} `)],
    ['two spaces', changed(` ${size} `, `  ${size} `)],
    ['a space at the end', changed(`${name}\n`, `${name} \n`)],
    ['a line of another kind', `${good}note hello\n`],
    ['a comment', `${good}# hello\n`],
    ['the file twice', good + line],
    ['the file twice with another checksum', `${good}file ${'0'.repeat(64)} ${size} ${name}\n`],
    ['another file twice', `${good}${fileLine('other', 'x').repeat(2)}`],
    ['a checksum in capitals', changed(hash, hash.toUpperCase().replace(/^\d*$/, 'A'))],
    ['a short checksum', changed(hash, hash.slice(1))],
    ['a negative size', changed(` ${size} `, ` -${size} `)],
    ['a size with 13 digits', changed(` ${size} `, ` ${size.padStart(13, '0')} `)],
    ['a name with a folder', `${good}${fileLine('../x', 'x')}`],
    ['no line for the file', changed(name, 'other')],
    ['a name in another case', changed(name, name.toUpperCase())],
    ['another checksum', changed(hash, 'f'.repeat(64))],
    ['a larger size', changed(` ${size} `, ` ${Number(size) + 1} `)],
    ['a smaller size', changed(` ${size} `, ` ${Number(size) - 1} `)],
    ['more than 64 KiB', good + fileLine('a'.repeat(1000), 'x').repeat(70)],
    ['nothing in it', ''],
    ['the signature of another key', good, testKey().sign(good)],
    ['the signature of another list', good, key.sign(`${good}x`)],
    ['a signature in another format', good, key.signRaw(good)],
    ['a signature with something behind it', good, Buffer.concat([key.sign(good), Buffer.from([0])])],
    ['half a signature', good, key.sign(good).subarray(0, 35)],
    ['an empty signature', good, Buffer.alloc(0)],
    ['a signature of zeros', good, Buffer.from('3006020100020100', 'hex')],
    ['a text for a signature', good, Buffer.from('Verified OK\n')],
  ];
}
