import { createHash, timingSafeEqual } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { credentialHelperContentDigest } from './authenticode.mjs';

const SHA256_PATTERN = /^[0-9a-f]{64}$/;

export function credentialHelperAssetName(triple) {
  const extension = triple.includes('windows') ? '.exe' : '';
  return `appliance-credhelper-${triple}${extension}`;
}

export function credentialHelperInstallPath(packageDirectory, platform) {
  const extension = platform === 'win32' ? '.exe' : '';
  return path.join(packageDirectory, 'bin', `appliance-credhelper${extension}`);
}

export function expectedCredentialHelperDigest(manifest, triple) {
  const digest = manifest?.digests?.[triple];
  if (typeof digest !== 'string' || !SHA256_PATTERN.test(digest) || /^0+$/.test(digest)) {
    throw new Error(`published package has no valid baked SHA-256 for appliance-credhelper-${triple}`);
  }
  return digest;
}

/**
 * Verify a fully downloaded helper before it reaches its canonical filename.
 * Every failure removes the candidate so a caller cannot accidentally execute
 * an unverified partial or mismatched binary.
 */
export function verifyDownloadedSha256(filePath, expectedDigest) {
  try {
    if (!SHA256_PATTERN.test(expectedDigest)) {
      throw new Error('expected credential-helper SHA-256 is malformed');
    }
    // An Authenticode-signed helper is compared on its unsigned content: the
    // pin predates the (non-deterministic) signature. See authenticode.mjs.
    const { digest: actualDigest } = credentialHelperContentDigest(fs.readFileSync(filePath), createHash);
    const actual = Buffer.from(actualDigest, 'hex');
    const expected = Buffer.from(expectedDigest, 'hex');
    if (!timingSafeEqual(actual, expected)) {
      throw new Error(`credential-helper SHA-256 mismatch (expected ${expectedDigest}, got ${actualDigest})`);
    }
    return actualDigest;
  } catch (error) {
    fs.rmSync(filePath, { force: true });
    throw error;
  }
}

/** The release file with one `<sha256>  <file name>` line for each CLI file. */
export const CLI_CHECKSUMS_ASSET = 'checksums-cli.txt';

/** The checksum that a list in the format of `sha256sum` has for one file.
 *  Throws unless there is exactly one valid line for it. */
export function digestFromChecksums(text, assetName) {
  const digests = text.split(/\r?\n/).flatMap((line) => {
    const match = /^(\S+) [ *](?:\.\/)?(.+)$/.exec(line);
    return match?.[2] === assetName ? [match[1]] : [];
  });
  if (digests.length !== 1 || !SHA256_PATTERN.test(digests[0])) {
    throw new Error(`the release has no valid SHA-256 checksum for ${assetName}`);
  }
  return digests[0];
}

/** Compare a downloaded file with its checksum. Removes the file when they
 *  differ, so that it cannot be started by accident. */
export function verifyFileSha256(filePath, expectedDigest) {
  const actual = createHash('sha256').update(fs.readFileSync(filePath)).digest('hex');
  if (actual !== expectedDigest) {
    fs.rmSync(filePath, { force: true });
    throw new Error(`SHA-256 mismatch for the downloaded program (expected ${expectedDigest}, got ${actual})`);
  }
}
