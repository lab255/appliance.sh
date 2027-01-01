import { leaves, manifestKind } from './check';
import { valueAt } from './model';
import { problem, type ManifestProblem, type Path } from './problem';
import { visible } from './quote';
import { holdsPrivateKey } from './secret';

export interface FolderEntry {
  name: string;
  /** What it is itself: a link is a link, also one to a folder. */
  kind: 'file' | 'folder' | 'link' | 'other';
  /** In bytes, for a file. */
  size: number;
}

/**
 * The folder of a project, for reading only. Paths are relative, with `/`. It
 * follows no link that leads out of the folder.
 */
export interface ProjectFolder {
  /** What is in a folder; nothing when it can not be read. */
  entries(path: string): FolderEntry[];
  /** What a path leads to: `outside` the folder, a `link` to something in it, or what is there itself. */
  look(path: string): 'outside' | 'link' | 'file' | 'folder' | 'other' | undefined;
  /** The text at the beginning of a file, or undefined when there is none to read. */
  text(path: string, bytes: number): string | undefined;
}

const MOST_ENTRIES = 2_000;
const MOST_PAYLOAD_ENTRIES = 20_000;
const SKIPPED = ['node_modules', '.git', '.venv', 'dist', 'build'];
const PYTHON_FILES = ['requirements.txt', 'Pipfile', 'pyproject.toml'];

/** The files that say how a project is built. They are read on this computer. */
export const BUILD_FILES: readonly string[] = ['Dockerfile', '.dockerignore', 'package.json', ...PYTHON_FILES];

/**
 * What is wrong between a manifest and its folder. `found` is what
 * `checkManifest` says: a field that is wrong already is not looked up.
 */
export function checkFolder(raw: unknown, folder: ProjectFolder, found: readonly ManifestProblem[]): ManifestProblem[] {
  const kind = manifestKind(raw);
  const problems = kind === 'v1' ? project(raw, folder) : kind === 'v2' ? app(raw, folder) : [];
  const fields = new Set(found.filter(({ level }) => level === 'problem').map(({ path }) => path));
  return [...problems.filter(({ path }) => !fields.has(path)), ...strays(folder, problems)];
}

/** A project to run and deploy. */
function project(raw: unknown, folder: ProjectFolder): ManifestProblem[] {
  const links = BUILD_FILES.filter((name) => folder.look(name) === 'outside');
  const problems = links.map((name) => problem('folder.link:used', [], name, true));
  // The build script runs first, and can make what is not here yet.
  if (typeof valueAt(raw, ['scripts', 'build']) === 'string') return problems;

  const has = (name: string) => folder.look(name) !== undefined;
  const type = valueAt(raw, ['type']);
  if (type === 'container' && !has('Dockerfile')) problems.push(problem('dockerfile.missing', ['type']));
  if (type !== 'framework') return problems;

  const named = valueAt(raw, ['framework']) ?? 'auto';
  const isPython = named === 'python' || (named === 'auto' && !has('package.json') && PYTHON_FILES.some(has));
  const isUnknown = named === 'auto' && !isPython && !has('package.json');
  if (valueAt(raw, ['scripts', 'start'])) return problems;
  if (isUnknown && !has('index.js')) problems.push(problem('framework.none', ['framework']));
  else if (isPython && !has('app.py'))
    problems.push(problem('start.none', ['scripts', 'start'], 'app.py', 'python main.py'));
  else if (!isPython && !has('index.js') && !npmStarts(folder)) {
    problems.push(problem('start.none', ['scripts', 'start'], 'index.js', 'node server.js'));
  }
  return problems;
}

function npmStarts(folder: ProjectFolder): boolean {
  try {
    return Boolean(valueAt(JSON.parse(folder.text('package.json', 1024 * 1024) ?? 'null'), ['scripts', 'start']));
  } catch {
    return false;
  }
}

/** An app to package: what its file names has to be in the folder, and no link. */
function app(raw: unknown, folder: ProjectFolder): ManifestProblem[] {
  const problems: ManifestProblem[] = [];
  const need = (
    key: 'assets.not-found' | 'payload.not-found',
    path: Path,
    file: string,
    kind: 'file' | 'folder'
  ): boolean => {
    const there = folder.look(file);
    if (there === 'outside' || there === 'link') {
      problems.push(problem('folder.link:used', path, visible(file), there === 'outside'));
    } else if (there !== kind) problems.push(problem(key, path, file));
    return there === kind;
  };

  for (const field of ['icon', 'readme']) {
    const file = valueAt(raw, ['assets', field]);
    if (typeof file === 'string') need('assets.not-found', ['assets', field], file, 'file');
  }
  const looked = new Set<string>();
  for (const service of leaves(raw)) {
    const targets = valueAt(service.value, ['payload', 'targets']);
    if (valueAt(service.value, ['type']) !== 'binary' || typeof targets !== 'object' || targets === null) continue;
    for (const [platform, target] of Object.entries(targets)) {
      const [root, entrypoint] = [valueAt(target, ['root']), valueAt(target, ['entrypoint'])];
      const path = [...service.path, 'payload', 'targets', platform];
      if (typeof root !== 'string' || !need('payload.not-found', [...path, 'root'], root, 'folder')) continue;
      if (typeof entrypoint === 'string') {
        need('payload.not-found', [...path, 'entrypoint'], `${root}/${entrypoint}`, 'file');
      }
      if (looked.has(root)) continue;
      looked.add(root);
      const link = [...walk(folder, root, Infinity, MOST_PAYLOAD_ENTRIES)].find((entry) => entry.kind === 'link');
      if (link) {
        problems.push(
          problem('folder.link:used', [...path, 'root'], visible(link.path), folder.look(link.path) === 'outside')
        );
      }
    }
  }
  return problems;
}

/** What lies around in the folder and should not be there. */
function strays(folder: ProjectFolder, problems: readonly ManifestProblem[]): ManifestProblem[] {
  const notes: ManifestProblem[] = [];
  for (const entry of walk(folder, '', 2, MOST_ENTRIES)) {
    const path = visible(entry.path);
    if (entry.kind === 'link' && folder.look(entry.path) === 'outside') {
      if (!problems.some(({ message }) => message.startsWith(`${path} `))) notes.push(problem('folder.link', [], path));
    } else if (entry.kind === 'file' && isPrivateKey(folder, entry)) notes.push(problem('folder.key', [], path));
  }
  return notes;
}

function isPrivateKey(folder: ProjectFolder, { path, name, size }: FolderEntry & { path: string }): boolean {
  if (/^id_(?:rsa|ed25519)$|\.p12$/i.test(name)) return true;
  const isNamed = /\.(?:pem|key)$/i.test(name);
  if (size > 64 * 1024 && !isNamed) return false;
  const start = folder.text(path, 200) ?? '';
  if (holdsPrivateKey(start)) return true;
  // A certificate and a public key have the same ending and are for everybody, and so has a Keynote document.
  return isNamed && !/^-----BEGIN (?:.*CERTIFICATE|.*PUBLIC KEY)/.test(start) && !start.startsWith('PK\u0003');
}

function* walk(
  folder: ProjectFolder,
  from: string,
  levels: number,
  most: number
): Generator<FolderEntry & { path: string }> {
  const waiting = [{ path: from, level: 1 }];
  let seen = 0;
  for (const { path, level } of waiting) {
    for (const entry of folder.entries(path)) {
      if ((seen += 1) > most) return;
      const at = path ? `${path}/${entry.name}` : entry.name;
      if (!from && SKIPPED.includes(entry.name)) continue;
      yield { ...entry, path: at };
      if (entry.kind === 'folder' && level < levels) waiting.push({ path: at, level: level + 1 });
    }
  }
}
