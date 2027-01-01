import * as fs from 'node:fs';
import * as path from 'node:path';
import { pipeline } from 'node:stream/promises';
import archiver from 'archiver';
import { applianceV2Input, checkManifest, withoutNotes, type ApplianceV2 } from '@appliance.sh/sdk';
import { isPathContained } from './bundle-read.js';
import { canonicalJsonBytes, computeBundleDigest, type BundleDigestEntry } from './bundle-digest.js';
import { readDevSigningKey, signEnvelope } from './bundle-sign.js';
import { ManifestError } from './manifest-error.js';
import { leadsOut } from './project-file.js';
import { replaceFile } from './temp-folder.js';

export interface BundleFileInput {
  path: string;
  data?: Uint8Array;
  sourcePath?: string;
}

export interface WriteBundleOptions {
  outputPath: string;
  manifest: unknown;
  files: BundleFileInput[];
  signingKeyPath?: string;
  /** Looks at the written file before it takes the place of `outputPath`. */
  check?: (file: string) => void;
  /** The folder of the project, when the file goes there: no link leads it out. */
  within?: string;
}

export interface WriteBundleResult {
  outputPath: string;
  sizeBytes: number;
  digest: `sha256:${string}`;
  keyId?: `ed25519:sha256:${string}`;
  manifest: ApplianceV2;
}

/** Write the deterministic-content runnable layout from RFC 0001. */
export async function writeBundle(options: WriteBundleOptions): Promise<WriteBundleResult> {
  const signingKey = options.signingKeyPath ? readDevSigningKey(options.signingKeyPath) : undefined;
  const manifestWithPublisherKey = signingKey
    ? attachPublisherKeyId(options.manifest, signingKey.keyId)
    : options.manifest;
  const parsed = applianceV2Input.safeParse(manifestWithPublisherKey);
  if (!parsed.success) {
    const problems = withoutNotes(checkManifest(manifestWithPublisherKey, { isAppFile: true }));
    throw new ManifestError('appliance.json', problems);
  }

  // Zod defaults leave optional properties present with value undefined in a
  // few transformed objects. Reduce to the strict JSON data model before JCS.
  const manifest = JSON.parse(JSON.stringify(parsed.data)) as ApplianceV2;
  const entries: BundleDigestEntry[] = [{ path: 'appliance.json', data: canonicalJsonBytes(manifest) }];
  const seen = new Set(['appliance.json', 'digest', 'signature.sig']);
  for (const file of options.files) {
    validateOutputPath(file.path);
    if (seen.has(file.path)) throw new Error(`Duplicate or reserved bundle path: ${file.path}`);
    seen.add(file.path);
    if ((file.data === undefined) === (file.sourcePath === undefined)) {
      throw new Error(`Bundle file ${file.path} must provide exactly one of data or sourcePath.`);
    }
    let data: Buffer;
    if (file.sourcePath !== undefined) {
      const stat = fs.lstatSync(file.sourcePath);
      if (!stat.isFile() || stat.isSymbolicLink())
        throw new Error(`Bundle source must be a regular file: ${file.sourcePath}`);
      data = fs.readFileSync(file.sourcePath);
    } else {
      data = Buffer.from(file.data!);
    }
    entries.push({ path: file.path, data });
  }

  const digest = computeBundleDigest(entries);
  const signature = signingKey ? signEnvelope({ digest }, 'bundle', signingKey) : undefined;
  const outputPath = path.resolve(options.outputPath);
  fs.mkdirSync(path.dirname(outputPath), { recursive: true });
  // Images are large and mostly compressed already: 9 takes four times as
  // long as 6 to save a few percent.
  const archive = archiver('zip', { zlib: { level: 6 } });
  for (const entry of entries) archive.append(Buffer.from(entry.data), { name: entry.path, mode: 0o600 });
  archive.append(`${digest}\n`, { name: 'digest', mode: 0o600 });
  if (signature) {
    archive.append(`${canonicalJsonBytes(signature).toString('utf8')}\n`, { name: 'signature.sig', mode: 0o600 });
  }
  await writeArchive(archive, outputPath, options);

  return {
    outputPath,
    sizeBytes: fs.statSync(outputPath).size,
    digest,
    keyId: signingKey?.keyId,
    manifest,
  };
}

function refuseOutputOutside(folder: string, file: string): void {
  if (!leadsOut(folder, file)) return;
  throw new Error(
    `${file} is a link to a place outside this folder, so nothing is written there. Choose another output file.`
  );
}

/** The folder that an output file has to stay in: the project's, when it is named to be there. */
export function outputFolder(projectDir: string, outputPath: string): string | undefined {
  const file = path.resolve(outputPath);
  const isThere = [path.resolve(projectDir), fs.realpathSync.native(projectDir)].some((folder) =>
    isPathContained(folder, file)
  );
  if (!isThere) return undefined;
  refuseOutputOutside(projectDir, file);
  return projectDir;
}

/** Finish an archive as `destination`, which is replaced only by a whole one. */
export async function writeArchive(
  archive: archiver.Archiver,
  destination: string,
  { check, within }: Pick<WriteBundleOptions, 'check' | 'within'> = {}
): Promise<void> {
  // Looked at now, and not before a build that takes minutes.
  if (within) refuseOutputOutside(within, destination);
  await replaceFile(destination, async (file) => {
    const output = fs.createWriteStream(file);
    const closed = new Promise<void>((resolve) => output.once('close', () => resolve()));
    try {
      await Promise.all([pipeline(archive, output), archive.finalize()]);
    } finally {
      await closed; // the file is moved or deleted now
    }
    check?.(file);
  });
}

function attachPublisherKeyId(manifest: unknown, keyId: string): unknown {
  if (!isRecord(manifest) || !isRecord(manifest.publisher)) {
    throw new Error('Signed runnable manifests require publisher.name.');
  }
  if (manifest.publisher.keyId !== undefined && manifest.publisher.keyId !== keyId) {
    throw new Error(`Manifest publisher.keyId does not match signing key (${keyId}).`);
  }
  return { ...manifest, publisher: { ...manifest.publisher, keyId } };
}

function validateOutputPath(entryPath: string): void {
  const bytes = Buffer.byteLength(entryPath, 'utf8');
  const segments = entryPath.split('/');
  if (
    bytes === 0 ||
    bytes > 240 ||
    entryPath.startsWith('/') ||
    entryPath.includes('\\') ||
    entryPath.includes('\0') ||
    /^[A-Za-z]:/.test(entryPath) ||
    segments.some((segment) => segment === '' || segment === '.' || segment === '..')
  ) {
    throw new Error(`Unsafe bundle path: ${JSON.stringify(entryPath)}`);
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
