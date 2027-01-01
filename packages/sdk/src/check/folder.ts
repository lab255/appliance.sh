import { leaves, manifestKind } from './check';
import { ignoredBy } from './ignore';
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
 * follows no link that leads out of the folder. To look at a project, what can
 * not be read is not there; to make something of it, that has to be an error.
 */
export interface ProjectFolder {
  /** What is in a folder; nothing when it can not be read. */
  entries(path: string): FolderEntry[];
  /** What a path leads to: `outside` the folder, a `link` to something in it, or what is there itself. */
  look(path: string): 'outside' | 'link' | 'file' | 'folder' | 'other' | undefined;
  /** The text at the beginning of a file. Undefined when there is none to read. */
  text(path: string, bytes: number): string | undefined;
  /** All the text of a file, or `null` when it has more than `most` bytes. Undefined when there is none to read. */
  whole(path: string, most: number): string | null | undefined;
}

const MOST_ENTRIES = 2_000;
const MOST_PAYLOAD_ENTRIES = 20_000;
const MOST_BUILD_ENTRIES = 100_000;
const MOST_KEY_BYTES = 4 * 1024 * 1024;
const MOST_IGNORE_BYTES = 8 * 1024 * 1024;
const SKIPPED = ['node_modules', '.git', '.venv', 'dist', 'build'];
const PYTHON_FILES = ['requirements.txt', 'Pipfile', 'pyproject.toml'];

/** The files that say how a project is built. They are read on this computer. */
export const BUILD_FILES: readonly string[] = [
  'Dockerfile',
  'Dockerfile.dockerignore',
  '.dockerignore',
  'package.json',
  ...PYTHON_FILES,
];

export interface FolderOptions {
  /** Whether the image of a container is built from this folder, and not from another or ready already. */
  isBuilt?: boolean;
  /** The folders in this one that images are built from, which `checkContext` looks at. */
  contexts?: readonly string[];
}

/**
 * What is wrong between a manifest and its folder. `found` is what
 * `checkManifest` says: a field that is wrong already is not looked up.
 */
export function checkFolder(
  raw: unknown,
  folder: ProjectFolder,
  found: readonly ManifestProblem[],
  { isBuilt = true, contexts = [] }: FolderOptions = {}
): ManifestProblem[] {
  const kind = manifestKind(raw);
  const problems = kind === 'v1' ? project(raw, folder) : kind === 'v2' ? app(raw, folder) : [];
  const fields = new Set(found.filter(({ level }) => level === 'problem').map(({ path }) => path));
  const type = valueAt(raw, ['type']);
  const said = (path: string) => problems.some(({ message }) => message.startsWith(`${visible(path)} `));
  return [
    ...problems.filter(({ path }) => !fields.has(path)),
    ...(type === 'container' && isBuilt ? checkContext(folder, kind === 'v1' ? { isProject: true } : {}) : []),
    ...strays(folder, type, contexts)
      .filter(({ path }) => !said(path))
      .map(({ problem }) => problem),
  ];
}

/** A project to run and deploy. */
function project(raw: unknown, folder: ProjectFolder): ManifestProblem[] {
  const links = BUILD_FILES.filter((name) => folder.look(name) === 'outside');
  const problems = links.map((name) => problem('folder.link:used', [], name, true));
  // The build script runs first, and can make what is not here yet.
  if (valueAt(raw, ['scripts', 'build'])) return problems;

  const has = (name: string) => links.includes(name) || folder.text(name, 0) !== undefined;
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
    if (typeof file !== 'string' || !need('assets.not-found', ['assets', field], file, 'file')) continue;
    if (isPrivateKey(folder, file)) problems.push(problem('folder.key:payload', ['assets', field], visible(file)));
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
      const at = [...path, 'root'];
      const isWhole = walk(folder, { from: root, most: MOST_PAYLOAD_ENTRIES }, (entry) => {
        const { kind, path: file } = entry;
        if (kind === 'link') {
          problems.push(problem('folder.link:used', at, visible(file), folder.look(file) === 'outside'));
        } else if (kind === 'file' && isPrivateKey(folder, file, entry.size)) {
          problems.push(problem('folder.key:payload', at, visible(file)));
        }
      });
      if (!isWhole) problems.push(problem('folder.many:payload', at, visible(root), MOST_PAYLOAD_ENTRIES));
    }
  }
  return problems;
}

/** What is never in the zip of a project, besides what begins with a dot. Its manifest is in it in another form. */
const NEVER_SENT = ignoredBy('appliance.json\nappliance.zip\n*.tar\nnode_modules');

export interface ContextOptions {
  dockerfile?: string;
  /** Whether it is a project to run and deploy, which is sent as a zip first. */
  isProject?: boolean;
}

/** What is not sent to build an image from a folder, or what is wrong with the list of it. */
function leftOut(
  folder: ProjectFolder,
  { dockerfile = 'Dockerfile', isProject }: ContextOptions
): NonNullable<Walk['isLeftOut']> | ManifestProblem {
  const names = [`${dockerfile}.dockerignore`, '.dockerignore'];
  const texts = names.map((name) => folder.whole(name, MOST_IGNORE_BYTES));
  // Half of a list would send what the other half leaves out, or the other way round.
  const large = names.find((_, index) => texts[index] === null);
  if (large) return problem('folder.ignore', [], visible(large));
  const [own, general] = texts;
  // Docker takes the list with the name of the Dockerfile only, and its older
  // builder the other one only. Which of them builds an app is not known here,
  // so it has to be in both. The zip of a project holds what the first takes.
  const lists = own == null || isProject ? [own ?? general ?? ''] : [own, general ?? ''];
  const ignored = lists.map(ignoredBy);
  const isWhole = ignored.every((list) => list.isWhole);
  return (path) => {
    if (isProject && (path.split('/').some((name) => name.startsWith('.')) || NEVER_SENT.has(path))) return 'whole';
    // The builder needs it in any case.
    if (path === dockerfile || !ignored.every((list) => list.has(path))) return undefined;
    return isWhole ? 'whole' : 'itself';
  };
}

/** What the zip of a project with a Dockerfile holds: files, links and folders. */
export function filesToBuild(folder: ProjectFolder): string[] {
  const paths: string[] = [];
  const isLeftOut = leftOut(folder, { isProject: true });
  if (typeof isLeftOut !== 'function') throw new Error(isLeftOut.message);
  walk(folder, { most: Infinity, isLeftOut }, ({ path }) => paths.push(path));
  return paths;
}

/**
 * The private keys in a folder that an image is built from: each file that is
 * sent to the builder is looked at, and none that `.dockerignore` leaves out.
 */
export function checkContext(folder: ProjectFolder, options: ContextOptions = {}): ManifestProblem[] {
  const problems: ManifestProblem[] = [];
  const isLeftOut = leftOut(folder, options);
  if (typeof isLeftOut !== 'function') return [isLeftOut];
  const isWhole = walk(folder, { most: MOST_BUILD_ENTRIES, isLeftOut }, ({ kind, path, size }) => {
    if (kind === 'file' && isPrivateKey(folder, path, size)) {
      problems.push(problem('folder.key:build', [], visible(path)));
    }
  });
  if (!isWhole) problems.push(problem('folder.many:build', [], MOST_BUILD_ENTRIES));
  return problems;
}

/**
 * What lies around near the top of the folder and should not be there. Of a
 * container only links: its keys are the business of `checkContext`.
 */
function strays(
  folder: ProjectFolder,
  type: unknown,
  contexts: readonly string[]
): Array<{ path: string; problem: ManifestProblem }> {
  const found: Array<{ path: string; problem: ManifestProblem }> = [];
  const isBuiltFrom = (path: string) => contexts.some((context) => !context || path.startsWith(`${context}/`));
  // The folder of each service can have one. Which folder that is, the file does not say.
  const isIgnored = (path: string) =>
    type === 'compound' &&
    path.split('/').some((_, index, parts) => {
      const text = folder.whole([...parts.slice(0, index), '.dockerignore'].join('/'), MOST_IGNORE_BYTES);
      return text != null && ignoredBy(text).has(parts.slice(index).join('/'));
    });
  const isLeftOut = (path: string) => (SKIPPED.includes(path) ? 'whole' : undefined);
  const isWhole = walk(folder, { levels: 2, most: MOST_ENTRIES, isLeftOut }, ({ kind, path, size }) => {
    if (kind === 'link' && folder.look(path) === 'outside') {
      found.push({ path, problem: problem('folder.link', [], visible(path)) });
    } else if (kind === 'file' && type !== 'container' && !isBuiltFrom(path) && isPrivateKey(folder, path, size)) {
      if (!isIgnored(path)) found.push({ path, problem: problem('folder.key', [], visible(path)) });
    }
  });
  if (!isWhole && type !== 'container') found.push({ path: '', problem: problem('folder.many', [], MOST_ENTRIES) });
  return found;
}

/** Whether a file is a private key, by its name or by what is in it. */
export function isPrivateKey(folder: ProjectFolder, path: string, size = 0): boolean {
  const name = path.slice(path.lastIndexOf('/') + 1);
  if (/^id_(?:rsa|dsa|ecdsa|ed25519)$|\.(?:p12|pfx|ppk)$/i.test(name)) return true;
  // A key can come after the certificates it belongs to.
  const isPem = /\.(?:pem|key|crt|cer|cert)$/i.test(name);
  if (!isPem && size > 64 * 1024) return false;
  const text = folder.text(path, isPem ? MOST_KEY_BYTES : 200) ?? '';
  if (holdsPrivateKey(text)) return true;
  // What else is written like a key is for everybody, such as a certificate. A Keynote document has the ending, too.
  return /\.(?:pem|key)$/i.test(name) && text !== '' && !text.includes('-----BEGIN ') && !text.startsWith('PK\u0003');
}

interface Walk {
  from?: string;
  levels?: number;
  /** How many files and folders to look at. */
  most: number;
  /** What is not shown: a folder with all that is in it, or only the folder itself. */
  isLeftOut?: (path: string) => 'whole' | 'itself' | undefined;
}

/** Shows `see` what is in a folder. Returns false when that is more than `most`. */
function walk(
  folder: ProjectFolder,
  { from = '', levels = Infinity, most, isLeftOut }: Walk,
  see: (entry: FolderEntry & { path: string }) => void
): boolean {
  const waiting = [{ path: from, level: 1 }];
  let seen = 0;
  for (const { path, level } of waiting) {
    for (const entry of folder.entries(path)) {
      const at = path ? `${path}/${entry.name}` : entry.name;
      const out = isLeftOut?.(at);
      if (out === 'whole' || (out && entry.kind !== 'folder')) continue;
      if ((seen += 1) > most) return false;
      if (!out) see({ ...entry, path: at });
      if (entry.kind === 'folder' && level < levels) waiting.push({ path: at, level: level + 1 });
    }
  }
  return true;
}
