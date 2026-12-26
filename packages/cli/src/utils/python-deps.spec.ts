import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { environmentPython, installRequirements } from './python-deps.js';

let dir: string;
let project: string;
let temp: string;

beforeEach(() => {
  dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'python-deps-')));
  project = path.join(dir, 'repo/apps/web');
  temp = path.join(dir, 'temp');
  for (const each of [project, temp]) fs.mkdirSync(each, { recursive: true });
});

afterEach(() => {
  vi.unstubAllEnvs();
  fs.rmSync(dir, { recursive: true, force: true });
});

function write(file: string, text: string): void {
  fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
  fs.writeFileSync(path.join(dir, file), text);
}

const install = (tempDir = path.join(temp, 'source')) =>
  installRequirements(project, path.join(temp, '.venv'), tempDir, 'ignore');

const filesIn = (folder: string) =>
  fs
    .readdirSync(path.join(dir, folder), { recursive: true, encoding: 'utf8' })
    .filter((name) => fs.statSync(path.join(dir, folder, name)).isFile())
    .map((name) => name.split(path.sep).join('/'))
    .sort();

it('uses the Python of the environment', () => {
  expect(environmentPython('env', 'win32')).toBe(path.join('env', 'Scripts', 'python.exe'));
  expect(environmentPython('env', 'linux')).toBe(path.join('env', 'bin', 'python'));
});

// The runner has a real Python there; a list without packages needs no network.
it.runIf(process.platform === 'win32' && process.env.CI)(
  'installs with real Python on Windows',
  () => {
    write('repo/apps/web/requirements.txt', '# nothing yet\n');
    install();
    expect(fs.existsSync(path.join(temp, '.venv', 'Scripts', 'python.exe'))).toBe(true);
  },
  120_000
);

// A stand-in for `python`. Its pip leaves a file in each folder that
// FOLDERS names, as the real one does, and fails without the folder.
describe.skipIf(process.platform === 'win32')('packages that are folders', () => {
  beforeEach(() => {
    write(
      'bin/python',
      `#!/bin/sh
if [ "$2" = venv ]; then mkdir -p "$3/bin" && cp "$0" "$3/bin/python"; exit; fi
[ "$PWD" = "$(pwd -P)" ] && [ "$*" = "-m pip install -r requirements.txt -q" ] || exit 1
echo "$FOLDERS" | while read -r folder; do echo new > "$folder/PKG-INFO" || exit 1; done\n`
    );
    fs.chmodSync(path.join(dir, 'bin/python'), 0o755);
    vi.stubEnv('PATH', `${path.join(dir, 'bin')}:${process.env.PATH}`);
  });

  function installs(requirements: string, folders: string[]): void {
    write('repo/apps/web/requirements.txt', requirements);
    vi.stubEnv('FOLDERS', folders.join('\n'));
    const before = filesIn('repo');
    install();
    expect(filesIn('repo')).toEqual(before);
  }

  it('are installed from a copy: the project', () => {
    write('repo/apps/web/PKG-INFO', 'mine');
    fs.chmodSync(path.join(project, 'PKG-INFO'), 0o444);
    installs('-e .', ['.']);
    expect(fs.readFileSync(path.join(project, 'PKG-INFO'), 'utf8')).toBe('mine');
  });

  it.each([
    '-e ../../libs/one',
    '--editable=../../libs/one  # ours',
    '../../libs/one[extra] ; python_version > "3"',
    'one @ file:../../libs/one',
    '-e file:../../libs/one#egg=one',
    '-e file://${PWD}/../../libs/one',
    '-e "../../libs/one"',
    '-e \\\n  ../../libs/one',
    'flask\r\n./../../libs/one --config-settings a=b\r\n',
  ])('are installed from a copy: outside of the project, as %j', (requirements) => {
    write('repo/libs/one/setup.py', 'setup');
    installs(requirements, ['../../libs/one']);
  });

  it('are installed from a copy: named by another list of requirements', () => {
    write('repo/libs/one/setup.py', 'setup');
    write('repo/libs/two/setup.py', 'setup');
    // The path of a list is relative to the list that names it, that of a package is not.
    write('repo/shared/base.txt', '-r more/dev.txt\n-e ../../libs/one\n');
    write('repo/shared/more/dev.txt', '-r ../base.txt\n-e ../../libs/two\n');
    installs('-r ../../shared/base.txt', ['../../libs/one', '../../libs/two']);
    expect(filesIn('temp/source')).toEqual([
      'apps/web/requirements.txt',
      'libs/one/PKG-INFO',
      'libs/one/setup.py',
      'libs/two/PKG-INFO',
      'libs/two/setup.py',
      'shared/base.txt',
      'shared/more/dev.txt',
    ]);
  });

  it('are installed from a copy: behind a link', () => {
    write('repo/libs/one/setup.py', 'setup');
    fs.symlinkSync('../../libs', path.join(project, 'libs'));
    installs('-e ./libs/one', ['libs/one']);
  });

  it('are found next to things that cannot be copied', () => {
    write('repo/apps/web/data/private', '');
    write('repo/apps/web/node_modules/a/index.js', '');
    write('repo/apps/web/env/pyvenv.cfg', '');
    fs.symlinkSync('nowhere', path.join(project, 'dead'));
    fs.symlinkSync('..', path.join(project, 'around'));
    fs.chmodSync(path.join(project, 'data/private'), 0);
    write('repo/apps/web/requirements.txt', '-e .');
    vi.stubEnv('FOLDERS', '.');
    install();
    expect(filesIn('temp/source')).toEqual(['PKG-INFO', 'requirements.txt']);
  });

  it('are installed when the project is a virtual environment itself', () => {
    write('repo/apps/web/pyvenv.cfg', '');
    installs('-e .', ['.']);
  });

  it('are installed when temporary folders are in the project', () => {
    temp = path.join(project, 'temp');
    fs.mkdirSync(temp);
    write('repo/apps/web/requirements.txt', '-e .');
    vi.stubEnv('FOLDERS', '.');
    install();
    expect(filesIn('repo/apps/web/temp/source')).toEqual(['PKG-INFO', 'requirements.txt']);
  });
});
