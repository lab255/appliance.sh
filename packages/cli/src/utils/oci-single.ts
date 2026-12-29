import * as fs from 'node:fs';
import { DEFAULT_BUNDLE_LIMITS } from './bundle-read.js';
import { blobForDigest, isRecord, parseJson, plainPlatform, readLayout, type TarEntry } from './bundle-oci.js';

// Docker writes an image in more than one form: with its manifest named in
// `index.json`, or one level deeper, in an index of its own beside those of
// other platforms and of attestations. A package always gets the first form,
// with one image, so that every version of Appliance can read it.

const MANIFEST_TYPES = [
  'application/vnd.oci.image.manifest.v1+json',
  'application/vnd.docker.distribution.manifest.v2+json',
];
const INDEX_TYPES = [
  'application/vnd.oci.image.index.v1+json',
  'application/vnd.docker.distribution.manifest.list.v2+json',
];

interface Descriptor {
  digest: string;
  size: number;
  mediaType?: unknown;
  platform?: unknown;
  annotations?: unknown;
}

/** Write the one image for `platform` in the OCI tar `source` to `destination`. */
export function writeSingleImage(
  source: string,
  platform: string,
  destination: string,
  limit = DEFAULT_BUNDLE_LIMITS.maxEntryBytes
): void {
  // All of it is read into memory, so this comes first.
  if (fs.statSync(source).size > limit) {
    throw new Error(
      `The image file is larger than the ${limit / 1024 ** 3} GiB that a package takes. ` +
        `If it has other images or platforms, save only the one for ${platform}.`
    );
  }
  const parts = singleImage(readWhole(source), platform);
  const file = fs.openSync(destination, 'w', 0o600);
  try {
    for (const part of parts) fs.writeFileSync(file, part);
  } finally {
    fs.closeSync(file);
  }
}

/** The parts of a tar with only the image for `platform` in the OCI tar `data`. */
export function singleImage(data: Buffer, platform: string): Buffer[] {
  const { entries, manifests } = readLayout(data);
  const found = new Map<string, { type: string; blobs: Descriptor[] }>();
  const others = new Set<string>();

  const look = (value: unknown, nested: boolean): void => {
    const descriptor = asDescriptor(value);
    if (isAttestation(descriptor)) return;
    const named = platformOf(descriptor.platform);
    // Docker names the platforms that it did not fetch, too.
    if (named && named !== plainPlatform(platform)) return void others.add(named);
    const content = parseJson(readBlob(entries, descriptor), 'OCI image manifest');
    if (!isRecord(content)) throw new Error(`OCI image manifest is not an object: ${descriptor.digest}`);
    const isIndex = 'manifests' in content;
    const type = descriptor.mediaType ?? content.mediaType ?? (isIndex ? INDEX_TYPES : MANIFEST_TYPES)[0];
    if (
      isIndex === 'config' in content ||
      !(isIndex ? INDEX_TYPES : MANIFEST_TYPES).includes(String(type)) ||
      (content.mediaType !== undefined && content.mediaType !== type)
    ) {
      throw new Error(`OCI tar has an entry that is not plainly an image or an index: ${descriptor.digest}`);
    }
    if (isIndex) {
      if (nested || !Array.isArray(content.manifests)) throw new Error('OCI tar has its images too deep to read.');
      for (const each of content.manifests) look(each, true);
      return;
    }
    const config = asDescriptor(content.config);
    const about = parseJson(readBlob(entries, config), 'OCI image config');
    const actual = platformOf(about);
    if (!actual) throw new Error('OCI image config must declare os and architecture.');
    if (actual !== plainPlatform(platform)) {
      if (named) throw new Error(`OCI image is for ${actual}, but the tar says ${named}.`);
      return void others.add(actual);
    }
    if (!Array.isArray(content.layers)) throw new Error('OCI image manifest must list its layers.');
    found.set(descriptor.digest, {
      type: String(type),
      blobs: [descriptor, config, ...content.layers.map(asDescriptor)],
    });
  };
  for (const each of manifests) look(each, false);

  if (found.size === 0) {
    const only = others.size ? ` It has ${[...others].sort().join(', ')}.` : '';
    throw new Error(`The image file has no image for ${platform}.${only} Build or save it for ${platform}.`);
  }
  if (found.size > 1) {
    throw new Error(
      `The image file has ${found.size} images for ${platform}, and a package takes one. Save only the one for the app ` +
        `(docker save <image> -o <file>), or give the name of the image to --image instead of a file.`
    );
  }
  const [[digest, { type, blobs }]] = found;
  const index = {
    schemaVersion: 2,
    mediaType: INDEX_TYPES[0],
    manifests: [
      {
        mediaType: type,
        digest,
        size: blobs[0].size,
        // A tag, for the app's own name to go before it. An image without one
        // gets no name when it is unpacked, and does not start.
        annotations: { 'org.opencontainers.image.ref.name': 'latest' },
      },
    ],
  };
  const files = new Map<string, Buffer>([
    ['oci-layout', Buffer.from('{"imageLayoutVersion":"1.0.0"}')],
    ['index.json', Buffer.from(JSON.stringify(index))],
  ]);
  for (const blob of blobs) files.set(`blobs/sha256/${blob.digest.slice('sha256:'.length)}`, readBlob(entries, blob));
  return [...files]
    .flatMap(([name, bytes]) => [
      tarHeader(name, bytes.length),
      bytes,
      Buffer.alloc((512 - (bytes.length % 512)) % 512),
    ])
    .concat(Buffer.alloc(1024));
}

function asDescriptor(value: unknown): Descriptor {
  if (!isRecord(value) || typeof value.digest !== 'string' || !Number.isSafeInteger(value.size)) {
    throw new Error('OCI tar has a descriptor without a digest or size.');
  }
  return value as unknown as Descriptor;
}

function readBlob(entries: Map<string, TarEntry>, { digest, size }: Descriptor): Buffer {
  const bytes = blobForDigest(entries, digest);
  if (bytes.length !== size) throw new Error(`OCI blob size mismatch: ${digest}`);
  return bytes;
}

/** What Docker adds about how an image was made. It is no image. */
function isAttestation({ annotations, platform }: Descriptor): boolean {
  return (
    (isRecord(annotations) && annotations['vnd.docker.reference.type'] === 'attestation-manifest') ||
    platformOf(platform) === 'unknown/unknown'
  );
}

function platformOf(value: unknown): string | undefined {
  if (!isRecord(value) || typeof value.os !== 'string' || typeof value.architecture !== 'string') return undefined;
  const variant = typeof value.variant === 'string' && value.variant ? `/${value.variant}` : '';
  return plainPlatform(`${value.os}/${value.architecture}${variant}`);
}

/** `readFileSync` ends at 2 GiB. */
function readWhole(source: string): Buffer {
  const file = fs.openSync(source, 'r');
  try {
    const data = Buffer.allocUnsafe(fs.fstatSync(file).size);
    let at = 0;
    while (at < data.length) {
      const read = fs.readSync(file, data, at, Math.min(data.length - at, 1 << 30), at);
      if (read === 0) throw new Error(`The image file became shorter while it was read: ${source}`);
      at += read;
    }
    return data;
  } finally {
    fs.closeSync(file);
  }
}

function tarHeader(name: string, size: number): Buffer {
  const header = Buffer.alloc(512);
  const octal = (value: number, length: number) => `${value.toString(8).padStart(length - 1, '0')}\0`;
  header.write(name);
  header.write(octal(0o644, 8) + octal(0, 8) + octal(0, 8) + octal(size, 12) + octal(0, 12), 100);
  header.write('        0', 148);
  header.write('ustar\x0000', 257);
  header.write(
    `${header
      .reduce((sum, byte) => sum + byte, 0)
      .toString(8)
      .padStart(6, '0')}\0 `,
    148
  );
  return header;
}
