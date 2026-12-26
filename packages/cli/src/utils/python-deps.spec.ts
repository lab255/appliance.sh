import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { applianceFullInput } from '@appliance.sh/sdk';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { buildApplianceZip } from './build-package.js';
import { environmentPython } from './python-deps.js';

it('uses the Python of the environment', () => {
  expect(environmentPython('env', 'win32')).toBe(path.join('env', 'Scripts', 'python.exe'));
  expect(environmentPython('env', 'linux')).toBe(path.join('env', 'bin', 'python'));
});

// Before 21.3, pip could install such a package only with setuptools.
const PIP = 'import ensurepip; v = ensurepip.version().split("."); exit((int(v[0]), int(v[1])) < (21, 3))';
const hasPython = spawnSync('python', ['-c', PIP]).status === 0;

/** Makes a package without anything from the network. */
const BACKEND = `import os, zipfile
name = os.environ["NAMES"].split(",")[int(open("number").read())]
def build_wheel(folder, *rest):
    wheel = name + "-1-py3-none-any.whl"
    info = name + "-1.dist-info/"
    with zipfile.ZipFile(os.path.join(folder, wheel), "w") as file:
        file.writestr(info + "METADATA", "Metadata-Version: 2.1\\nName: " + name + "\\nVersion: 1\\n")
        file.writestr(info + "WHEEL", "Wheel-Version: 1.0\\nGenerator: test\\nRoot-Is-Purelib: true\\nTag: py3-none-any\\n")
        file.writestr(info + "RECORD", "")
    return wheel
build_editable = build_wheel
`;

// Real Python and pip, which read the project's own requirements.txt in the
// project's own folder: every form that pip knows works.
describe.runIf(hasPython)('requirements', () => {
  let dir: string;
  const before = process.cwd();
  const names: string[] = [];

  beforeEach(() => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'python-deps-')));
    names.length = 0;
    fs.mkdirSync(path.join(dir, 'app'));
    process.chdir(path.join(dir, 'app'));
  });
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    process.chdir(before);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  function write(file: string, text: string): void {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, text);
  }
  function packageAt(folder: string, name: string): void {
    write(`${folder}/number`, String(names.push(name) - 1));
    write(`${folder}/backend.py`, BACKEND);
    const system = 'requires = []\nbuild-backend = "backend"\nbackend-path = ["."]';
    write(`${folder}/pyproject.toml`, `[build-system]\n${system}\n[project]\nname = "${name}"\nversion = "1"\n`);
  }

  it('are installed as pip reads them', { timeout: 180_000 }, async () => {
    packageAt('.', 'app');
    for (const name of ['one', 'two', 'three', 'four', 'five', 'six']) packageAt(`../${name}`, name);
    packageAt('../lib tools', 'seven');
    write(
      'requirements.txt',
      `-rrequirements/base.txt
-cconfig/constraints.txt
-e \${LIBRARY}
-e file://\${LIBRARIES}/lib%20tools#egg=seven
-e ../app
../two ; python_version > "3"
three @ file://\${LIBRARIES}/three
--editable=../four  # ours
-e \\
  ../five
`
    );
    // The path of a list is relative to the list, that of a package is not.
    write('requirements/base.txt', '-r ../../shared/more.txt\n');
    write('../shared/more.txt', '-e ../six\n');
    write('config/constraints.txt', '-c ../../shared/limits.txt\n');
    write('../shared/limits.txt', 'six==1\n');
    write('pip.py', "open('wrong', 'w')");
    write('run.sh', 'mine');
    write('.venv/installed', 'mine');
    vi.stubEnv('NAMES', names.join());
    vi.stubEnv('LIBRARY', '../one');
    vi.stubEnv('LIBRARIES', process.platform === 'win32' ? `/${dir.replace(/\\/g, '/')}` : dir);
    vi.stubEnv('PIP_NO_INDEX', '1');

    const python = { type: 'framework', framework: 'python', includes: ['.venv/**'] };
    const appliance = applianceFullInput.parse({ manifest: 'v1', name: 'demo', ...python });
    await buildApplianceZip({ appliance, outputPath: path.join(dir, 'a.zip') });

    const zip = fs.readFileSync(path.join(dir, 'a.zip'), 'latin1');
    for (const name of names) expect(zip).toContain(`/${name}-1.dist-info/METADATA`);
    expect(fs.existsSync('wrong')).toBe(false);
    expect(fs.readFileSync('run.sh', 'utf8')).toBe('mine');
    expect(fs.readdirSync('.venv')).toEqual(['installed']);
  });
});
