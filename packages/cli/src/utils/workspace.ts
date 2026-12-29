import { adapterForType, installCommandFor, supportedAgentTypes } from './agent.js';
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
  /** Nobody wrote down how it runs: `run` is what its files suggest. */
  isGuessed?: true;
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
  const isGuessed = !recipe.run;
  if (!recipe.run) {
    const scripts = (pkg.scripts ?? {}) as Record<string, unknown>;
    const script = ['dev', 'start'].find((key) => typeof scripts[key] === 'string');
    recipe.run = {
      ...(compose ? { services: 'docker compose up' } : {}),
      ...(manager && script ? { app: `${manager.name} run ${script}` } : {}),
    };
  }
  return {
    ...(node ? { node } : {}),
    ...(manager ? { manager } : {}),
    compose,
    recipe,
    ...(isGuessed && { isGuessed }),
  };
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
/** `_` is in no name, so no two projects can have the same session. */
export const sessionId = (name: string, command: string): string => `${name}_${command}`;
/** A shell, or an agent. Not one of the project's commands, whatever those are called. */
export const terminalId = (name: string, what: string): string => sessionId(name, `_${what}`);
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

/** Prints each project file as `name<TAB>base64<TAB>.`, one a line. The dot
 *  is there because blanks at the end of the output are lost on the way. */
export function readFilesScript(name: string): string {
  const each = PROJECT_FILES.map((file) =>
    BY_PRESENCE.has(file)
      ? `[ ! -f ${file} ] || printf '%s\\t\\t.\\n' ${file}`
      : `[ ! -f ${file} ] || printf '%s\\t%s\\t.\\n' ${file} "$(base64 ${file} | tr -d '\\n')"`
  );
  return [
    `cd ${projectDir(name)} 2>/dev/null || { echo "There is no workspace called ${name} in this VM."; exit 1; }`,
    ...each,
  ].join('\n');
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
const tmuxSession = (name: string, command: string): string => `appliance-${sessionId(name, command)}`;

/** What `runScript` marks as the project's own, which `stop` ends. */
const MARK = '@appliance-project';

/** `ask <tmux arguments>`: prints nothing if there is no such session, and fails if tmux does not say. */
const ASK = [
  'ask() {',
  '  local said',
  `  if said=$(${TMUX} "$@" 2>&1); then printf '%s\\n' "$said"; return 0; fi`,
  '  case "$said" in *"can\'t find"* | *"no server running"* | *"error connecting"*"No such file"*) return 0 ;; esac',
  '  return 1',
  '}',
].join('\n');

/** What an earlier version started a shell and each agent with. `*` stands for the version of an agent. */
const OLD_TERMINALS = [
  `shell) case "$2" in *'}; exec bash\\ncode='*) return 0 ;; esac ;;`,
  ...supportedAgentTypes().map((type) => {
    const [before, after] = installCommandFor({ ...adapterForType(type)!.install, version: '*' }).split('*');
    return `${type}) case "$2" in *'}; (${before}'*'${after}) && env '*) return 0 ;; esac ;;`;
  }),
];

/**
 * `adopt <command>`, or `adopt <terminal> _`: gives a session that an earlier
 * version started its name of today. Its old name can also be that of another
 * project's command, such as `shop` + `api-web` and `shop-api` + `web`, or of a
 * shell. So what it was started with decides whose it is.
 *
 * $UNSEEN is set if that cannot be found out. $TWICE gets the old session if
 * there is one of today, too: someone used both versions in turn.
 */
const adopt = (name: string): string =>
  [
    ASK,
    `is_terminal() { case "$1" in\n${OLD_TERMINALS.join('\n')}\nesac; return 1; }`,
    'UNSEEN=; TWICE=',
    'adopt() {',
    `  local start today kind= old="appliance-${name}-$1" new="appliance-${name}_$2$1"`,
    `  start=$(ask list-panes -s -t "=$old" -F '#{pane_start_command}') || { UNSEEN=1; return 0; }`,
    `  case "$start" in *"cd ${projectDir(name)} && {"*) ;; *) return 0 ;; esac`,
    '  ! is_terminal "$1" "$start" || kind=_',
    '  [ "$kind" = "$2" ] || return 0',
    `  today=$(ask list-panes -s -t "=$new" -F '#{pane_pid}') || { UNSEEN=1; return 0; }`,
    '  [ -z "$today" ] || { TWICE="$TWICE $old"; return 0; }',
    `  ${TMUX} rename-session -t "=$old" "$new" || UNSEEN=1`,
    '}',
  ].join('\n');

/** Prints `session` and the one to attach to for `--session`, `unseen` if tmux does not say, or nothing. */
export const findScript = (name: string, what: string): string =>
  [
    adopt(name),
    `KEY=${shQuote(what)}`,
    'adopt "$KEY"; adopt "$KEY" _',
    `for one in "${name}_$KEY" "${name}__$KEY"; do`,
    `  its=$(ask list-panes -s -t "=appliance-$one" -F '#{pane_pid}') || UNSEEN=1`,
    '  [ -z "$its" ] || { echo "session $one"; exit 0; }',
    'done',
    '[ -z "$UNSEEN" ] || echo unseen',
  ].join('\n');

/**
 * `state <session> <command>`: `gone`, `running`, `unseen` if tmux does not
 * say, or `ended` and the exit code. Once a command has ended, its terminal
 * belongs to `bash -l`. Something that goes on in it, or was started there by
 * hand, runs, too.
 */
const STATE_OF = [
  'state() {',
  `  local pid; pid=$(ask list-panes -s -t "=$1" -F '#{pane_pid}') || { echo unseen; return; }`,
  '  pid=$(echo "$pid" | head -n 1); [ -n "$pid" ] || { echo gone; return; }',
  "  case \"$(tr '\\0' ' ' 2>/dev/null < /proc/$pid/cmdline)\" in 'bash -l ') ;; '') echo unseen; return ;; *) echo running; return ;; esac",
  '  [ -z "$(pgrep -s "$pid" | grep -vx "$pid")" ] || { echo running; return; }',
  `  echo ended $(${TMUX} capture-pane -p -J -S - -t "=$1:" | sed -n "s/^\\[$2 ended, exit \\([0-9]*\\)\\] *$/\\1/p" | tail -n 1)`,
  '}',
].join('\n');

/**
 * `processes`: `<pid>:<start>` of all that belongs to the terminals in $ROOTS,
 * which are written the same way, and of all in $KNOWN that still runs. The
 * start tells a process from a later one that got the same number.
 */
const PROCESSES = [
  "stats() { cat /proc/[0-9]*/stat 2>/dev/null | sed 's/^\\([0-9]*\\) (.*) /\\1 /'; }",
  'processes() {',
  '  stats | awk -v roots="$(echo $ROOTS)" -v known="$(echo $KNOWN)" \'',
  '    BEGIN {',
  '      n = split(known " " roots, list, /[ \\n]+/); for (i = 1; i <= n; i++) ours[list[i]] = 1',
  '      n = split(roots, list, /[ \\n]+/); for (i = 1; i <= n; i++) { split(list[i], one, ":"); root[one[1]] = list[i] }',
  '    }',
  '    $2 != "Z" { parent[$1] = $3; terminal[$1] = $5; id[$1] = $1 ":" $21 }',
  '    function isOurs(pid, its) {',
  '      if (id[pid] in ours) return 1',
  '      its = terminal[pid]',
  '      return its in root && (!(its in id) || id[its] == root[its])',
  '    }',
  '    END { for (pid in id) for (at = pid; at > 1 && at in id; at = parent[at]) if (isOurs(at)) { print id[pid]; break } }',
  "  '",
  '}',
  // Each of these numbers, with its start.
  'identify() { [ -z "$*" ] || stats | awk -v pids="$*" \'BEGIN { n = split(pids, list, /[ \\n]+/); for (i = 1; i <= n; i++) want[list[i]] = 1 } $1 in want { print $1 ":" $21 }\'; }',
  // Looked at right before, as a number can be another's by now.
  'signal() {',
  '  local one pid; for one in $KNOWN; do',
  '    pid=${one%%:*}',
  `    [ "$(sed 's/^\\([0-9]*\\) (.*) /\\1 /' /proc/$pid/stat 2>/dev/null | awk '{ print $1 ":" $21 }')" != "$one" ] || kill -$1 $pid 2>/dev/null`,
  '  done',
  '}',
].join('\n');

/** `containers <format>`: of the project's compose files, those that run. Fails if Docker does not say. */
const containers = (name: string): string =>
  [
    'containers() {',
    '  local all',
    `  all=$(docker ps --format "{{.Label \\"com.docker.compose.project.working_dir\\"}}|$1" 2>/dev/null) || return 1`,
    `  printf '%s\\n' "$all" | awk -F'|' -v dir=${projectDir(name)} '$1 == dir || index($1, dir "/") == 1 { print $2 }'`,
    '}',
  ].join('\n');

/** Start each command in its own terminal, leaving running ones alone.
 *  The terminal stays after a command ends, so what it said can be read.
 *  `isProject`: they are the project's own, and not a shell or an agent.
 *  `on`: the flag that names the VM, for a next step. */
export function runScript(name: string, run: Record<string, string>, isProject = false, on = ''): string {
  const mark = isProject ? ` \\; set-option ${MARK} ${name}` : '';
  const sessionOf = (key: string) => `appliance-${isProject ? sessionId(name, key) : terminalId(name, key)}`;
  const starts = Object.entries(run).map(([key, command]) => {
    const session = sessionOf(key);
    // An `exit` or `exec` of the project's own must not take the terminal along.
    const inside = `${enter(name)}; ${isProject ? `( ${command}\n)` : command}\ncode=$?; echo; echo "[${key} ended, exit $code]"; exec bash -l`;
    // An open shell looks as if it had ended without a code.
    const ended = isProject ? 'ended*' : "'ended '[0-9]*";
    return [
      `case "$(state ${session} ${key})" in ${ended}) echo "${key}: had ended, so it is started again"; ${TMUX} kill-session -t =${session} ;; esac`,
      `if ${TMUX} has-session -t =${session} 2>/dev/null; then echo "${key}: already running"; else ` +
        `${TMUX} new-session -d -s ${session} ${shQuote(`bash -lc ${shQuote(inside)}`)}${mark} || exit 1; fi`,
    ].join('\n');
  });
  const names = Object.keys(run).map((key) => (isProject ? key : `${key} _`));
  return [
    adopt(name),
    STATE_OF,
    ...names.map((args) => `adopt ${args}`),
    ...Object.keys(run).map((key) => `[ "$(state ${sessionOf(key)} ${key})" != unseen ] || UNSEEN=1`),
    // It may run already, and must not run twice.
    'if [ -n "$UNSEEN" ]; then echo "Its terminals in the VM could not be looked at, so nothing was started. Try again in a moment."; exit 1; fi',
    ...(isProject
      ? [
          `if [ -n "$TWICE" ]; then echo "Two versions of Appliance started it. Stop both first:  appliance workspace stop ${name}${on}"; exit 1; fi`,
        ]
      : []),
    ...starts,
  ].join('\n');
}

/** What can be seen of a project's commands from inside the VM. */
export interface Seen {
  /** Each command: whether it runs, or the code it ended with, if that is known. */
  commands: Record<string, 'running' | 'gone' | 'unseen' | 'ended' | number>;
  /** Open ports, and the HTTP status that each answers with, or 0. */
  ports: { port: number; status: number; isContainer: boolean }[];
  /** Containers that run, or null if Docker did not say. */
  containers: string[] | null;
  /** The HTTP status that the address answers with, or 0. */
  status: number;
}

/** Look once. Without an `address`, every port that the project opened is asked. */
export function lookScript(name: string, commands: string[], address?: string): string {
  const ports = [
    'KNOWN=; ROOTS=$(identify $PANES)',
    `OPEN=$(netstat -ltnp 2>/dev/null | awk -v pids="$(echo $(processes))" '`,
    '  BEGIN { n = split(pids, list, /[ \\n]+/); for (i = 1; i <= n; i++) { split(list[i], one, ":"); ours[one[1]] = 1 } }',
    `  { split($7, by, "/"); if (by[1] in ours) { sub(/.*:/, "", $4); print $4 } }' | sort -un)`,
    "PUBLISHED=$(containers '{{.Ports}}' | grep -oE ':[0-9]+->' | tr -dc '0-9\\n' | sort -un)",
    'for port in $OPEN; do echo "port $port $(status "http://localhost:$port/") command" & done',
    'for port in $PUBLISHED; do echo "port $port $(status "http://localhost:$port/") container" & done',
    'wait',
  ];
  return [
    adopt(name),
    STATE_OF,
    PROCESSES,
    containers(name),
    "status() { curl -sL --noproxy '*' -m 3 -o /dev/null -w '%{http_code}' \"$1\"; }",
    'PANES=',
    ...commands.flatMap((key) => {
      const session = tmuxSession(name, key);
      return [
        `adopt ${key}; echo "command ${key} $(state ${session} ${key})"`,
        `PANES="$PANES $(${TMUX} list-panes -s -t =${session} -F '#{pane_pid}' 2>/dev/null)"`,
      ];
    }),
    'if NAMES=$(containers \'{{.Names}}\'); then for one in $NAMES; do echo "container $one"; done; else echo unsure; fi',
    ...(address ? [`echo "status $(status ${shQuote(address)})"`] : ports),
    'true',
  ].join('\n');
}

export function parseSeen(stdout: string): Seen {
  const seen: Seen = { commands: {}, ports: [], containers: [], status: 0 };
  for (const line of stdout.split(/\r?\n/)) {
    const [what, name, value, by] = line.trim().split(' ');
    if (what === 'command' && (value === 'running' || value === 'gone' || value === 'unseen'))
      seen.commands[name] = value;
    if (what === 'command' && value === 'ended') seen.commands[name] = by ? Number(by) : 'ended';
    if (what === 'port')
      seen.ports.push({ port: Number(name), status: Number(value), isContainer: by === 'container' });
    if (what === 'container') seen.containers?.push(name);
    if (what === 'unsure') seen.containers = null;
    if (what === 'status') seen.status = Number(name);
  }
  return seen;
}

/** A server error is not an answer yet. */
export const isAnswer = (status: number): boolean => status >= 100 && status < 500;

/** What a command said last, each line after a `|`, without what its terminal shows after it ended. */
export const lastWordsScript = (name: string, command: string): string =>
  `${TMUX} capture-pane -p -J -S -200 -t "=${tmuxSession(name, command)}:" | sed '/^\\[${command} ended, exit [0-9]*\\] *$/,$d' | ` +
  "grep -v '^[[:space:]]*$' | tail -n 30 | sed 's/^/|/'";

/** Printed once all was looked at. Without it, nothing is known. */
export const CHECKED = 'checked';

/** Stops the commands and their containers, and prints what still runs after that. */
export const stopScript = (name: string, commands: string[], compose: boolean): string =>
  [
    adopt(name),
    PROCESSES,
    containers(name),
    ...commands.map((key) => `adopt ${key}`),
    // Also a command that the recipe no longer has.
    `ALL=$(ask list-sessions -F '#{session_name} #{${MARK}}') || UNSEEN=1`,
    'SESSIONS=; PANES=',
    `for one in $({ ${commands.map((key) => `echo ${tmuxSession(name, key)}; `).join('')}echo "$ALL" | awk '$2 == "${name}" { print $1 }'; for one in $TWICE; do echo $one; done; } | sort -u); do`,
    `  if its=$(ask list-panes -s -t "=$one" -F '#{pane_pid}'); then`,
    '    [ -z "$its" ] || { SESSIONS="$SESSIONS $one"; PANES="$PANES $its"; }',
    '  else UNSEEN=1; fi',
    'done',
    'ROOTS=$(identify $PANES)',
    // What an earlier stop could not end has no terminal any more. A start is
    // counted from the last boot.
    // In memory, so that a full disk is no obstacle.
    `LEFT=/tmp/appliance-${name}_left; BOOT=$(cat /proc/sys/kernel/random/boot_id 2>/dev/null); KNOWN=; was=`,
    '[ ! -e $LEFT ] || read -r was KNOWN 2>/dev/null < $LEFT || UNSEEN=1; [ "$was" = "$BOOT" ] || KNOWN=',
    // Each look adds what was started since, and leaves out what has ended.
    'look() { KNOWN=$(processes); if [ -n "$KNOWN" ]; then echo $BOOT $KNOWN 2>/dev/null > $LEFT; else rm -f $LEFT 2>/dev/null || true; fi; }',
    `look || { echo unsaved; echo ${CHECKED}; exit 0; }`,
    `for one in $SESSIONS; do ${TMUX} kill-session -t "=$one" 2>/dev/null; done`,
    'for signal in TERM KILL NONE; do',
    '  for _ in 1 2 3 4 5 6 7 8 9 10; do look; [ -n "$KNOWN" ] || break 2; sleep 0.5; done',
    '  [ $signal = NONE ] || { look; signal $signal; }',
    'done',
    'if docker info >/dev/null 2>&1; then',
    ...(compose ? [`  (${enter(name)} && docker compose stop) >/dev/null 2>&1`] : []),
    // Whichever compose file they are from.
    '  if IDS=$(containers \'{{.ID}}\'); then [ -z "$IDS" ] || docker stop $IDS >/dev/null 2>&1; fi',
    '  if NAMES=$(containers \'{{.Names}}\'); then for one in $NAMES; do echo "container $one"; done; else echo unsure; fi',
    'elif pgrep -x dockerd >/dev/null; then echo unsure; fi',
    'look; for one in $KNOWN; do echo "process ${one%%:*}"; done',
    `for one in $SESSIONS; do its=$(ask list-panes -s -t "=$one" -F '#{pane_pid}') && [ -z "$its" ] || UNSEEN=1; done`,
    '[ -z "$UNSEEN" ] || echo unseen',
    `echo ${CHECKED}`,
  ].join('\n');
