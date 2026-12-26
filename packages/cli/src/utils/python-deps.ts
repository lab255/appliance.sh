import { execFileSync, type StdioOptions } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';

const REQUIREMENTS = 'requirements.txt';

/** The Python of a virtual environment. */
export function environmentPython(environment: string, platform = process.platform): string {
  return platform === 'win32'
    ? path.join(environment, 'Scripts', 'python.exe')
    : path.join(environment, 'bin', 'python');
}

/**
 * Install the project's `requirements.txt` into a new virtual environment.
 *
 * pip builds a package that is a folder (`-e .`, `../lib`) in that folder, and
 * leaves files there. So it gets a copy of the project and of what the
 * requirements name outside of it, all in the same places to one another.
 */
export function installRequirements(project: string, environment: string, tempDir: string, stdio: StdioOptions): void {
  const root = fs.realpathSync(project);
  const outside = pathsOutside(root, path.join(root, REQUIREMENTS));
  let top = root;
  while (!outside.every((each) => isInside(top, each))) top = path.dirname(top);

  fs.mkdirSync(tempDir, { recursive: true });
  const copyOf = (each: string) => path.join(tempDir, path.relative(top, each));
  for (const each of [root, ...outside]) copy(each, copyOf(each), [fs.realpathSync(tempDir)]);

  const cwd = copyOf(root);
  execFileSync('python', ['-m', 'venv', environment], { cwd, stdio });
  execFileSync(environmentPython(environment), ['-m', 'pip', 'install', '-r', REQUIREMENTS, '-q'], {
    cwd,
    stdio,
    // For `file://${PWD}/lib`, which pip fills in.
    env: { ...process.env, PWD: cwd },
  });
}

function isInside(folder: string, file: string): boolean {
  const relative = path.relative(folder, file);
  return relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}

/** What a requirements file names with a relative path that leaves the project. */
function pathsOutside(project: string, file: string, seen = new Set<string>()): string[] {
  if (seen.has(file)) return [];
  seen.add(file);
  const found: string[] = [];
  const text = fs.readFileSync(file, 'utf8').replace(/\\\r?\n/g, '');
  for (const line of text.split(/\r?\n/)) {
    const [, option = '', rest] = /^(--?[a-z-]+)?[\s=]*(.*)$/.exec(line.replace(/(^|\s)#.*$/, '').trim()) ?? [];
    const value = rest
      .replace(/\s+--?[a-z].*$|\s*;.*$/, '')
      .replace(/^[\w.-]+(\[[^\]]*\])?\s*@\s*/, '')
      .replace(/^(["'])(.*)\1$/, '$2')
      .replace(/^file:(\/\/\$\{PWD\}\/)?/, '')
      .replace(/#.*$|\[[^\]]*\]$/, '');
    // pip looks for these next to the file that names them, for others in the project.
    const isFile = /^(-r|-c|--requirement|--constraint)$/.test(option);
    const target = path.resolve(isFile || /^(-f|--find-links)$/.test(option) ? path.dirname(file) : project, value);
    if (!value || path.isAbsolute(value) || !fs.existsSync(target)) continue;
    if (!isInside(project, target)) found.push(target);
    if (isFile) found.push(...pathsOutside(project, target, seen));
  }
  return found;
}

/** Links are followed: one that leads out of the project would lead pip there. */
function copy(from: string, to: string, parents: string[]): void {
  try {
    const stat = fs.statSync(from);
    if (stat.isFile()) {
      fs.mkdirSync(path.dirname(to), { recursive: true });
      fs.copyFileSync(from, to, fs.constants.COPYFILE_FICLONE);
      fs.chmodSync(to, stat.mode | 0o200);
    } else if (stat.isDirectory()) {
      const real = fs.realpathSync(from);
      if (parents.includes(real)) return;
      const names = fs.readdirSync(from);
      const isStart = parents.length === 1;
      if (names.includes('pyvenv.cfg') && !isStart) return;
      fs.mkdirSync(to, { recursive: true });
      for (const name of names) {
        if (name !== 'node_modules') copy(path.join(from, name), path.join(to, name), [...parents, real]);
      }
    }
  } catch (error) {
    // Such as a database's folder, or a link to nothing. pip says so if it needs one.
    if (!['EACCES', 'EPERM', 'ENOENT', 'ELOOP'].includes((error as NodeJS.ErrnoException).code ?? '')) throw error;
  }
}
