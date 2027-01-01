import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { Command } from 'commander';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { applianceFileSchema, jsonMistake } from '@appliance.sh/sdk';
import { ROWS, V1, V1_FOLDER, V2, V2_FOLDER } from '../../sdk/src/check/check.data.js';
import { buildFolders, hostContexts, packableManifest, packageRunnableAppliance } from './utils/build-package.js';
import { verifyBundle } from './utils/bundle-read.js';
import { extractApplianceFile, registerManifestOptions } from './utils/common.js';
import { readManifestFile } from './utils/project-file.js';

let root: string;
let dir: string;
beforeEach(() => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'check-')));
  dir = path.join(root, 'shop');
  fs.mkdirSync(dir);
});
afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

const write = (name: string, content: unknown) => {
  const file = path.join(dir, name);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, typeof content === 'string' ? content : JSON.stringify(content));
};
const appliance = path.join(import.meta.dirname, 'appliance.ts');
/** Runs the program in the folder, with a home that is not there. */
function run(args: string[], bun: string[] = []) {
  const home = path.join(root, 'home');
  const { status, stdout, stderr } = spawnSync('bun', [...bun, appliance, ...args], {
    cwd: dir,
    encoding: 'utf8',
    timeout: 30_000,
    // Bun keeps what it compiles in the home folder, unless it is told not to.
    env: {
      BUN_RUNTIME_TRANSPILER_CACHE_PATH: '0',
      PATH: process.env.PATH,
      SystemRoot: process.env.SystemRoot,
      HOME: home,
      USERPROFILE: home,
      TMPDIR: root,
      TMP: root,
      TEMP: root,
      NO_COLOR: '1',
    },
  });
  return { status, stdout, stderr };
}
const problemsOf = (args: string[] = []) => JSON.parse(run(['check', '--json', ...args]).stdout).problems;

describe('appliance check', () => {
  it('says what is wrong, what is worth a look and what the file is for', () => {
    write('appliance.json', { ...V2, version: 'one', license: undefined, assets: undefined });
    const { status, stdout } = run(['check']);
    const notHere = process.arch === 'arm64' ? 0 : 1;
    expect(status).toBe(1);
    expect(stdout.split('\n').filter((line) => !line.includes('payload.images'))).toEqual([
      `appliance.json has 2 problems and ${notHere ? '2 notes' : '1 note'}.`,
      '',
      '  version  "one" is not a version. Write three numbers, like 0.1.0.',
      "  license  There is no licence. Write the id of the app's licence, like MIT.",
      '',
      notHere ? 'Notes' : 'Note',
      expect.stringMatching(/^ {2}assets\.icon {2,}No icon yet\. Put a PNG in assets\//),
      '',
      'This file describes an app that can be packaged: `appliance package` takes it, `appliance dev` does not yet.',
      '',
    ]);

    const result = JSON.parse(run(['builder', 'check', '--json']).stdout);
    expect(result).toMatchObject({ ok: false, file: path.join(dir, 'appliance.json'), manifest: 'v2' });
    expect(result.problems[0]).toEqual({
      code: 'version.invalid',
      level: 'problem',
      path: 'version',
      message: '"one" is not a version. Write three numbers, like 0.1.0.',
    });
    for (const { message } of result.problems) expect(stdout).toContain(message);
  });

  it('ends well for a good file, also with a note', () => {
    write('appliance.json', { ...V1, colour: 'red' });
    write('index.js', '');
    const { status, stdout } = run(['check']);
    expect(status).toBe(0);
    expect(stdout).toContain('appliance.json has 1 note.');
    write('appliance.json', V1);
    expect(run(['check']).stdout).toBe(
      'appliance.json is ready.\n\nThis file describes a project to run and deploy: `appliance dev` and ' +
        '`appliance deploy` take it, `appliance package` does not yet.\n'
    );
    expect(JSON.parse(run(['check', '--json', '-d', '.']).stdout)).toMatchObject({ ok: true, problems: [] });
  });

  it.each<[string, string, () => string[] | void, string]>([
    ['an empty folder', 'file.missing', () => {}, 'so there is nothing to check.\nNext: run `appliance configure`'],
    ['a stack', 'file.stack', () => write('appliance.stack.json', '{}'), 'Check each app in its own folder'],
    ['a name that is not there', 'file.not-found', () => ['-f', 'other.json'], 'There is no file at '],
    ['a folder that is not there', 'file.unreadable', () => ['-d', 'other'], 'Folder not found: '],
    ['something else than JSON', 'file.not-json', () => write('appliance.json', '{'), 'at line 1, column 2: '],
    ['a large file', 'file.large', () => write('appliance.json', `"${'x'.repeat(256 * 1024)}"`), 'larger than 256 KB'],
    ['a name in no folder', 'file.not-found', () => ['-f', 'no/other.json'], 'There is no file at '],
    [
      'a file with another ending',
      'file.extension',
      () => (write('shop.conf', V1), write('index.js', ''), ['-f', 'shop.conf']),
      'Rename shop.conf, like appliance.json.',
    ],
    ['code', 'file.code', () => write('appliance.js', 'throw new Error("ran")'), '`appliance check` runs no code'],
  ])('says what to do with %s', (_, code, prepare, says) => {
    const args = prepare() ?? [];
    const { status, stdout, stderr } = run(['check', ...args]);
    expect(status).toBe(1);
    expect(stdout).toContain(says);
    expect(stderr).toBe('');
    expect(stdout).not.toContain('ran');
    expect(problemsOf(args)).toEqual([expect.objectContaining({ code, level: 'problem', path: '' })]);
  });

  it('takes a file of an app with any ending, as `package` does', () => {
    write('shop.conf', { ...V2, assets: undefined });
    expect(run(['check', '-f', 'shop.conf']).status).toBe(0);
  });

  // Windows has no such files.
  it.skipIf(process.platform === 'win32')('waits for no pipe, and nor does `configure`', () => {
    expect(spawnSync('mkfifo', [path.join(dir, 'Dockerfile'), path.join(dir, 'package.json')]).status).toBe(0);
    expect(run(['configure', '--yes']).status).toBe(0);
    write('appliance.json', { manifest: 'v1', type: 'container', name: 'shop', port: 80 });
    expect(problemsOf()).toEqual([expect.objectContaining({ code: 'dockerfile.missing' })]);
  });

  // Between the look at a file and the reading of it, somebody else can put a pipe in its place.
  it.skipIf(process.platform === 'win32')('waits for no pipe that takes the place of a file', () => {
    const swap = path.join(root, 'swap.cjs');
    fs.writeFileSync(
      swap,
      `const fs = require('node:fs');
      const { spawnSync } = require('node:child_process');
      for (const name of ['openSync', 'readFileSync']) {
        const real = fs[name];
        fs[name] = (file, ...more) => {
          if (String(file).endsWith('.dockerignore') && fs.lstatSync(file).isFile()) {
            fs.rmSync(file);
            spawnSync('mkfifo', [file]);
          }
          return real(file, ...more);
        };
      }`
    );
    const ignore = path.join(dir, '.dockerignore');
    write('appliance.json', { manifest: 'v1', type: 'container', name: 'shop', port: 80 });
    write('Dockerfile', 'FROM scratch');
    for (const args of [['check'], ['build', '--output', path.join(root, 'a.zip')]]) {
      write('.dockerignore', 'node_modules');
      const { status, stdout, stderr } = run(args, ['--preload', swap]);
      expect(fs.lstatSync(ignore).isFIFO()).toBe(true);
      // To look at, it is not there. To make a zip, it has to be.
      expect(status, stdout + stderr).toBe(args[0] === 'check' ? 0 : 1);
      if (args[0] === 'build') expect(stdout + stderr).toContain('.dockerignore is no file that can be read.');
      fs.rmSync(ignore);
    }
    expect(fs.existsSync(path.join(root, 'a.zip'))).toBe(false);
  });

  it('prints the schema', () => {
    expect(JSON.parse(run(['check', '--schema']).stdout)).toEqual(JSON.parse(JSON.stringify(applianceFileSchema())));
  });

  it('starts no program, opens no connection and writes nothing', () => {
    const log = path.join(root, 'log');
    const trip = path.join(root, 'trip.cjs');
    // Each way out of the program notes that it was taken, and fails.
    fs.writeFileSync(
      trip,
      `const fs = require('node:fs');
      const note = fs.appendFileSync;
      const close = (module, names) => {
        for (const name of names) module[name] = () => { note(${JSON.stringify(log)}, name + '\\n'); throw new Error(name); };
      };
      close(require('node:child_process'), ['spawn', 'spawnSync', 'exec', 'execSync', 'execFile', 'execFileSync', 'fork']);
      close(require('node:net'), ['connect', 'createConnection']);
      close(fs, ['writeFileSync', 'writeFile', 'mkdirSync', 'mkdtempSync', 'createWriteStream', 'renameSync', 'linkSync', 'copyFileSync']);
      close(globalThis, ['fetch']);`
    );
    write('appliance.json', { $schema: 'https://example.com/schema.json', ...V2, colour: 'red' });
    write('assets/icon.png', '');
    const before = fs.readdirSync(root);
    const { status, stdout } = run(['check'], ['--preload', trip]);
    expect(status).toBe(1);
    expect(stdout).toContain('`colour` is not a field');
    expect(fs.readdirSync(root)).toEqual(before);
    expect(fs.existsSync(log)).toBe(false);

    // The same wire does notice a command that writes.
    fs.rmSync(path.join(dir, 'appliance.json'));
    expect(run(['configure', '--yes'], ['--preload', trip]).status).toBe(1);
    expect(fs.readFileSync(log, 'utf8')).toBe('writeFileSync\n');
  });

  // Windows makes links only with a special right.
  it.skipIf(process.platform === 'win32')('reads nothing outside the folder', () => {
    const secret = { ...V2, name: 'Secret Name' };
    fs.writeFileSync(path.join(root, 'out.json'), JSON.stringify(secret));
    fs.symlinkSync('../out.json', path.join(dir, 'appliance.json'));
    expect(run(['check']).stdout).toBe(
      'appliance.json is a link to a place outside its folder, so it is not read. Put the file itself in the folder.\n'
    );
    fs.rmSync(path.join(dir, 'appliance.json'));
    write('appliance.json', { ...V2, assets: { icon: 'assets/icon.png' } });
    fs.mkdirSync(path.join(root, 'assets'));
    fs.writeFileSync(path.join(root, 'assets/icon.png'), '');
    fs.writeFileSync(path.join(root, 'assets/id_rsa'), '');
    fs.symlinkSync('../assets', path.join(dir, 'assets'));
    // The name of the folder is a link, so the icon is not in the project.
    expect(problemsOf().filter(({ level }: { level: string }) => level === 'problem')).toEqual([
      expect.objectContaining({ code: 'folder.link', path: 'assets.icon' }),
    ]);
  });
});

describe('the commands', () => {
  const fixture = (row: (typeof ROWS)[number]) => {
    write('appliance.json', row.text ?? row.raw ?? (row.v1 ? { ...V1, ...row.v1 } : { ...V2, ...row.v2 }));
    for (const [name, text] of Object.entries(row.folder ?? (row.v1 ? V1_FOLDER : V2_FOLDER))) {
      if (!text.startsWith('-> ')) write(name, text);
      else {
        fs.mkdirSync(path.dirname(path.join(dir, name)), { recursive: true });
        fs.symlinkSync(text.slice(3), path.join(dir, name));
      }
    }
  };
  const manifestCommand = () => registerManifestOptions(new Command('dev')).parse(['-d', dir], { from: 'user' });
  const isLinked = ({ folder }: (typeof ROWS)[number]) =>
    Object.values(folder ?? {}).some((text) => text.startsWith('-> '));
  const rows = ROWS.filter((row) => process.platform !== 'win32' || !isLinked(row));
  const NOTES = [
    'env.secret:app',
    'command.secret',
    'license.public-domain',
    'payload.here',
    'assets.no-icon',
    'folder.link',
  ];

  it.each(rows.filter(({ v2 }) => v2).map((row) => [`${row.key} ${row.says}`, row] as const))(
    '`package` refuses with the same sentence: %s',
    (_, row) => {
      fixture(row);
      const pack = () => packableManifest(readManifestFile(path.join(dir, 'appliance.json')), dir);
      if (NOTES.includes(row.key)) expect(pack).not.toThrow();
      else expect(pack).toThrow(row.says);
    }
  );

  // Only what is in the file: the folder is for the build.
  const inFile = ({ key, v2, isException }: (typeof ROWS)[number]) =>
    !v2 && (!isException || key === 'file.key') && !/^(?:folder|dockerfile|framework|start)\./.test(key);
  it.each(rows.filter(inFile).map((row) => [`${row.key} ${row.says}`, row] as const))(
    '`dev` and `deploy` refuse with the same sentence: %s',
    async (_, row) => {
      fixture(row);
      const result = await extractApplianceFile(manifestCommand());
      expect(result.success).toBe(false);
      if (!result.success) expect(result.error.message).toContain(row.says);
    }
  );

  it('names each problem once, in the words of the check', () => {
    write('appliance.json', { ...V2, version: 'one', license: undefined, colour: 'red', assets: undefined });
    const { stderr, status } = run(['package']);
    expect(status).toBe(1);
    expect(stderr.trim().split('\n')).toEqual([
      'appliance.json has 3 problems.',
      '',
      '  version  "one" is not a version. Write three numbers, like 0.1.0.',
      "  license  There is no licence. Write the id of the app's licence, like MIT.",
      '  colour   `colour` is not a field of this file.',
    ]);
    const read = JSON.parse(run(['manifest', 'read', '.']).stdout);
    expect(read).toMatchObject({ ok: false, kind: 'validation', error: stderr.trim() });
    expect(read.problems.map(({ code }: { code: string }) => code)).toEqual([
      'version.invalid',
      'license.missing',
      'field.unknown',
    ]);
  });

  it('take a file whatever its hint for editors says', async () => {
    write('appliance.json', { ...V1, $schema: 1 });
    expect((await extractApplianceFile(manifestCommand())).success).toBe(true);
    for (const file of [V1, V2]) {
      write('appliance.json', { ...file, $schema: 1 });
      expect(JSON.parse(run(['manifest', 'read', '.']).stdout)).toMatchObject({ ok: true });
    }
  });

  it('refuse a project in a file with another ending, in the words of the check', async () => {
    write('shop.conf', V1);
    const command = registerManifestOptions(new Command('dev')).parse(['-f', path.join(dir, 'shop.conf')], {
      from: 'user',
    });
    const result = await extractApplianceFile(command);
    expect(!result.success && result.error.message).toBe(problemsOf(['-f', 'shop.conf'])[0].message);
  });

  it('say what to do in a folder without a file, and for an app file that is not there', () => {
    expect(run(['package']).stderr).toContain(`There is no appliance.json in ${dir}, so there is nothing to package.`);
    // `configure` writes the other kind of file, which `package` does not take.
    expect(run(['package']).stderr).toContain('docs/runtime.md#package-an-app');
    expect(run(['package', '-f', 'other.json']).stderr).toBe(`There is no file at ${path.join(dir, 'other.json')}.\n`);
    expect(() => verifyBundle(path.join(dir, 'nothing.appliance.zip'))).toThrow(
      `There is no file at ${path.join(dir, 'nothing.appliance.zip')}.`
    );
  });
});

describe('an app file', () => {
  const manifest = {
    ...V2,
    type: 'binary' as const,
    assets: undefined,
    payload: { targets: { 'linux/arm64': { root: 'payload/bin', entrypoint: 'app' } } },
  };
  const pack = (raw: object, outputPath = path.join(dir, 'shop.appliance.zip')) =>
    packageRunnableAppliance({ manifest: packableManifest(raw, dir), projectDir: dir, outputPath });
  beforeEach(() => write('payload/bin/app', 'app'));

  it('never has the `$schema` of the project', async () => {
    const { outputPath } = await pack({ $schema: 'https://appliance.sh/schema/appliance.json', ...manifest });
    expect(verifyBundle(outputPath).manifest).not.toHaveProperty('$schema');
  });

  const KEY = '-----BEGIN PRIVATE KEY-----\nabc';

  it.each([
    ['payload/bin/etc/ssl/private/server.key', KEY],
    ['payload/bin/server.pem', `-----BEGIN CERTIFICATE-----\n${'abc\n'.repeat(500)}-----END CERTIFICATE-----\n${KEY}`],
    ['payload/bin/node_modules/a/id_ed25519', ''],
    ['assets/README.md', KEY],
  ])('holds no private key: %s', async (name, text) => {
    write(name, text);
    const raw = name.startsWith('assets/') ? { ...manifest, assets: { readme: name } } : manifest;
    const says = `${name} looks like a private key, and everyone who installs this app would get it.`;
    expect(() => packableManifest(raw, dir)).toThrow(says);
    // Again for each file that is packed: it may be new since then.
    const outputPath = path.join(dir, 'a.zip');
    await expect(
      packageRunnableAppliance({ manifest: packableManifest(raw), projectDir: dir, outputPath })
    ).rejects.toThrow(says);
    expect(fs.existsSync(outputPath)).toBe(false);
  });

  it('is built from no folder with a private key', async () => {
    const build = vi.fn(async () => {});
    const from = (source: { context: string; dockerfile?: string }) =>
      hostContexts(dir, build)(source, 'linux/arm64', path.join(dir, 'i.tar'));
    write('server/Dockerfile', '');
    write('server/a/b/c/dev.key', KEY);
    expect(() => from({ context: 'server' })).toThrow('a/b/c/dev.key looks like a private key');
    expect(build).not.toHaveBeenCalled();
    write('server/.dockerignore', '**/*.key');
    await from({ context: 'server' });
    expect(build).toHaveBeenCalledOnce();
    // The Dockerfile's own list is the one that counts.
    write('server/web', '');
    write('server/web.dockerignore', 'x');
    expect(() => from({ context: 'server', dockerfile: 'web' })).toThrow('looks like a private key');
  });

  it('is refused for a key only where the key is built from, however the folder is named', () => {
    write('assets/icon.png', '');
    write('dev.key', KEY);
    write('Dockerfile', '');
    write('.dockerignore', 'dev.key');
    const pack = (...builds: string[]) => {
      packableManifest(V2, dir, 'appliance.json', buildFolders(dir, [], builds));
      const [folder, dockerfile] = (builds[0] ?? '.').split('#');
      return hostContexts(dir, async () => {})({ context: folder, dockerfile }, 'linux/arm64', path.join(dir, 'i.tar'));
    };
    for (const builds of [[], ['.'], ['./']]) expect(() => pack(...builds)).not.toThrow();
    write('web', '');
    write('web.dockerignore', '');
    expect(() => pack('.#web')).toThrow('dev.key looks like a private key');

    const services = { web: { type: 'container', payload: V2.payload, ports: V2.ports } };
    const app = { ...V2, type: 'compound', payload: undefined, ports: undefined, services };
    write('appliance.json', { ...app, ui: { ...V2.ui, service: 'web' } });
    const raw = readManifestFile(path.join(dir, 'appliance.json'));
    write('server/a.key', KEY);
    const says = () => packableManifest(raw, dir, 'appliance.json', buildFolders(dir, [], ['web=server']));
    expect(says).not.toThrow(); // it is looked at when the image is built
    expect(() => packableManifest(raw, dir)).toThrow('server/a.key looks like a private key');
    write('server/.dockerignore', '*.key');
    expect(() => packableManifest(raw, dir)).not.toThrow();
  });

  it('can be made with an image that is ready, whatever is in the folder that it was built from', () => {
    write('assets/icon.png', '');
    write('node_modules/a/test/key.pem', KEY);
    expect(() => packableManifest(V2, dir)).toThrow('node_modules/a/test/key.pem looks like a private key');
    expect(() => packableManifest(V2, dir, 'appliance.json', { isBuilt: false })).not.toThrow();
  });

  it('is made with a word about a value that looks like a secret', () => {
    write('appliance.json', { ...manifest, env: { API_TOKEN: 'aB3xK9mQ2pL7vR5tY8wZ' } });
    const note =
      'Note: The value of "API_TOKEN" looks like a secret. Everyone who installs this app receives what is in `env`. ' +
      'Take it out if it is one.';
    const { status, stdout, stderr } = run(['package']);
    expect(status, stderr).toBe(0);
    expect(stdout.split('\n').filter((line) => line.startsWith('Note'))).toEqual([note]);
    const events = run(['package', '--json']).stdout.trim().split('\n');
    expect(events.map((line) => JSON.parse(line)).slice(-2)).toMatchObject([
      { type: 'stage', message: note },
      { type: 'result' },
    ]);
  });

  // Windows makes links only with a special right.
  it.skipIf(process.platform === 'win32')('is not written to a place outside the project', async () => {
    const outside = path.join(root, 'mine');
    fs.writeFileSync(outside, 'mine');
    const out = path.join(dir, 'shop.appliance.zip');
    fs.symlinkSync('../mine', out);
    await expect(pack(manifest)).rejects.toThrow(`${out} is a link to a place outside this folder`);
    expect(fs.readFileSync(outside, 'utf8')).toBe('mine');
    // A link that somebody else has to the project is theirs.
    fs.rmSync(out);
    fs.symlinkSync('shop/shop.appliance.zip', path.join(root, 'latest'));
    await pack(manifest, path.join(root, 'latest'));
    expect(verifyBundle(out).manifest.name).toBe('shop');
  });

  it.skipIf(process.platform === 'win32')('is not written outside when its folder becomes a link', async () => {
    fs.mkdirSync(path.join(dir, 'dist'));
    const onStage = (stage: string) => {
      if (!stage.startsWith('Writing')) return;
      fs.rmdirSync(path.join(dir, 'dist'));
      fs.symlinkSync(root, path.join(dir, 'dist'));
    };
    await expect(
      packageRunnableAppliance({
        manifest: packableManifest(manifest, dir),
        projectDir: dir,
        outputPath: path.join(dir, 'dist/a.zip'),
        onStage,
      })
    ).rejects.toThrow('is a link to a place outside this folder');
    expect(fs.readdirSync(root)).toEqual(['shop']);
  });

  it.skipIf(process.platform === 'win32')('holds nothing from outside the project', async () => {
    fs.mkdirSync(path.join(root, 'out/bin'), { recursive: true });
    fs.writeFileSync(path.join(root, 'out/bin/app'), 'secret');
    fs.symlinkSync('../../out', path.join(dir, 'payload/more'));
    fs.mkdirSync(path.join(dir, 'assets'));
    fs.symlinkSync('../../theirs', path.join(dir, 'assets/README.md'));
    fs.writeFileSync(path.join(root, 'theirs'), 'secret');
    const says = (file: string) => `${file} is a link to a place outside this folder, so it is not read`;
    const target = { root: 'payload/more/bin', entrypoint: 'app' };
    for (const [file, raw] of [
      ['payload/more/bin', { ...manifest, payload: { targets: { 'linux/arm64': target } } }],
      ['assets/README.md', { ...manifest, assets: { readme: 'assets/README.md' } }],
    ] as const) {
      expect(() => packableManifest(raw, dir)).toThrow(says(file));
      // Again when it is read: the folder may be another one after a long build.
      await expect(
        packageRunnableAppliance({
          manifest: packableManifest(raw),
          projectDir: dir,
          outputPath: path.join(dir, 'a.zip'),
        })
      ).rejects.toThrow(says(file));
    }
  });
});

it('finds the place of a mistake where the parser of Bun does not say it', () => {
  expect(jsonMistake('{\n "a": 1,\n}')).toMatchObject({ line: 2, column: 8 });
});
