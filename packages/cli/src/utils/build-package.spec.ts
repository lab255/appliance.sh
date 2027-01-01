import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import realFs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import * as os from 'node:os';
import * as path from 'node:path';
import { inflateRawSync } from 'node:zlib';
import { applianceFullInput, checkFolder, filesToBuild } from '@appliance.sh/sdk';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { buildApplianceZip, hostContexts } from './build-package.js';
import { projectFolder } from './project-file.js';
import { withTempFolder } from './temp-folder.js';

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
  // leaves a file in it.
  it.skipIf(process.platform === 'win32')('include the Python environment', async () => {
    write(
      path.join(out, 'bin/python'),
      `#!/bin/sh
echo "$TMPDIR $TEMP $TMP" >> "${out}/temp"
echo source > "$TMPDIR/left"
if [ "$2" = venv ]; then mkdir -p "$3/bin" && cp "$0" "$3/bin/python"
else echo new > "$(dirname "$0")/../installed"
fi\n`
    );
    fs.chmodSync(path.join(out, 'bin/python'), 0o755);
    vi.stubEnv('PATH', `${path.join(out, 'bin')}:${process.env.PATH}`);
    write('app.py', 'app');
    write('requirements.txt', 'flask');
    write('.venv/installed', 'mine');

    const python = { type: 'framework', framework: 'python' };
    const files = Object.fromEntries(await build({ ...python, includes: ['**/*', '.venv/**', '.*/**'] }));

    expect(files['.venv/installed']).toBe('new\n');
    expect(files['run.sh']).toContain('source .venv/bin/activate');
    expect(Object.keys(files).sort()).toEqual([
      '.venv/bin/python',
      '.venv/installed',
      'app.py',
      'appliance.json',
      'requirements.txt',
      'run.sh',
    ]);
    expect(fs.readFileSync('.venv/installed', 'utf8')).toBe('mine');
    expect(fs.readdirSync('.venv')).toEqual(['installed']);
    // Both Python processes keep their temporary files where no archive takes them in.
    const folders = fs.readFileSync(path.join(out, 'temp'), 'utf8').trim().split(/\s/);
    expect(folders).toHaveLength(6);
    for (const folder of folders) expect(folder).toMatch(/\.appliance-tmp-\w+\/\.appliance-tmp-pip$/);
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

describe('what a build is writing now', () => {
  // Names with all that has a meaning in a pattern.
  const temp = 'temp (1) {a,b} [x]!#+@';
  const output = 'out (1) {a,b} [x]!#+@.zip';

  it.each<[string, object]>([
    ['container', { type: 'container', port: 80 }],
    ['framework', node],
    ['other', { type: 'other' }],
    ['framework with includes', { ...node, includes: ['**/*', '**/.*', '**/.*/**'] }],
  ])('stays out of its zip and of that of another: %s', async (_name, manifest) => {
    write('Dockerfile', 'FROM scratch');
    write(`${temp}/mine.txt`, 'mine');
    // Of another program.
    write(`${temp}/.appliance-tmp-1/source.txt`, 'staged');
    write('.appliance-tmp-2', 'partly written');
    for (const name of ['TMPDIR', 'TEMP', 'TMP']) vi.stubEnv(name, path.join(dir, temp));
    const appliance = applianceFullInput.parse({ manifest: 'v1', name: 'demo', ...manifest });
    const expected = ['Dockerfile', 'appliance.json', `${temp}/mine.txt`];
    for (const lambdaPrep of [true, false]) {
      await withTempFolder(async (folder) => {
        const zips = [path.join(folder, 'a.zip'), path.join(folder, 'b.zip'), path.resolve(output)];
        fs.writeFileSync(output, 'the one before');
        await Promise.all(zips.map((outputPath) => buildApplianceZip({ appliance, outputPath, lambdaPrep })));
        const listed = filesOf(zips[2]).map(([name]) => name);
        expect(listed.filter((name) => name !== 'run.sh').sort()).toEqual(expected.sort());
        for (const zip of zips) expect(fs.readFileSync(zip, 'latin1')).not.toContain('.appliance-tmp-');
      });
    }
    expect(fs.readdirSync(temp).sort()).toEqual(['.appliance-tmp-1', 'mine.txt']);
  });
});

// Windows makes links only with a special right.
describe.skipIf(process.platform === 'win32')('the zip before', () => {
  it.each<[string, string, (link: string) => void]>([
    ['a link to it', 'appliance.zip', () => {}],
    ['a link to a link to it', 'latest.zip', () => fs.symlinkSync('appliance.zip', 'latest.zip')],
    ['itself, with links to it', 'dist/current [1].zip', () => {}],
    ['a link from elsewhere', path.join('..', 'elsewhere.zip'), (link) => fs.symlinkSync(link, '../elsewhere.zip')],
  ])('stays out when the output is %s', async (_what, output, prepare) => {
    fs.mkdirSync('app/dist', { recursive: true });
    process.chdir('app');
    write('index.js', 'app');
    write('dist/current [1].zip', 'the one before');
    fs.symlinkSync('dist/current [1].zip', 'appliance.zip');
    prepare(path.resolve('appliance.zip'));
    const appliance = applianceFullInput.parse({ manifest: 'v1', name: 'demo', ...node });
    for (let n = 0; n < 2; n++) {
      const { outputPath } = await buildApplianceZip({
        appliance,
        outputPath: path.resolve(output),
        lambdaPrep: false,
      });
      expect(outputPath).toBe(path.resolve(output));
      const names = filesOf('dist/current [1].zip').map(([name]) => name);
      expect(names.sort()).toEqual(['appliance.json', 'index.js']);
    }
    expect(fs.readlinkSync('appliance.zip')).toBe('dist/current [1].zip');
  });

  it('stays out when upper and lower case are the same', async () => {
    write('index.js', 'app');
    write('Release.zip', 'the one before');
    const names = fs.existsSync('release.zip') ? ['Release.zip'] : ['Release.zip', 'release.zip'];
    const appliance = applianceFullInput.parse({ manifest: 'v1', name: 'demo', ...node });
    await buildApplianceZip({ appliance, outputPath: path.resolve('release.zip'), lambdaPrep: false });
    const listed = filesOf('release.zip').map(([name]) => name);
    expect(listed.includes('Release.zip')).toBe(names.length === 2);
    expect(fs.readdirSync('.').sort()).toEqual([...names, 'index.js'].sort());
  });
});

describe.skipIf(process.platform === 'win32')('a link that leads out of the project', () => {
  const container = { type: 'container', port: 8080 };

  it.each<[string, object]>([
    ['Dockerfile', container],
    ['.dockerignore', container],
    ['Dockerfile.dockerignore', container],
    ['package.json', node],
    ['requirements.txt', { type: 'framework', framework: 'python' }],
  ])('is not read as the %s', async (name, manifest) => {
    write('Dockerfile', 'FROM scratch');
    write('index.js', 'app');
    write(path.join(out, 'theirs'), 'SECRET');
    fs.rmSync(name, { force: true });
    fs.symlinkSync(path.join(out, 'theirs'), name);

    await expect(build(manifest)).rejects.toThrow(`${name} is a link to a place outside this folder`);
    expect(fs.readdirSync(out)).toEqual(['theirs']);
  });

  it('is in the zip as a link, without what it leads to', async () => {
    write('index.js', 'app');
    write(path.join(out, 'theirs/file'), 'SECRET');
    fs.symlinkSync(path.join(out, 'theirs/file'), 'file');
    fs.symlinkSync(path.join(out, 'theirs'), 'folder');

    const files = await build(node);

    expect(files.map(([name]) => name)).not.toContain('folder/file');
    expect(JSON.stringify(files)).not.toContain('SECRET');
  });

  it.each(['Dockerfile', '.dockerignore'])('is not the %s of an image', (name) => {
    write('server/Dockerfile', 'FROM scratch');
    write(path.join(out, 'theirs'), 'FROM scratch');
    fs.rmSync(path.join('server', name), { force: true });
    fs.symlinkSync(path.join(out, 'theirs'), path.join('server', name));
    const buildImage = vi.fn(async () => {});

    const run = () => hostContexts(dir, buildImage)({ context: 'server' }, 'linux/arm64', path.join(out, 'i.tar'));

    expect(run).toThrow(`${name} is a link to a place outside this folder`);
    expect(buildImage).not.toHaveBeenCalled();
  });
});

describe('the zip of a project with a Dockerfile', () => {
  const container = { type: 'container', port: 8080 };
  const FILES = ['dev.key', 'src/a.js', 'src/deep/b.key', 'keys/c.key', 'web/node_modules/d.js', 'node_modules/e.js'];

  // The keys are what `check` names, so both have to go by the same files.
  it.each<[string, Record<string, string>, string[]]>([
    ['none', {}, ['dev.key', 'keys/c.key', 'src/a.js', 'src/deep/b.key', 'web/node_modules/d.js']],
    ['a slash before a name', { '.dockerignore': '/dev.key' }, FILES.slice(1, 5)],
    ['a folder without a slash', { '.dockerignore': 'keys\nsrc' }, ['dev.key', 'web/node_modules/d.js']],
    ['a pattern for the top only', { '.dockerignore': '*.key\nweb' }, FILES.slice(1, 4)],
    ['what is taken back', { '.dockerignore': '*\n!src\nsrc/deep' }, ['src/a.js']],
    [
      'the list of the Dockerfile itself',
      { '.dockerignore': '*', 'Dockerfile.dockerignore': '**/*.key\nDocker*' },
      ['src/a.js', 'web/node_modules/d.js'],
    ],
  ])('leaves out what Docker does: %s', async (_, lists, expected) => {
    for (const name of [...FILES, '.env', '.aws/credentials', 'image.tar'])
      write(name, name.endsWith('.key') ? 'x' : '');
    write('Dockerfile', 'FROM scratch');
    for (const [name, text] of Object.entries(lists)) write(name, text);

    const files = (await build(container))
      .map(([name]) => name)
      .filter((name) => !/^(?:Docker|appliance\.json)/.test(name));
    expect(files.sort()).toEqual([...expected].sort());
    const keys = checkFolder({ manifest: 'v1', ...container }, projectFolder(dir), []);
    expect(keys.map(({ message }) => message.split(' ')[0]).sort()).toEqual(
      expected.filter((name) => name.endsWith('.key')).sort()
    );
  });

  // Windows has no such rights, and nothing is closed to the root user.
  const canClose = process.platform !== 'win32' && process.getuid?.() !== 0;
  it.skipIf(!canClose).each(['.dockerignore', 'Dockerfile.dockerignore', 'src', 'src/deep'])(
    'is not made when %s cannot be read, and neither is an image',
    async (closed) => {
      write('Dockerfile', 'FROM scratch');
      write('.dockerignore', 'local.txt');
      write('Dockerfile.dockerignore', 'local.txt');
      write('local.txt', '');
      write('src/deep/start.js', '');
      write(path.join(out, 'a.zip'), 'before');
      fs.chmodSync(closed, 0);
      try {
        await expect(build(container)).rejects.toThrow(/EACCES.*(?:dockerignore|src)/);
        expect(fs.readFileSync(path.join(out, 'a.zip'), 'utf8')).toBe('before');
        const image = vi.fn(async () => {});
        expect(() => hostContexts(dir, image)({ context: '.' }, 'linux/arm64', 'i.tar')).toThrow(/EACCES/);
        expect(image).not.toHaveBeenCalled();
      } finally {
        fs.chmodSync(closed, 0o755);
      }
    }
  );

  it('goes by the end of a long list too, and so does `check`', async () => {
    write('Dockerfile', 'FROM scratch');
    write('dev.key', 'x');
    write('.dockerignore', `*\n#${'x'.repeat(5 * 1024 * 1024)}\n!dev.key`);
    expect((await build(container)).map(([name]) => name).sort()).toEqual(['Dockerfile', 'appliance.json', 'dev.key']);
    expect(checkFolder({ manifest: 'v1', ...container }, projectFolder(dir), [])).toMatchObject([
      { code: 'folder.key', message: expect.stringMatching(/^dev\.key /) },
    ]);
  });

  describe('while somebody saves .dockerignore', () => {
    /** Does something between the look at the size of the list and the reading of it, this many times. */
    function beforeRead(times: number, save: (time: number) => void) {
      const { openSync, fstatSync } = realFs;
      let list: number | undefined;
      let [looks, time] = [0, 0];
      vi.spyOn(realFs, 'openSync').mockImplementation((...args) => {
        const descriptor = openSync(...args);
        if (args[0] === '.dockerignore' && args[1] !== 'w') list = descriptor;
        return descriptor;
      });
      vi.spyOn(realFs, 'fstatSync').mockImplementation(((descriptor: number, options?: fs.StatOptions) => {
        const stat = fstatSync(descriptor, options);
        // The first of each two such looks is the one before the reading.
        if (descriptor === list && options?.bigint && (looks += 1) % 2 && time < times) save((time += 1));
        return stat;
      }) as typeof fstatSync);
      syncBuiltinESMExports();
    }
    afterEach(() => {
      vi.restoreAllMocks();
      syncBuiltinESMExports();
    });
    const names = async () => (await build(container)).map(([name]) => name).sort();

    it.each([
      ['longer', '#\nprivate.txt\n', '# a comment that explains it\nprivate.txt\n'],
      ['shorter', `# ${'x'.repeat(100)}\n`, 'private.txt\n'],
      ['no longer empty', '', 'private.txt\n'],
    ])('goes by the new list when it is %s', async (_, old, saved) => {
      write('Dockerfile', 'FROM scratch');
      write('private.txt', '');
      write('.dockerignore', old);
      beforeRead(1, () => fs.writeFileSync('.dockerignore', saved));
      expect(await names()).toEqual(['Dockerfile', 'appliance.json']);
    });

    it.each<[string, (read: () => number) => number]>([
      // Half of the one list and half of the other, of the same length, have the name in neither half.
      [
        'is saved in the middle of the reading',
        (read) => {
          const got = read();
          fs.writeFileSync('.dockerignore', 'x.txt\nprivate.txt\n');
          return got;
        },
      ],
      ['seems to end too early', () => 0],
    ])('reads the list again when it %s', async (_, first) => {
      write('Dockerfile', 'FROM scratch');
      write('private.txt', '');
      write('.dockerignore', 'private.txt\nx.txt\n');
      // Not every drive tells two moments close to each other apart.
      fs.utimesSync('.dockerignore', 1, 1);
      const { readSync } = realFs;
      let isFirst = true;
      vi.spyOn(realFs, 'readSync').mockImplementation(((
        fd: number,
        to: Buffer,
        at: number,
        most: number,
        from: number
      ) => {
        const read = () => readSync(fd, to, at, Math.min(most, 9), from);
        if (!isFirst || most !== 18) return read();
        isFirst = false;
        return first(read);
      }) as typeof readSync);
      syncBuiltinESMExports();
      expect(await names()).toEqual(['Dockerfile', 'appliance.json']);
      expect(isFirst).toBe(false);
    });

    it('stops when the list does not come to rest, and when it becomes too large', async () => {
      write('Dockerfile', 'FROM scratch');
      write('.dockerignore', 'x\n');
      beforeRead(Infinity, (time) => fs.writeFileSync('.dockerignore', 'x\n'.repeat(time + 1)));
      await expect(names()).rejects.toThrow('.dockerignore was changed while it was read. Try again.');
      vi.restoreAllMocks();
      beforeRead(1, () => fs.writeFileSync('.dockerignore', 'x'.repeat(8 * 1024 * 1024 + 1)));
      await expect(names()).rejects.toThrow('.dockerignore is larger than 8 MB');
      expect(fs.readdirSync(out)).toEqual([]);
    });
  });

  it('is not made with a list that is too large, and neither is an image', async () => {
    write('Dockerfile', 'FROM scratch');
    write('.dockerignore', 'x'.repeat(8 * 1024 * 1024));
    expect((await build(container)).map(([name]) => name)).toContain('Dockerfile');
    fs.appendFileSync('.dockerignore', 'x');
    const says = '.dockerignore is larger than 8 MB';
    await expect(build(container)).rejects.toThrow(says);
    const image = vi.fn(async () => {});
    expect(() => hostContexts(dir, image)({ context: '.' }, 'linux/arm64', 'i.tar')).toThrow(says);
    expect(image).not.toHaveBeenCalled();
  });

  it('is not made with a folder in the place of .dockerignore', async () => {
    write('Dockerfile', 'FROM scratch');
    fs.mkdirSync('.dockerignore');
    await expect(build(container)).rejects.toThrow('.dockerignore is no file that can be read.');
  });

  it('holds no folder that is left out, and the files in it that are taken back', async () => {
    write('Dockerfile', 'FROM scratch');
    write('.dockerignore', '*\n!README\n!src/a.js');
    for (const name of ['README', 'lib/b.js', 'src/a.js', 'src/b.js']) write(name, '');
    const names = filesToBuild(projectFolder(dir));
    expect(names.sort()).toEqual(['Dockerfile', 'README', 'src/a.js']);
  });

  it('has the Dockerfile and the manifest, whatever is left out', async () => {
    write('Dockerfile', 'FROM scratch');
    write('.dockerignore', '*');
    fs.mkdirSync('empty');
    expect((await build(container)).map(([name]) => name).sort()).toEqual(['Dockerfile', 'appliance.json']);
  });
});

// Windows has no such rights, and nothing is closed to the root user.
it.skipIf(process.platform === 'win32' || process.getuid?.() === 0).each([
  ['src', true],
  ['src', false],
  ['src/deep', true],
  ['src/deep', false],
])('makes no zip of a framework when the folder %s cannot be read (for Lambda: %s)', async (closed, lambdaPrep) => {
  write('index.js', 'app');
  write('src/deep/start.js', '');
  write(path.join(out, 'a.zip'), 'before');
  fs.chmodSync(closed, 0);
  try {
    await expect(build(node, 'a.zip', lambdaPrep)).rejects.toThrow(/EACCES.*src/);
    expect(fs.readFileSync(path.join(out, 'a.zip'), 'utf8')).toBe('before');
  } finally {
    fs.chmodSync(closed, 0o755);
  }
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

  // Windows has no files that their owner cannot read.
  it.skipIf(process.platform === 'win32')('leaves the zip that was there', async () => {
    write('index.js', 'app');
    fs.chmodSync('index.js', 0);
    fs.writeFileSync(path.join(out, 'a.zip'), 'the one before');
    await expect(build(node)).rejects.toThrow('EACCES');
    expect(fs.readdirSync(out)).toEqual(['a.zip']);
    expect(fs.readFileSync(path.join(out, 'a.zip'), 'utf8')).toBe('the one before');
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
