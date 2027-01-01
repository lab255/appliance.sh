import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { Command } from 'commander';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { applianceFileSchema, jsonMistake } from '@appliance.sh/sdk';
import { ROWS, V1, V1_FOLDER, V2, V2_FOLDER } from '../../sdk/src/check/check.data.js';
import { packableManifest, packageRunnableAppliance } from './utils/build-package.js';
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
    // Bun keeps what it compiles in the home folder, unless it is told not to.
    env: {
      BUN_RUNTIME_TRANSPILER_CACHE_PATH: '0',
      PATH: process.env.PATH,
      SystemRoot: process.env.SystemRoot,
      HOME: home,
      USERPROFILE: home,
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
      close(fs, ['writeFileSync', 'writeFile', 'mkdirSync', 'mkdtempSync', 'createWriteStream', 'renameSync']);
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
  const NOTES = ['env.secret:app', 'license.public-domain', 'payload.here', 'assets.no-icon', 'folder.link'];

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
