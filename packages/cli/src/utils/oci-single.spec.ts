import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { gunzipSync } from 'node:zlib';
import { applianceV2Input } from '@appliance.sh/sdk';
import { afterEach, describe, expect, it } from 'vitest';
import { packageRunnableAppliance } from './build-package.js';
import { makeTar, sha256, tinyOciTar } from './bundle-oci-fixture.js';
import { readLayout, validateOciImageTar } from './bundle-oci.js';
import { verifyBundle } from './bundle-read.js';
import { singleImage, writeSingleImage } from './oci-single.js';

/** A file that Docker 29.5 itself wrote: `docker save` with each of its two
 *  image stores, with two platforms, and an export of `docker buildx build`. */
const real = (name: string) => gunzipSync(fs.readFileSync(new URL(`fixtures/${name}.tar.gz`, import.meta.url)));
const nested = real('docker-29-nested');
const flat = real('docker-29-flat');
const multi = real('docker-29-multi');
const buildx = real('buildx');

type Json = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
const blob = (digest: string) => `blobs/sha256/${digest.replace('sha256:', '')}`;
const filesOf = (tar: Buffer) => new Map([...readLayout(tar).entries].map(([name, { data }]) => [name, data]));
const json = (files: Map<string, Buffer>, name: string): Json => JSON.parse(String(files.get(name)));
const pack = (files: Map<string, Buffer>) => makeTar([...files]);
const single = (tar: Buffer, platform = 'linux/arm64') => Buffer.concat(singleImage(tar, platform));

/** Put changed JSON in place of the blob that `descriptor` names. */
function put(files: Map<string, Buffer>, descriptor: Json, value: unknown): void {
  const bytes = Buffer.from(JSON.stringify(value));
  Object.assign(descriptor, { digest: `sha256:${sha256(bytes)}`, size: bytes.length });
  files.set(blob(descriptor.digest), bytes);
}

/** Change what `index.json` names, and the index inside of it. */
function edit(tar: Buffer, change: (list: Json[], top: Json[], files: Map<string, Buffer>) => void): Buffer {
  const files = filesOf(tar);
  const outer = json(files, 'index.json');
  const inner = json(files, blob(outer.manifests[0].digest));
  change(inner.manifests, outer.manifests, files);
  put(files, outer.manifests[0], inner);
  files.set('index.json', Buffer.from(JSON.stringify(outer)));
  return pack(files);
}

describe('the image file in a package', () => {
  it.each([
    ['one level deeper', nested, 'linux/arm64'],
    ['flat', flat, 'linux/arm64'],
    ['with two platforms, one', multi, 'linux/arm64'],
    ['with two platforms, the other', multi, 'linux/amd64'],
    ['from buildx, without a tag', buildx, 'linux/arm64'],
  ])('is flat, with one tagged image and only its files, from one that is %s', (_name, tar, platform) => {
    const made = single(tar, platform);
    // The check of the versions before, which reads the flat form only.
    expect(() => validateOciImageTar(made, platform)).not.toThrow();
    const files = filesOf(made);
    const { manifests } = json(files, 'index.json');
    expect(manifests).toHaveLength(1);
    expect(manifests[0].mediaType).toContain('manifest.v1+json');
    expect(manifests[0].annotations).toEqual({ 'org.opencontainers.image.ref.name': 'latest' });
    const manifest = json(files, blob(manifests[0].digest));
    const wanted = [manifests[0], manifest.config, ...manifest.layers].map(({ digest }) => blob(digest));
    expect([...files.keys()]).toEqual(['oci-layout', 'index.json', ...wanted]);
    for (const name of wanted) expect(files.get(name)).toEqual(filesOf(tar).get(name));
    expect(single(made, platform)).toEqual(made);
  });

  it('needs the change: the deeper form is not read by the versions before', () => {
    expect(() => validateOciImageTar(nested, 'linux/arm64')).toThrow('no readable image manifest');
    expect(() => validateOciImageTar(multi, 'linux/arm64')).toThrow('no readable image manifest');
    expect(() => validateOciImageTar(flat, 'linux/arm64')).not.toThrow();
  });

  it('does not need the files of platforms that Docker did not fetch', () => {
    const files = filesOf(multi);
    const inner = json(files, blob(json(files, 'index.json').manifests[0].digest));
    for (const { digest, platform } of inner.manifests)
      if (platform.architecture !== 'arm64') files.delete(blob(digest));
    expect(single(pack(files))).toEqual(single(multi));
    expect(() => single(pack(files), 'linux/amd64')).toThrow('is missing blobs/sha256/');
  });

  it('takes one image with two names, and refuses two images', () => {
    const twice = (list: Json[], top: Json[]) => {
      const other = list.find((each) => each.platform.architecture === 'arm64')!;
      top.push({ ...other, annotations: { 'org.opencontainers.image.ref.name': 'other' } });
    };
    expect(single(edit(nested, twice))).toEqual(single(nested));
    const two = edit(nested, (list, _top, files) => {
      const other = { ...list[0] };
      put(files, other, { ...json(files, blob(other.digest)), annotations: { other: 'yes' } });
      list.push(other);
    });
    expect(() => single(two)).toThrow(/has 2 images for linux\/arm64, .* or give the name of the image to --image/);
  });

  it('refuses a file without the platform, and says what it has', () => {
    expect(() => single(nested, 'linux/amd64')).toThrow('no image for linux/amd64. It has linux/arm64.');
    expect(() => single(tinyOciTar('linux/amd64'))).toThrow('no image for linux/arm64. It has linux/amd64.');
    const onlyAttestations = edit(nested, (list) => list.splice(0, 1));
    expect(() => single(onlyAttestations)).toThrow('no image for linux/arm64.');
  });

  it('ignores an attestation known by its mark or its platform', () => {
    for (const drop of ['annotations', 'platform']) {
      const marked = edit(multi, (list) => {
        const found = list.filter(({ platform }) => platform.architecture === 'unknown');
        expect(found).toHaveLength(2);
        for (const each of found) delete each[drop];
      });
      expect(single(marked)).toEqual(single(multi));
    }
  });

  it('refuses a platform that is not that of the image', () => {
    const wrong = edit(multi, (list) => {
      for (const each of list) if (each.platform.architecture === 'amd64') each.platform.architecture = 'arm64';
    });
    expect(() => single(wrong)).toThrow('is for linux/amd64, but the tar says linux/arm64');
  });

  it('reads one level deeper, and not two', () => {
    const deeper = edit(nested, (list, top) => {
      const { mediaType, digest, size } = top[0];
      list.splice(0, list.length, { mediaType, digest, size });
    });
    expect(() => single(deeper)).toThrow('too deep');
  });

  const levels: [string, (list: Json[], top: Json[], files: Map<string, Buffer>, wrong: Json) => void][] = [
    ['the index', (_list, top, _files, wrong) => Object.assign(top[0], wrong)],
    ['the manifest', (list, _top, _files, wrong) => Object.assign(list[0], wrong)],
    ...(['config', 'layer'] as const).map((part): (typeof levels)[number] => [
      `the ${part}`,
      (list, _top, files, wrong) => {
        const manifest = json(files, blob(list[0].digest));
        Object.assign(part === 'config' ? manifest.config : manifest.layers[0], wrong);
        put(files, list[0], manifest);
      },
    ]),
  ];
  it.each(levels)('refuses a wrong size, digest or content of %s', (_name, change) => {
    const files = filesOf(nested);
    const withTop = (wrong: Json): Buffer => {
      // The top entry is not put again: `edit` would correct it.
      const outer = json(files, 'index.json');
      const inner = json(files, blob(outer.manifests[0].digest));
      const copy = new Map(files);
      change(inner.manifests, outer.manifests, copy, {});
      put(copy, outer.manifests[0], inner);
      change(inner.manifests, outer.manifests, copy, wrong);
      if (_name !== 'the index') put(copy, outer.manifests[0], inner);
      copy.set('index.json', Buffer.from(JSON.stringify(outer)));
      return pack(copy);
    };
    expect(() => single(withTop({}))).not.toThrow();
    expect(() => single(withTop({ size: 1 }))).toThrow('size mismatch');
    expect(() => single(withTop({ size: undefined }))).toThrow('without a digest or size');
    expect(() => single(withTop({ digest: `sha256:${'0'.repeat(64)}` }))).toThrow('is missing');
    expect(() => single(withTop({ digest: 'sha256:../../x' }))).toThrow('malformed');
  });

  it('refuses a file whose content is not that of its digest', () => {
    for (const name of filesOf(single(nested)).keys()) {
      if (!name.startsWith('blobs/')) continue;
      const files = filesOf(nested);
      files.set(name, Buffer.concat([files.get(name)!, Buffer.from(' ')]));
      expect(() => single(pack(files)), name).toThrow('digest mismatch');
    }
  });

  it('refuses an entry that says it is another kind than it is', () => {
    for (const [at, type] of [
      ['top', 'application/vnd.oci.image.manifest.v1+json'],
      ['list', 'application/vnd.oci.image.index.v1+json'],
      ['list', 'application/x-other'],
    ]) {
      const tar = edit(nested, (list, top) => void ((at === 'top' ? top : list)[0].mediaType = type));
      expect(() => single(tar), type).toThrow('not plainly an image or an index');
    }
  });
});

describe('packaging', () => {
  const dirs: string[] = [];
  afterEach(() => dirs.splice(0).forEach((dir) => fs.rmSync(dir, { recursive: true, force: true })));

  const project = () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'oci-single-'));
    dirs.push(dir);
    const manifest = applianceV2Input.parse({
      manifest: 'v2',
      kind: 'runnable',
      type: 'container',
      name: 'demo',
      version: '1.0.0',
      license: 'MIT',
      publisher: { name: 'Fixture' },
      payload: { images: { 'linux/arm64': { path: 'payload/a.oci.tar' } } },
      ports: [{ name: 'http', guest: 3000, protocol: 'tcp', expose: 'host', primary: true }],
      ui: { type: 'web', port: 'http', path: '/' },
    });
    return { manifest, projectDir: dir, outputPath: path.join(dir, 'demo.appliance.zip') };
  };

  it.each([
    ['nested', nested],
    ['flat', flat],
  ])('takes what Docker saved, %s, from a build and from a file', async (_name, tar) => {
    const options = project();
    const buildImage = async (_source: unknown, _platform: string, destination: string) =>
      fs.writeFileSync(destination, tar);
    await packageRunnableAppliance({ ...options, buildImage });
    // The digest is of the content: the file itself has the time in it, too.
    const built = verifyBundle(options.outputPath).digest;
    fs.writeFileSync(path.join(options.projectDir, 'saved.tar'), tar);
    await packageRunnableAppliance({ ...options, images: ['saved.tar'] });
    expect(verifyBundle(options.outputPath).digest).toBe(built);
    expect(fs.readFileSync(path.join(options.projectDir, 'saved.tar'))).toEqual(tar);
  });

  it('takes no file that is larger than a package may hold', () => {
    const { projectDir } = project();
    const [from, to] = ['from.tar', 'to.tar'].map((name) => path.join(projectDir, name));
    fs.writeFileSync(from, nested);
    expect(() => writeSingleImage(from, 'linux/arm64', to, nested.length - 1)).toThrow('is larger than the');
    expect(fs.existsSync(to)).toBe(false);
    writeSingleImage(from, 'linux/arm64', to, nested.length);
    expect(fs.readFileSync(to)).toEqual(single(nested));
  });

  it('never replaces the image file it was given', async () => {
    const options = project();
    fs.writeFileSync(options.outputPath, flat);
    const images = [`linux/arm64=./${path.basename(options.outputPath)}`];
    await expect(packageRunnableAppliance({ ...options, images })).rejects.toThrow('would replace the file');
    expect(fs.readFileSync(options.outputPath)).toEqual(flat);
  });
});
