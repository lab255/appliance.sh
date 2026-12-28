import { createHash, createPublicKey, verify } from 'node:crypto';

// The signed lists of files that a release has for its installers. Each release
// has one for the CLI and one for the desktop app, because their files are ready
// at different times. install.sh and install.ps1 read the same format.
//
//   appliance-install-v1
//   part cli
//   version 1.69.2
//   file <SHA-256> <size in bytes> <name>

/** The keys whose signature is accepted, as base64 of the DER public key (ECDSA
 *  P-256). install.sh and install.ps1 have the same list. docs/release.md says
 *  how to make a key and how to replace one. */
export const INSTALL_PUBLIC_KEYS = ['PLACEHOLDER-THE-OWNER-HAS-NOT-MADE-A-KEY-YET'];

export const MANIFEST_LIMIT = 64 * 1024;
export const SIGNATURE_LIMIT = 72;

export const manifestAssetName = (part) => `appliance-install-${part}.txt`;
export const signatureAssetName = (part) => `${manifestAssetName(part)}.sig`;

/** A P-256 public key, or null for anything else. */
export function installPublicKey(base64) {
  try {
    const key = createPublicKey({ key: Buffer.from(base64, 'base64'), format: 'der', type: 'spki' });
    const canonical = key.export({ format: 'der', type: 'spki' }).toString('base64') === base64;
    return canonical && key.asymmetricKeyDetails?.namedCurve === 'prime256v1' ? key : null;
  } catch {
    return null;
  }
}

/** Whether one of the keys signed exactly these bytes. */
export function isSigned(manifest, signature, publicKeys = INSTALL_PUBLIC_KEYS) {
  if (manifest.length > MANIFEST_LIMIT || signature.length > SIGNATURE_LIMIT) return false;
  return publicKeys.some((base64) => {
    const key = installPublicKey(base64);
    return key !== null && verify('sha256', manifest, key, signature);
  });
}

/** The files in a list, by name. Throws unless every byte is as expected, and the
 *  list is for this part and version. Only for a list that is signed. */
export function readManifest(manifest, { part, version }) {
  const invalid = () => new Error(`the signed list of files is not a valid one for ${part} ${version}`);
  // Only printable ASCII and line feeds, with one at the end.
  if (!manifest.every((byte) => byte === 10 || (byte >= 32 && byte <= 126)) || manifest.at(-1) !== 10) throw invalid();
  const [label, partLine, versionLine, ...lines] = manifest.toString('latin1').slice(0, -1).split('\n');
  if (label !== 'appliance-install-v1' || partLine !== `part ${part}` || versionLine !== `version ${version}`) {
    throw invalid();
  }
  const files = new Map();
  for (const line of lines) {
    const match = /^file ([0-9a-f]{64}) ([0-9]{1,12}) ([A-Za-z0-9._-]+)$/.exec(line);
    if (!match || files.has(match[3])) throw invalid();
    files.set(match[3], { sha256: match[1], size: Number(match[2]) });
  }
  return files;
}

/** Throws unless the content is what the signed list says about this file. */
export function verifyListed(files, name, content) {
  const expected = files.get(name);
  if (!expected) throw new Error(`the signed list of files does not contain ${name}`);
  const actual = createHash('sha256').update(content).digest('hex');
  if (content.length !== expected.size || actual !== expected.sha256) {
    throw new Error(
      `${name} is not the file in the signed list ` +
        `(expected ${expected.size} bytes, SHA-256 ${expected.sha256}; got ${content.length} bytes, ${actual})`
    );
  }
}
