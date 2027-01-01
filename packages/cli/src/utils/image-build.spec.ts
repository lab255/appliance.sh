import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { applianceV2Input } from '@appliance.sh/sdk';
import { afterEach, expect, it, vi } from 'vitest';
import { packageRunnableAppliance } from './build-package.js';
import { tinyOciTar } from './bundle-oci-fixture.js';
import { verifyBundle } from './bundle-read.js';
import { contextExcludes, guestContext, imageBuilder, vmImages, type ImageSource } from './image-build.js';

const dirs: string[] = [];
afterEach(() => dirs.splice(0).forEach((dir) => fs.rmSync(dir, { recursive: true, force: true })));
const folder = (): string => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'image-build-'));
  dirs.push(dir);
  return dir;
};

const images = (name: string) => ({
  'linux/amd64': { path: `payload/${name}/amd64.oci.tar` },
  'linux/arm64': { path: `payload/${name}/arm64.oci.tar` },
});
const suite = applianceV2Input.parse({
  manifest: 'v2',
  kind: 'runnable',
  type: 'compound',
  name: 'suite',
  version: '1.0.0',
  license: 'MIT',
  publisher: { name: 'Fixture' },
  services: {
    web: {
      type: 'container',
      payload: { images: images('web') },
      ports: [{ name: 'http', guest: 3000, protocol: 'tcp', expose: 'host', primary: true }],
    },
    db: { type: 'container', payload: { images: images('db') } },
  },
  ui: { type: 'web', service: 'web', port: 'http', path: '/' },
});

it('builds each service of a compound app for every platform it ships', async () => {
  const dir = folder();
  const made: [ImageSource, string][] = [];
  const options = {
    manifest: suite,
    projectDir: dir,
    outputPath: path.join(dir, 'suite.appliance.zip'),
    buildImage: async (source: ImageSource, platform: string, destination: string) => {
      made.push([source, platform]);
      fs.writeFileSync(destination, tinyOciTar(platform));
    },
  };
  await packageRunnableAppliance({ ...options, builds: ['web=apps/web#Dockerfile.prod'], images: ['db=org/db:7'] });
  verifyBundle(options.outputPath);
  const web = { context: 'apps/web', dockerfile: 'Dockerfile.prod' };
  expect(made).toEqual([
    [web, 'linux/amd64'],
    [web, 'linux/arm64'],
    [{ ref: 'org/db:7' }, 'linux/amd64'],
    [{ ref: 'org/db:7' }, 'linux/arm64'],
  ]);
  await expect(packageRunnableAppliance({ ...options, builds: ['web=.'] })).rejects.toThrow('--build db=');
  await expect(packageRunnableAppliance({ ...options, builds: ['web=.'], images: ['web=x'] })).rejects.toThrow('both');
  await expect(packageRunnableAppliance({ ...options, builds: ['nope=.'] })).rejects.toThrow('does not match');
});

it('says on Windows what works there, before it starts anything', () => {
  const { platform } = process;
  Object.defineProperty(process, 'platform', { value: 'win32' });
  // No Docker is found.
  vi.stubEnv('PATH', folder());
  try {
    for (const build of [vmImages('vm', guestContext('/x')), imageBuilder('.', 'vm'), imageBuilder('.')]) {
      expect(() => build({ context: '.' }, 'linux/amd64', 'out')).toThrow(
        /VM doesn't work on Windows yet.*without --vm/s
      );
    }
  } finally {
    Object.defineProperty(process, 'platform', { value: platform });
    vi.unstubAllEnvs();
  }
});

it('leaves out only plainly named ignored folders, and none when a rule brings something back', () => {
  const dir = folder();
  expect(contextExcludes(dir)).toEqual([]);
  const ignore = (text: string) => fs.writeFileSync(path.join(dir, '.dockerignore'), text);
  ignore('# comment\nnode_modules/\n/.git\n**/*.log\ndist/*\nDockerfile\n');
  expect(contextExcludes(dir)).toEqual(['--exclude', './node_modules', '--exclude', './.git']);
  ignore('node_modules\n!node_modules/keep\n');
  expect(contextExcludes(dir)).toEqual([]);
});

// A Docker that fails at everything but what it can do, or hangs at.
it.skipIf(process.platform === 'win32').each([
  ['none', '', '', 'this computer has none'],
  ['one that is off', '', '', '`docker` cannot reach it'],
  ['one that hangs', '', 'info', 'The Docker on this computer does not answer'],
  ['one whose builder hangs', 'info|"buildx version"', '"buildx inspect"', 'its builder does not answer'],
  ['one without buildx', 'info', '', 'Docker runs on this computer, but without buildx'],
  ['one without a builder', 'info|"buildx version"', '', 'its builder does not answer'],
])(
  'says what is missing of the Docker here: %s',
  async (what, can, hangs, why) => {
    const bin = folder();
    const script = `#!/bin/sh
case "$*" in ${can || 'nothing'}) exit 0;; ${hangs || 'nothing'}) exec /bin/sleep 60;; esac
exit 1
`;
    if (what !== 'none') fs.writeFileSync(path.join(bin, 'docker'), script, { mode: 0o755 });
    // No VM to use instead.
    for (const [name, value] of Object.entries({ PATH: bin, HOME: bin })) vi.stubEnv(name, value);
    try {
      const build = async () =>
        imageBuilder(bin, undefined, hangs ? 2_000 : undefined)({ ref: 'org/web:1' }, 'linux/arm64', 'out.tar');
      await expect(build()).rejects.toThrow(why);
      await expect(build()).rejects.toThrow('appliance vm dev up --docker');
    } finally {
      vi.unstubAllEnvs();
    }
  },
  20_000
);
