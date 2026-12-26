import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { inflateRawSync } from 'node:zlib';
import { applianceFullInput } from '@appliance.sh/sdk';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { buildApplianceZip } from './build-package.js';

// What `appliance build` puts in the zip, and what it leaves alone.

let dir: string;
let out: string;
const before = process.cwd();

beforeEach(() => {
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'build-package-'));
  out = fs.mkdtempSync(path.join(os.tmpdir(), 'build-package-out-'));
  process.chdir(dir);
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  process.chdir(before);
  for (const each of [dir, out]) fs.rmSync(each, { recursive: true, force: true });
});

function write(file: string, text: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
}

/** The files in a zip, as [name, text] in the order of its directory. */
function filesOf(zipPath: string): [string, string][] {
  const zip = fs.readFileSync(zipPath);
  const end = zip.lastIndexOf('PK\x05\x06', undefined, 'latin1');
  const files: [string, string][] = [];
  let at = zip.readUInt32LE(end + 16);
  for (let left = zip.readUInt16LE(end + 10); left > 0; left--) {
    const [size, nameLength, extra, comment] = [20, 28, 30, 32].map((o) =>
      o === 20 ? zip.readUInt32LE(at + o) : zip.readUInt16LE(at + o)
    );
    const name = zip.toString('utf8', at + 46, at + 46 + nameLength);
    const local = zip.readUInt32LE(at + 42);
    const start = local + 30 + zip.readUInt16LE(local + 26) + zip.readUInt16LE(local + 28);
    const data = zip.subarray(start, start + size);
    if (!name.endsWith('/')) files.push([name, String(zip.readUInt16LE(at + 10) ? inflateRawSync(data) : data)]);
    at += 46 + nameLength + extra + comment;
  }
  return files;
}

async function build(manifest: object, name = 'a.zip', lambdaPrep = true): Promise<[string, string][]> {
  const outputPath = path.join(out, name);
  const appliance = applianceFullInput.parse({ manifest: 'v1', name: 'demo', ...manifest });
  await buildApplianceZip({ appliance, outputPath, lambdaPrep });
  return filesOf(outputPath);
}

const node = { type: 'framework', framework: 'node' };

describe('files that packaging makes', () => {
  it("never replace or delete the project's own", async () => {
    write('index.js', 'app');
    write('run.sh', 'mine');
    write('.venv/pyvenv.cfg', 'mine');

    const files = await build(node);

    expect(files.filter(([name]) => name === 'run.sh')).toEqual([
      ['run.sh', '#!/bin/bash\nexport PORT=8080\nexec node index.js'],
    ]);
    expect(fs.readdirSync('.').sort()).toEqual(['.venv', 'index.js', 'run.sh']);
    expect(fs.readFileSync('run.sh', 'utf8')).toBe('mine');
    expect(fs.readFileSync('.venv/pyvenv.cfg', 'utf8')).toBe('mine');
  });

  it('are not shared by two builds at once', async () => {
    write('index.js', 'app');
    const [one, two] = await Promise.all([
      build({ ...node, scripts: { start: 'node one.js' } }, 'one.zip'),
      build({ ...node, scripts: { start: 'node two.js' } }, 'two.zip'),
    ]);
    expect(Object.fromEntries(one)['run.sh']).toContain('exec node one.js');
    expect(Object.fromEntries(two)['run.sh']).toContain('exec node two.js');
  });

  // A stand-in for `python`: `-m venv <folder>` makes one whose `-m pip install`
  // leaves a file in it, and the usual ones in the folder it runs in.
  it.skipIf(process.platform === 'win32')('include the Python environment', async () => {
    write(
      path.join(out, 'bin/python'),
      `#!/bin/sh
if [ "$2" = venv ]; then mkdir -p "$3/bin" && cp "$0" "$3/bin/python"
else echo new > "$(dirname "$0")/../installed" && mkdir -p demo.egg-info && echo new > demo.egg-info/PKG-INFO
fi\n`
    );
    fs.chmodSync(path.join(out, 'bin/python'), 0o755);
    vi.stubEnv('PATH', `${path.join(out, 'bin')}:${process.env.PATH}`);
    write('app.py', 'app');
    write('requirements.txt', '-e .');
    write('demo.egg-info/PKG-INFO', 'mine');
    write('.venv/installed', 'mine');

    const python = { type: 'framework', framework: 'python' };
    const files = Object.fromEntries(await build({ ...python, includes: ['**/*', '.venv/**'] }));

    expect(files['.venv/installed']).toBe('new\n');
    expect(files['run.sh']).toContain('source .venv/bin/activate');
    expect(Object.keys(files).sort()).toEqual([
      '.venv/bin/python',
      '.venv/installed',
      'app.py',
      'appliance.json',
      'demo.egg-info/PKG-INFO',
      'requirements.txt',
      'run.sh',
    ]);
    expect(files['demo.egg-info/PKG-INFO']).toBe('mine');
    expect(fs.readFileSync('demo.egg-info/PKG-INFO', 'utf8')).toBe('mine');
    expect(fs.readFileSync('.venv/installed', 'utf8')).toBe('mine');
    expect(fs.readdirSync('.venv')).toEqual(['installed']);
  });
});

it.each([undefined, ['*.json', 'app.js']])('holds only the chosen manifest, once (includes: %s)', async (includes) => {
  write('appliance.json', JSON.stringify({ manifest: 'v1', type: 'container', name: 'other' }));
  write('app.js', 'app');
  const files = await build({ ...node, includes, env: { MODE: 'dev' } });
  const manifests = files.filter(([name]) => name === 'appliance.json').map(([, text]) => JSON.parse(text));
  expect(manifests).toHaveLength(1);
  expect(manifests[0]).toMatchObject({ name: 'demo', type: 'framework' });
  expect(manifests[0]).not.toHaveProperty('env');
});

describe('a failed build', () => {
  /** The build's error, and any that came outside of it: those end the program. */
  async function failure(outputPath: string, manifest: object): Promise<{ error: unknown; stray: unknown[] }> {
    const stray: unknown[] = [];
    const listener = (error: unknown) => stray.push(error);
    process.on('uncaughtException', listener);
    const appliance = applianceFullInput.parse({ manifest: 'v1', name: 'demo', ...manifest });
    const error = await buildApplianceZip({ appliance, outputPath }).catch((e: unknown) => e);
    fs.rmSync(path.dirname(outputPath), { recursive: true, force: true });
    await new Promise((resolve) => setTimeout(resolve, 100));
    process.off('uncaughtException', listener);
    return { error, stray };
  }

  it('without a Dockerfile only fails', async () => {
    const { error, stray } = await failure(path.join(out, 'a.zip'), { type: 'container', port: 8080 });
    expect(String(error)).toContain('need a Dockerfile');
    expect(stray).toEqual([]);
  });

  it('that cannot write the zip only fails', async () => {
    write('index.js', 'app');
    const { error, stray } = await failure(path.join(out, 'missing', 'a.zip'), node);
    expect(String(error)).toContain('ENOENT');
    expect(stray).toEqual([]);
  });
});

it('keeps the standard streams of a program that reads the output from the build script', () => {
  const cli = path.join(before, 'src/appliance.ts');
  write('index.js', 'app');
  write('script.js', "console.log('SCRIPT ' + require('fs').readFileSync(0, 'utf8'))");
  write(
    'appliance.json',
    JSON.stringify({ ...node, manifest: 'v1', name: 'demo', scripts: { build: 'node script.js' } })
  );

  const args = ['build', '--json', '--output', path.join(out, 'a.zip')];
  const result = spawnSync('bun', [cli, ...args], { encoding: 'utf8', input: 'MESSAGE' });

  expect(result.status, result.stderr).toBe(0);
  const events = result.stdout
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line).type);
  expect(events).toEqual(['log', 'result']);
  expect(result.stderr).toContain('SCRIPT');
  expect(result.stderr).not.toContain('MESSAGE');
});
