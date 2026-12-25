import { shQuote } from './sh-quote.js';

// The parts of `appliance workspace` that need no VM: reading what a
// project asks for, and writing the scripts that set it up in the guest.
//
// A workspace is an existing project, cloned inside the shared VM and run
// there with its own tools: the Node it pins, its Docker services, its dev
// servers. Nothing from the project runs on this computer.

/** How a project is set up and run. `.appliance/workspace.json` in the
 *  project, or a file given with `--recipe`. Everything is optional; what
 *  is missing is worked out from the project's own files. */
export interface Recipe {
  /** System (Alpine) packages the setup needs, such as `cmake`. */
  packages?: string[];
  /** Commands run once, in order, from the project's folder. */
  setup?: string[];
  /** Long-running commands by name, each in a terminal you can attach to. */
  run?: Record<string, string>;
  /** Where the app answers once it is up, as a localhost address. */
  open?: string;
  /** An address that answers only once everything is up. Defaults to `open`. */
  ready?: string;
}

const NAME = /^[a-z0-9][a-z0-9-]{0,39}$/;
const BRANCH = /^[A-Za-z0-9_][\w./+#@-]{0,199}$/;
const PACKAGE = /^[a-z0-9][a-z0-9+._-]{0,63}$/;

export interface Source {
  name: string;
  /** Clone address; absent when naming a workspace that already exists. */
  url?: string;
  /** Branch to clone; the repository's default when absent. */
  branch?: string;
}

/** `https://github.com/opengovsg/FormSG`, `opengovsg/FormSG`, or the name
 *  of a workspace already in the VM. */
export function parseSource(text: string): Source {
  const github = /^([A-Za-z0-9][\w.-]*)\/([A-Za-z0-9][\w.-]*)$/.exec(text);
  const url = github ? `https://github.com/${github[1]}/${github[2]}.git` : text;
  if (!github && !text.includes(':')) {
    if (!NAME.test(text)) throw new Error(`'${text}' is not a workspace name or a repository address.`);
    return { name: text };
  }
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new Error(`'${text}' is not a repository address. Use https://…, or owner/name for GitHub.`);
  }
  if (parsed.protocol !== 'https:') throw new Error('Only https:// repositories can be opened.');
  if (parsed.username || parsed.password) {
    throw new Error('Leave the password or token out of the address: it would be saved inside the VM.');
  }
  const last = parsed.pathname.split('/').filter(Boolean).pop() ?? '';
  const name = last
    .replace(/\.git$/, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40);
  if (!NAME.test(name)) throw new Error(`Could not work out a name from '${text}'.`);
  return { name, url };
}

export function parseRecipe(text: string): Recipe {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (error) {
    throw new Error(`The recipe is not valid JSON: ${(error as Error).message}`);
  }
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) throw new Error('The recipe must be an object.');
  const { packages, setup, run, open, ready, ...rest } = raw as Record<string, unknown>;
  const unknown = Object.keys(rest).filter((key) => key !== '$schema');
  if (unknown.length) throw new Error(`The recipe has a field Appliance does not know: ${unknown.join(', ')}.`);
  const recipe: Recipe = {};
  if (packages !== undefined) {
    recipe.packages = strings(packages, 'packages');
    const bad = recipe.packages.find((name) => !PACKAGE.test(name));
    if (bad !== undefined) throw new Error(`'${bad}' is not a package name.`);
  }
  if (setup !== undefined) recipe.setup = strings(setup, 'setup');
  if (run !== undefined) {
    if (typeof run !== 'object' || run === null || Array.isArray(run)) {
      throw new Error('"run" must name each command, such as { "web": "npm run dev" }.');
    }
    for (const [name, command] of Object.entries(run)) {
      if (!NAME.test(name)) throw new Error(`'${name}' cannot name a command: use a-z, 0-9 and dashes.`);
      if (typeof command !== 'string' || !command.trim()) throw new Error(`"run.${name}" must be a command.`);
    }
    recipe.run = run as Record<string, string>;
  }
  if (open !== undefined) {
    if (typeof open !== 'string' || openPort(open) === null) {
      throw new Error('"open" must be a localhost address with a port, such as http://localhost:5173.');
    }
    recipe.open = open;
  }
  if (ready !== undefined) {
    if (typeof ready !== 'string' || openPort(ready) === null) {
      throw new Error('"ready" must be a localhost address with a port that answers once the project is up.');
    }
    recipe.ready = ready;
  }
  return recipe;
}

function strings(value: unknown, field: string): string[] {
  if (!Array.isArray(value) || value.some((item) => typeof item !== 'string' || !item.trim())) {
    throw new Error(`"${field}" must be a list of text.`);
  }
  return value as string[];
}

/** The port in a localhost address, or null when it is not one. */
export function openPort(address: string): number | null {
  try {
    const url = new URL(address);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
    if (url.hostname !== 'localhost' && url.hostname !== '127.0.0.1') return null;
    return url.port ? Number(url.port) : null;
  } catch {
    return null;
  }
}

/** The project files that say how it is built, by name. */
export type ProjectFiles = Record<string, string>;

export const PROJECT_FILES = [
  'package.json',
  '.node-version',
  '.nvmrc',
  '.npmrc',
  '.appliance/workspace.json',
  'pnpm-lock.yaml',
  'yarn.lock',
  'bun.lock',
  'package-lock.json',
  'compose.yaml',
  'compose.yml',
  'docker-compose.yaml',
  'docker-compose.yml',
] as const;

/** Only whether these are there matters, not what they say. */
const BY_PRESENCE = new Set<string>(PROJECT_FILES.filter((file) => /lock|compose/.test(file)));

export interface Project {
  /** The Node version or range it asks for, as written. */
  node?: string;
  manager?: { name: 'npm' | 'pnpm' | 'yarn' | 'bun'; version?: string };
  compose: boolean;
  recipe: Recipe;
}

export function readProject(files: ProjectFiles, given?: Recipe): Project {
  let pkg: Record<string, unknown> = {};
  try {
    pkg = JSON.parse(files['package.json'] ?? '{}') as Record<string, unknown>;
  } catch {
    // A broken package.json is the project's to report, by its own tools.
  }
  const engines = pkg.engines as Record<string, unknown> | undefined;
  const pinned = /^use-node-version\s*=\s*(\S+)/m.exec(files['.npmrc'] ?? '')?.[1];
  const node = [files['.node-version'], files['.nvmrc'], pinned, engines?.node]
    .map((value) => (typeof value === 'string' ? value.trim() : ''))
    .find(Boolean);

  const declared = /^(npm|pnpm|yarn|bun)@(\d+\.\d+\.\d+[\w.-]*)/.exec(String(pkg.packageManager ?? ''));
  const locked = (
    [
      ['pnpm-lock.yaml', 'pnpm'],
      ['yarn.lock', 'yarn'],
      ['bun.lock', 'bun'],
      ['package-lock.json', 'npm'],
    ] as const
  ).find(([file]) => file in files)?.[1];
  const name = (declared?.[1] ?? locked ?? (files['package.json'] ? 'npm' : undefined)) as
    | NonNullable<Project['manager']>['name']
    | undefined;
  const manager = name && { name, ...(declared ? { version: declared[2] } : {}) };
  const compose = PROJECT_FILES.some((file) => file.includes('compose') && file in files);

  const own = files['.appliance/workspace.json'];
  const recipe = { ...(given ?? (own ? parseRecipe(own) : {})) };
  if (!recipe.setup && manager) recipe.setup = [`${manager.name} install`];
  if (!recipe.run) {
    const scripts = (pkg.scripts ?? {}) as Record<string, unknown>;
    const script = ['dev', 'start'].find((key) => typeof scripts[key] === 'string');
    recipe.run = {
      ...(compose ? { services: 'docker compose up' } : {}),
      ...(manager && script ? { app: `${manager.name} run ${script}` } : {}),
    };
  }
  return { ...(node ? { node } : {}), ...(manager ? { manager } : {}), compose, recipe };
}

/** Docker is needed when the project has compose services, or says so. */
export function needsDocker(project: Project): boolean {
  const commands = [...(project.recipe.setup ?? []), ...Object.values(project.recipe.run ?? {})];
  return project.compose || commands.some((command) => /\bdocker\b/.test(command));
}

// ---- scripts run in the guest ------------------------------------------

const HOME = '/persist/workspace';
const STATE = `${HOME}/.appliance/workspaces`;

export const projectDir = (name: string): string => `${HOME}/${name}`;
export const sessionId = (name: string, command: string): string => `${name}-${command}`;
const envFile = (name: string): string => `${STATE}/${name}.env`;

/** Where the project's own tools come first. Everything run for it, and
 *  every terminal opened in it, starts from here. */
export const enter = (name: string): string =>
  `cd ${projectDir(name)} && { [ ! -f ${envFile(name)} ] || . ${envFile(name)}; }`;

export function cloneScript(source: Source): string {
  const dir = projectDir(source.name);
  const { branch } = source;
  if (branch !== undefined && !BRANCH.test(branch)) throw new Error(`'${branch}' is not a branch name.`);
  // Switching here could lose work, so another branch gets its own VM.
  const sameBranch = branch
    ? [
        `HAVE=$(git -C ${dir} branch --show-current)`,
        `[ "$HAVE" = ${shQuote(branch)} ] || { echo "${source.name} is here already, on branch '$HAVE'. ` +
          `Switch it there, or open the other branch beside it with --vm <name>."; exit 1; }`,
      ]
    : [];
  if (!source.url) {
    return [`[ -d ${dir} ] || { echo "There is no workspace called ${source.name}."; exit 1; }`, ...sameBranch].join(
      '\n'
    );
  }
  const only = branch ? `--branch ${shQuote(branch)} ` : '';
  return [
    `if [ -d ${dir}/.git ]; then echo "Already here: ${dir}"; else`,
    `  GIT_TERMINAL_PROMPT=0 git clone --depth 50 ${only}${shQuote(source.url)} ${dir} || exit 1`,
    'fi',
    ...sameBranch,
  ].join('\n');
}

/** Prints each project file as `name<TAB>base64`, one a line. */
export function readFilesScript(name: string): string {
  const each = PROJECT_FILES.map((file) =>
    BY_PRESENCE.has(file)
      ? `[ ! -f ${file} ] || printf '%s\\t\\n' ${file}`
      : `[ ! -f ${file} ] || printf '%s\\t%s\\n' ${file} "$(base64 ${file} | tr -d '\\n')"`
  );
  return [`cd ${projectDir(name)} || exit 1`, ...each].join('\n');
}

export function parseFiles(stdout: string): ProjectFiles {
  const files: ProjectFiles = {};
  for (const line of stdout.split(/\r?\n/)) {
    const [name, data] = line.split('\t');
    if (data === undefined || !(PROJECT_FILES as readonly string[]).includes(name)) continue;
    files[name] = Buffer.from(data, 'base64').toString('utf8');
  }
  return files;
}

/**
 * Put the project's Node and package manager in place.
 *
 * The guest is Alpine, whose C library (musl) nodejs.org publishes no
 * builds for, so a pinned version comes from the Node project's own
 * unofficial-builds server, checked against its published checksums. With
 * that Node first on PATH, pnpm, which would otherwise stop at
 * ERR_PNPM_MUSL, finds the version it wants already there.
 */
export function toolsScript(name: string, project: Project): string {
  const env = envFile(name);
  const lines = ['set -e', `mkdir -p ${STATE} ${HOME}/.appliance/node`, `: > ${env}`, `cd ${projectDir(name)}`];
  if (project.node) {
    lines.push(
      `WANT=${shQuote(project.node)}`,
      'B=https://unofficial-builds.nodejs.org/download/release',
      'ARCH=$(uname -m | sed "s/aarch64/arm64/;s/x86_64/x64/")',
      // npm's own semver decides, so ranges mean what they mean everywhere.
      `export SEMVER=$(dirname "$(readlink -f "$(command -v npm)")")/../node_modules/semver`,
      `if node -e 'process.exit(require(process.env.SEMVER).satisfies(process.version, process.argv[1]) ? 0 : 1)' "$WANT"; then`,
      '  echo "Node $(node -v)"',
      'else',
      `  VERSION=$(curl -fsSL $B/index.json | node -e '`,
      '    const semver = require(process.env.SEMVER), [want, file] = process.argv.slice(1);',
      '    const all = JSON.parse(require("fs").readFileSync(0, "utf8")).filter((r) => r.files.includes(file));',
      '    const lts = /^lts/.test(want);',
      '    const found = all.find((r) => (lts ? r.lts : semver.satisfies(r.version, want)));',
      `    process.stdout.write(found ? found.version : "")' "$WANT" "linux-$ARCH-musl")`,
      '  [ -n "$VERSION" ] || { echo "No Node build matches $WANT for this VM."; exit 1; }',
      `  DIR=${HOME}/.appliance/node/$VERSION`,
      '  if [ ! -x $DIR/bin/node ]; then',
      '    echo "Installing Node $VERSION"',
      '    FILE=node-$VERSION-linux-$ARCH-musl.tar.gz; TMP=$(mktemp -d)',
      '    curl -fsSL -o $TMP/$FILE $B/$VERSION/$FILE',
      '    curl -fsSL $B/$VERSION/SHASUMS256.txt | grep "  $FILE\\$" > $TMP/sum',
      '    (cd $TMP && sha256sum -c sum >/dev/null)',
      '    mkdir -p $DIR.part && tar xzf $TMP/$FILE --strip 1 -C $DIR.part && rm -rf $TMP $DIR && mv $DIR.part $DIR',
      '  fi',
      `  echo "export PATH=$DIR/bin:\\$PATH" >> ${env}`,
      `  . ${env}; echo "Node $(node -v)"`,
      'fi'
    );
  }
  const manager = project.manager;
  if (manager && manager.name !== 'npm') {
    const pkg = `${manager.name}@${manager.version ?? 'latest'}`;
    const check = manager.version
      ? `[ "$(cd / && ${manager.name} --version 2>/dev/null)" = ${shQuote(manager.version)} ]`
      : `command -v ${manager.name} >/dev/null`;
    // A folder of its own, so two projects can pin two versions.
    const prefix = `${HOME}/.appliance/tools/${pkg}`;
    lines.push(
      `if [ -d ${prefix} ]; then echo "export PATH=${prefix}/bin:\\$PATH" >> ${env}; . ${env}; fi`,
      `${check} || {`,
      `  npm install -g --silent --prefix ${prefix} ${pkg}`,
      `  echo "export PATH=${prefix}/bin:\\$PATH" >> ${env}; . ${env}`,
      '}',
      `echo "${manager.name} $(cd / && ${manager.name} --version)"`
    );
  }
  return lines.join('\n');
}

/** Run as root: the packages live in memory and go when the VM stops, so
 *  this runs on every open (from the VM's own cache after the first). */
export const packagesScript = (packages: string[]): string =>
  `apk info -e ${packages.join(' ')} 2>/dev/null | sort -u | wc -l | grep -qx ${new Set(packages).size} || ` +
  `apk add --wait 300 --no-progress ${packages.join(' ')} >/tmp/apk.log 2>&1 || { tail -5 /tmp/apk.log; exit 1; }`;

/** Setup runs again when its commands or the lockfiles change. */
export function setupScript(name: string, setup: string[], force: boolean): string {
  const stamp = `${STATE}/${name}.setup`;
  const steps = setup.map(
    (command) =>
      `printf '\\n» %s\\n' ${shQuote(command)}; (${command}\n) </dev/null || ` +
      `{ code=$?; printf '\\nThis step failed (exit %s): %s\\n' $code ${shQuote(command)}; exit 1; }`
  );
  return [
    enter(name),
    'export CI=1 PAGER=cat',
    `NOW=$( (echo ${shQuote(setup.join('\n'))}; cat pnpm-lock.yaml yarn.lock bun.lock package-lock.json 2>/dev/null) | sha256sum)`,
    `if [ ${force ? 1 : 0} = 0 ] && [ "$(cat ${stamp} 2>/dev/null)" = "$NOW" ]; then echo "Already set up"; exit 0; fi`,
    ...steps,
    `echo "$NOW" > ${stamp}`,
  ].join('\n');
}

const TMUX = 'tmux -L appliance -f /etc/appliance/tmux.conf';

/** Start each command in its own terminal, leaving running ones alone.
 *  The terminal stays after a command ends, so what it said can be read. */
export function runScript(name: string, run: Record<string, string>): string {
  return Object.entries(run)
    .map(([key, command]) => {
      const session = `appliance-${sessionId(name, key)}`;
      const inside = `${enter(name)}; ${command}\ncode=$?; echo; echo "[${key} ended, exit $code]"; exec bash -l`;
      return (
        `if ${TMUX} has-session -t =${session} 2>/dev/null; then echo "${key}: already running"; else ` +
        `${TMUX} new-session -d -s ${session} ${shQuote(`bash -lc ${shQuote(inside)}`)} && echo "${key}: started"; fi`
      );
    })
    .join('\n');
}

/** Says `answers` once the app does, seen from inside the VM. A server error
 *  is not an answer yet, as in `answers` for this computer. */
export const answersScript = (address: string, seconds: number): string =>
  [
    `while [ $SECONDS -lt ${seconds} ]; do`,
    `  CODE=$(curl -sL --noproxy '*' -m 3 -o /dev/null -w '%{http_code}' ${shQuote(address)})`,
    '  if [ "${CODE:-0}" -ge 100 ] && [ "$CODE" -lt 500 ]; then echo answers; break; fi',
    '  sleep 1',
    'done',
  ].join('\n');

export const stopScript = (name: string, run: Record<string, string>, compose: boolean): string =>
  [
    ...Object.keys(run).map((key) => `${TMUX} kill-session -t =appliance-${sessionId(name, key)} 2>/dev/null`),
    ...(compose ? [`cd ${projectDir(name)} && docker compose stop 2>/dev/null`] : []),
    'true',
  ].join('\n');
