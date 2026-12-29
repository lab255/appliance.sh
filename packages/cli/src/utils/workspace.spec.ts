import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { adapterForType, installCommandFor } from './agent.js';
import {
  CHECKED,
  findScript,
  lastWordsScript,
  lookScript,
  needsDocker,
  openPort,
  parseFiles,
  parseRecipe,
  parseSeen,
  cloneScript,
  parseSource,
  readFilesScript,
  readProject,
  runScript,
  setupScript,
  stopScript,
  toolsScript,
} from './workspace.js';

describe('cloneScript with a branch', () => {
  const source = { name: 'formsg', url: 'https://github.com/opengovsg/FormSG.git' };

  it('clones that branch, and never switches a copy that is already there', () => {
    const script = cloneScript({ ...source, branch: 'feat/dash-v4' });
    expect(script).toContain("--branch 'feat/dash-v4'");
    expect(script).toContain('branch --show-current');
    expect(script).not.toMatch(/checkout|switch /);
    expect(cloneScript(source)).not.toContain('--branch');
  });

  it('refuses what git would read as an option', () => {
    for (const branch of ['--upload-pack=x', '', "a'b", 'a b']) {
      expect(() => cloneScript({ ...source, branch }), branch).toThrow(/not a branch name/);
    }
  });
});

describe('parseSource', () => {
  it('takes an address, a GitHub short name, or the name of a workspace', () => {
    expect(parseSource('https://github.com/opengovsg/FormSG')).toEqual({
      name: 'formsg',
      url: 'https://github.com/opengovsg/FormSG',
    });
    expect(parseSource('opengovsg/FormSG')).toEqual({ name: 'formsg', url: 'https://github.com/opengovsg/FormSG.git' });
    expect(parseSource('formsg')).toEqual({ name: 'formsg' });
  });

  it('refuses anything that could save a secret or run something else', () => {
    expect(() => parseSource('https://me:token@github.com/a/b')).toThrow(/saved inside the VM/);
    for (const bad of ['git@github.com:a/b.git', 'file:///etc', 'ext::sh -c id', '--upload-pack=x', '../up', 'a b']) {
      expect(() => parseSource(bad), bad).toThrow();
    }
  });
});

describe('parseRecipe', () => {
  it('accepts the FormSG example', () => {
    const file = path.resolve(__dirname, '../../../../docs/examples/formsg.workspace.json');
    const recipe = parseRecipe(fs.readFileSync(file, 'utf8'));
    expect(recipe.open).toBe('http://localhost:5173');
    expect(Object.keys(recipe.run!)).toEqual(['services', 'app']);
  });

  it('says what is wrong', () => {
    expect(() => parseRecipe('{')).toThrow(/not valid JSON/);
    expect(() => parseRecipe('{"runs":{}}')).toThrow(/does not know: runs/);
    expect(() => parseRecipe('{"packages":["cmake; rm -rf /"]}')).toThrow(/not a package name/);
    expect(() => parseRecipe('{"run":{"My App":"x"}}')).toThrow(/cannot name a command/);
    expect(() => parseRecipe('{"open":"https://example.com:80"}')).toThrow(/localhost/);
  });
});

it('openPort reads only localhost addresses that name a port', () => {
  expect(openPort('http://localhost:5173/admin')).toBe(5173);
  for (const bad of ['http://localhost', 'http://evil.test:1', 'javascript:1', 'x']) expect(openPort(bad)).toBeNull();
});

describe('readProject', () => {
  it('works FormSG out from its own files', () => {
    const project = readProject({
      'package.json': JSON.stringify({
        packageManager: 'pnpm@10.30.3',
        engines: { node: '>=26.15.1' },
        scripts: { dev: 'x' },
      }),
      '.npmrc': 'use-node-version=26.15.1\n',
      'pnpm-lock.yaml': '',
      'docker-compose.yml': '',
    });
    expect(project).toEqual({
      node: '26.15.1',
      manager: { name: 'pnpm', version: '10.30.3' },
      compose: true,
      recipe: { setup: ['pnpm install'], run: { services: 'docker compose up', app: 'pnpm run dev' } },
      isGuessed: true,
    });
    expect(needsDocker(project)).toBe(true);
  });

  it('uses the lockfile when the project does not name its package manager', () => {
    expect(readProject({ 'package.json': '{}', 'yarn.lock': '' }).manager).toEqual({ name: 'yarn' });
    expect(readProject({ 'package.json': '{}' }).manager).toEqual({ name: 'npm' });
    expect(readProject({ '.appliance/workspace.json': '{"run":{"web":"x"}}' }).isGuessed).toBeUndefined();
    expect(readProject({}).recipe).toEqual({ run: {} });
  });

  it("prefers a recipe given by hand to the project's own, and either to guessing", () => {
    const own = { 'package.json': '{}', '.appliance/workspace.json': '{"setup":["make"],"run":{"web":"./go"}}' };
    expect(readProject(own).recipe).toEqual({ setup: ['make'], run: { web: './go' } });
    expect(readProject(own, { setup: ['true'], run: {} }).recipe).toEqual({ setup: ['true'], run: {} });
  });
});

it('parseFiles ignores anything it did not ask for', () => {
  const line = (name: string, text: string) => `${name}\t${Buffer.from(text).toString('base64')}`;
  expect(parseFiles(['noise', line('.nvmrc', '22\n'), line('/etc/passwd', 'x'), 'yarn.lock\t'].join('\r\n'))).toEqual({
    '.nvmrc': '22\n',
    'yarn.lock': '',
  });
});

it.skipIf(process.platform === 'win32')(
  'reads which files a project has, also with the blanks at the end cut off',
  () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'workspace-'));
    fs.mkdirSync(path.join(home, 'demo'));
    fs.writeFileSync(path.join(home, 'demo/.nvmrc'), '22\n');
    for (const file of ['bun.lock', 'compose.yml']) fs.writeFileSync(path.join(home, 'demo', file), 'x');
    const script = readFilesScript('demo').replaceAll('/persist/workspace', home);
    // As `runVmCapture` gives it.
    const said = execFileSync('bash', [], {
      input: `base64() { command base64 < "$1"; }\n${script}`,
      encoding: 'utf8',
    }).trim();
    expect(parseFiles(said)).toEqual({ '.nvmrc': '22\n', 'bun.lock': '', 'compose.yml': '' });
    fs.rmSync(home, { recursive: true });
  }
);

it('parseSeen reads what was seen, and nothing else', () => {
  const said =
    'noise\r\ncommand app running\r\ncommand jobs ended 7\r\ncommand web gone\r\nport 80 404 container\r\nport 5 000 command\r\ncontainer a-1\r\nstatus 503';
  expect(parseSeen(said)).toEqual({
    commands: { app: 'running', jobs: 7, web: 'gone' },
    ports: [
      { port: 80, status: 404, isContainer: true },
      { port: 5, status: 0, isContainer: false },
    ],
    containers: ['a-1'],
    status: 503,
  });
  expect(parseSeen('command app ended\ncommand web ended 2\nunsure')).toMatchObject({
    commands: { app: 'ended', web: 2 },
    containers: null,
  });
});

describe('guest scripts', () => {
  const project = {
    node: "26'; id; '",
    manager: { name: 'pnpm' as const, version: '10.30.3' },
    compose: true,
    recipe: {},
  };

  it('are valid shell, whatever the project wrote', () => {
    const scripts = [
      toolsScript('formsg', project),
      setupScript('formsg', ["echo 'it'\"'\"'s' # note", 'cd x && make'], false),
      runScript('formsg', { app: "FOO='a b' pnpm dev" }),
      runScript('formsg', { app: "FOO='a b' pnpm dev" }, true),
      lookScript('formsg', ['app', 'services'], "http://localhost:1/'; id; '"),
      lookScript('formsg', ['app']),
      stopScript('formsg', ['app'], true),
      stopScript('formsg', [], false),
      lastWordsScript('formsg', 'app'),
    ];
    for (const script of scripts) execFileSync('bash', ['-n'], { input: script });
  });

  // The script runs in the Linux guest; a Windows path cannot stand in for one.
  it.skipIf(process.platform === 'win32')(
    'setup stops at the first failure, says which, and is not repeated once done',
    () => {
      const home = fs.mkdtempSync(path.join(os.tmpdir(), 'workspace-'));
      fs.mkdirSync(path.join(home, 'demo'));
      fs.mkdirSync(path.join(home, '.appliance/workspaces'), { recursive: true });
      const run = (setup: string[], force = false) => {
        const script = setupScript('demo', setup, force).replaceAll('/persist/workspace', home);
        try {
          const sum = `sha256sum() { shasum -a 256; }\n`;
          return { code: 0, out: execFileSync('bash', [], { input: sum + script, encoding: 'utf8' }) };
        } catch (error) {
          const { status, stdout } = error as { status: number; stdout: string };
          return { code: status, out: stdout };
        }
      };
      const failed = run(['echo one', 'exit 3', 'echo never']);
      expect(failed.code).toBe(1);
      expect(failed.out).toContain('This step failed (exit 3): exit 3');
      expect(failed.out.split('\n')).not.toContain('never');

      expect(run(['echo one >> log']).code).toBe(0);
      expect(run(['echo one >> log']).out).toContain('Already set up');
      run(['echo one >> log'], true);
      fs.writeFileSync(path.join(home, 'demo/yarn.lock'), 'changed');
      run(['echo one >> log']);
      expect(fs.readFileSync(path.join(home, 'demo/log'), 'utf8')).toBe('one\none\none\n');
      fs.rmSync(home, { recursive: true });
    }
  );
});

// The scripts themselves, with files in place of tmux, Docker and /proc.
describe.skipIf(process.platform === 'win32')('what the scripts do in the VM', () => {
  let home: string;
  const at = (...parts: string[]) => path.join(home, ...parts);
  const write = (file: string, text: string) => {
    fs.mkdirSync(path.dirname(at(file)), { recursive: true });
    fs.writeFileSync(at(file), text);
  };
  /** A process. `session`: the number of the terminal's first one. */
  const proc = (pid: number, { parent = 1, session = pid, start = pid, state = 'S', line = 'node server.js' } = {}) => {
    const rest = `${state} ${parent} ${session} ${session} 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 ${start} 0`;
    write(`proc/${pid}/stat`, `${pid} (a (b) c) ${rest}\n`);
    write(`proc/${pid}/cmdline`, `${line} `.replaceAll(' ', '\0'));
  };
  /** A terminal whose first process is `pid`, for a command in the folder of `project`. */
  const terminal = (
    session: string,
    project: string,
    pid: number,
    { mark = '', line = 'bash -lc cd', text = '', command = 'serve' } = {}
  ) => {
    proc(pid, { line });
    write(`tmux/${session}/pid`, `${pid}\n`);
    write(
      `tmux/${session}/cmd`,
      `"bash -lc 'cd /persist/workspace/${project} && { [ ! -f x ] || . x; }; ${command}\\ncode=$?'"\n`
    );
    write(`tmux/${session}/mark`, `${mark}\n`);
    write(`tmux/${session}/text`, text);
  };
  const container = (id: string, folder: string, more = '') =>
    fs.appendFileSync(at('containers'), `/persist/workspace/${folder}|${id}|${more}\n`);
  /** More that happens when a session is ended. */
  const onKill = (session: string, script: string) => write(`tmux/${session}/onkill`, script);

  const STAND_INS = `
    cd "$HOME"
    tmux() {
      shift 4; local sub=$1 to= last= line= format=; shift
      while [ $# -gt 0 ]; do case $1 in -t|-s|-S) [ $sub = list-panes ] && [ $1 = -s ] || { [ $1 = -S ] || to=\${2#=}; shift; } ;; -F) format=$2; shift ;; *) last=$1; [ "\${1#bash -lc}" = "$1" ] || line=$1 ;; esac; shift; done
      to=\${to%:}
      case $sub in
        list-sessions) for one in tmux/*/; do one=$(basename $one); echo "$one $(cat tmux/$one/mark)"; done; return ;;
        new-session) mkdir -p tmux/$to; echo "$line" > started; echo "new $to" >> log; return ;;
      esac
      [ ! -f tmux/$to/silent ] || [ $sub != list-panes ] || { echo 'lost server' >&2; return 1; }
      [ -d "tmux/$to" ] || { echo "can't find session: $to" >&2; return 1; }
      case $sub in
        list-panes) case $format in *pid*) cat tmux/$to/pid ;; *) cat tmux/$to/cmd ;; esac ;;
        rename-session) mv tmux/$to tmux/$last ;;
        capture-pane) cat tmux/$to/text ;;
        kill-session)
          echo "end $to" >> log
          if [ -f tmux/$to/onkill ]; then . tmux/$to/onkill; else rm -rf proc/$(cat tmux/$to/pid); fi
          rm -rf tmux/$to ;;
      esac
    }
    kill() { echo "kill $1 $2" >> log; [ ! -f onsignal ] || . ./onsignal; [ -f proc/$2/stuck ] || { [ $1 = -TERM ] && [ -f proc/$2/stubborn ]; } || rm -rf proc/$2; }
    pgrep() {
      if [ $1 = -x ]; then [ -f dockerd ]; return; fi
      cat proc/*/stat | sed 's/(.*) //' | awk -v of=$2 '$5 == of { print $1 }'
    }
    sleep() { echo >> sleeps; [ ! -f tick ] || . ./tick; }
    docker() {
      case $1 in
        info) [ ! -f docker-down ] ;;
        ps) [ ! -f ps-fails ] || return 1
          case $3 in *ID*|*Names*) cut -d'|' -f1,2 containers ;; *) cut -d'|' -f1,3 containers ;; esac 2>/dev/null; return 0 ;;
        stop) shift; for one in "$@"; do echo "docker stop $one" >> log; [ -f stuck ] || { grep -v "|$one|" containers > c; mv c containers; }; done ;;
        compose) echo "compose stop in $(basename "$PWD")" >> "$HOME/log" ;;
      esac
    }
    netstat() { cat ports; }
    curl() { while [ $# -gt 1 ]; do shift; done; case $1 in *:3000/|*:8025/) printf 200 ;; *) printf 000 ;; esac; }
  `;
  const run = (script: string) => {
    const own = script
      .replaceAll('/proc/', 'proc/')
      .replaceAll('/persist/workspace/.appliance/workspaces', `${home}/state`)
      .replaceAll('/tmp/appliance-', `${home}/state/`);
    const out = execFileSync('bash', [], {
      input: STAND_INS + own,
      encoding: 'utf8',
      env: { ...process.env, HOME: home },
    });
    return out.trim().split('\n').filter(Boolean);
  };
  const log = () => (fs.existsSync(at('log')) ? fs.readFileSync(at('log'), 'utf8').trim().split('\n') : []);

  beforeEach(() => {
    home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'workspace-')));
    for (const folder of ['proc', 'tmux', 'state']) fs.mkdirSync(at(folder));
    for (const file of ['containers', 'ports']) write(file, '');
    proc(1, { line: 'init' });
  });
  afterEach(() => fs.rmSync(home, { recursive: true, force: true }));

  it("never ends another project's command, whose name used to be the same", () => {
    // From an earlier version: shop-api + web, or shop + api-web.
    terminal('appliance-shop-api-web', 'shop-api', 20);
    proc(21, { parent: 20, session: 20 });
    expect(run(stopScript('shop', ['api-web'], false))).toEqual([CHECKED]);
    expect(run(lookScript('shop', ['api-web'], 'http://localhost:3000/'))).toContain('command api-web gone');
    expect(log()).toEqual([]);
    expect(run(lookScript('shop-api', ['web'], 'http://localhost:3000/'))).toContain('command web running');
    expect(run(stopScript('shop-api', ['web'], false))).toEqual([CHECKED]);
    expect(log()).toEqual(['end appliance-shop-api_web', 'kill -TERM 21']);
  });

  it('ends what belongs to the commands, and nothing else', () => {
    terminal('appliance-shop_app', 'shop', 20, { mark: 'shop' });
    terminal('appliance-shop_old', 'shop', 30, { mark: 'shop' });
    terminal('appliance-shop_shell', 'shop', 40);
    terminal('appliance-shop-api_app', 'shop-api', 50, { mark: 'shop-api' });
    proc(21, { parent: 20, session: 20 });
    // In a session of its own, but started by the command.
    proc(22, { parent: 21, session: 22 });
    proc(23, { parent: 1, session: 20, state: 'Z' });
    write('proc/22/stubborn', '');
    expect(run(stopScript('shop', ['app'], false))).toEqual([CHECKED]);
    const ended = log();
    expect(ended.filter((line) => line.startsWith('end')).sort()).toEqual([
      'end appliance-shop_app',
      'end appliance-shop_old',
    ]);
    expect(ended.filter((line) => line.startsWith('kill')).sort()).toEqual([
      'kill -KILL 22',
      'kill -TERM 21',
      'kill -TERM 22',
    ]);
    expect(fs.readdirSync(at('proc')).sort()).toEqual(['1', '23', '40', '50']);
  });

  it('also ends what is started while it stops', () => {
    terminal('appliance-shop_app', 'shop', 20);
    const late = '60 (late) S 1 20 20 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 99 0';
    onKill('appliance-shop_app', `rm -rf proc/20; mkdir proc/60; echo "${late}" > proc/60/stat`);
    expect(run(stopScript('shop', ['app'], false))).toEqual([CHECKED]);
    expect(log()).toContain('kill -TERM 60');
  });

  it('also ends what is started while it waits for the last time', () => {
    terminal('appliance-shop_app', 'shop', 20);
    proc(21, { parent: 20, session: 20 });
    write('proc/21/stubborn', '');
    const late = 'mkdir -p proc/60; echo "60 (late) S 21 60 60 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 99 0" > proc/60/stat';
    write('tick', `[ $(wc -l < sleeps) -ne 20 ] || { ${late}; }`);
    expect(run(stopScript('shop', ['app'], false))).toEqual([CHECKED]);
    expect(log()).toContain('kill -KILL 60');
  });

  it('leaves a later process alone that got the number of one that ended', () => {
    terminal('appliance-shop_app', 'shop', 20);
    proc(21, { parent: 20, session: 20 });
    const other = (pid: number) =>
      `echo "${pid} (other) S 1 ${pid} ${pid} 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 777 0" > proc/${pid}/stat`;
    onKill('appliance-shop_app', [20, 21].map(other).join('; '));
    expect(run(stopScript('shop', ['app'], false))).toEqual([CHECKED]);
    expect(log()).toEqual(['end appliance-shop_app']);
  });

  const later = (pid: number) =>
    `mkdir -p proc/${pid}; echo "${pid} (other) S 1 ${pid} ${pid} 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 777 0" > proc/${pid}/stat`;

  it('asks who has a number right before each signal', () => {
    terminal('appliance-shop_app', 'shop', 20);
    proc(21, { parent: 20, session: 20 });
    proc(22, { parent: 20, session: 20 });
    // Before the signal, after the last wait.
    write('tick', `[ $(wc -l < sleeps) -lt 10 ] || { ${later(21)}; ${later(22)}; }`);
    expect(run(stopScript('shop', ['app'], false))).toEqual([CHECKED]);
    expect(log()).toEqual(['end appliance-shop_app']);
    // Between two signals.
    fs.rmSync(at('tick'));
    fs.rmSync(at('log'));
    terminal('appliance-shop_app', 'shop', 20);
    proc(21, { parent: 20, session: 20 });
    proc(22, { parent: 20, session: 20 });
    write(
      'onsignal',
      `rm onsignal; for p in 21 22; do [ $p = $2 ] || other=$p; done; ${later(9).replaceAll('9', '$other')}`
    );
    expect(run(stopScript('shop', ['app'], false))).toEqual([CHECKED]);
    expect(log().filter((line) => line.startsWith('kill'))).toHaveLength(1);
  });

  it('still knows at the next stop what did not end at this one', () => {
    write('proc/sys/kernel/random/boot_id', 'first\n');
    terminal('appliance-shop_app', 'shop', 20);
    proc(21, { parent: 20, session: 20 });
    write('proc/21/stuck', '');
    // It cannot be written down, so the terminal stays.
    fs.mkdirSync(at('state/shop_left'));
    expect(run(stopScript('shop', ['app'], false))).toEqual(['unsaved', CHECKED]);
    expect(log()).toEqual([]);
    fs.rmdirSync(at('state/shop_left'));
    for (let i = 0; i < 2; i++) expect(run(stopScript('shop', ['app'], false))).toEqual(['process 21', CHECKED]);
    // Nor read.
    fs.renameSync(at('state/shop_left'), at('kept'));
    fs.mkdirSync(at('state/shop_left'));
    expect(run(stopScript('shop', ['app'], false))).toEqual(['unseen', CHECKED]);
    fs.rmdirSync(at('state/shop_left'));
    fs.renameSync(at('kept'), at('state/shop_left'));
    // Of another project, or from before a start of the VM.
    expect(run(stopScript('shop-api', ['app'], false))).toEqual([CHECKED]);
    write('proc/sys/kernel/random/boot_id', 'second\n');
    expect(run(stopScript('shop', ['app'], false))).toEqual([CHECKED]);
    write('proc/sys/kernel/random/boot_id', 'first\n');
    expect(run(stopScript('shop', ['app'], false))).toEqual([CHECKED]);
  });

  it('leaves a terminal alone that it cannot look into, and says so', () => {
    terminal('appliance-shop_app', 'shop', 20, { mark: 'shop' });
    write('tmux/appliance-shop_app/silent', '');
    expect(run(stopScript('shop', ['app'], false))).toEqual(['unseen', CHECKED]);
    expect(log()).toEqual([]);
    expect(run(lookScript('shop', ['app'], 'x'))).toContain('command app unseen');
  });

  it('starts nothing that may run already', () => {
    terminal('appliance-shop-dev', 'shop', 20);
    write('tmux/appliance-shop-dev/silent', '');
    const start = () =>
      run(`(${runScript('shop', { dev: 'serve', more: 'x' }, true, ' --vm two')}\n); echo "exit $?"`).join('\n');
    expect(start()).toMatch(/could not be looked at, so nothing was started.*\nexit 1$/);
    expect(run(findScript('shop', 'dev'))).toEqual(['unseen']);
    expect(run(stopScript('shop', ['dev'], false))).toEqual(['unseen', CHECKED]);
    expect(log()).toEqual([]);
    fs.rmSync(at('tmux/appliance-shop-dev/silent'));
    // Its process cannot be read.
    fs.rmSync(at('proc/20/cmdline'));
    expect(run(lookScript('shop', ['dev'], 'x'))).toContain('command dev unseen');
    expect(start()).toMatch(/nothing was started/);
    // Both versions were used in turn.
    fs.renameSync(at('tmux/appliance-shop_dev'), at('tmux/appliance-shop-dev'));
    proc(20);
    terminal('appliance-shop_dev', 'shop', 30, { mark: 'shop' });
    expect(start()).toMatch(/Two versions of Appliance started it.* workspace stop shop --vm two\nexit 1$/);
    expect(run(stopScript('shop', ['dev'], false))).toEqual([CHECKED]);
    expect(log()).toEqual(['end appliance-shop-dev', 'end appliance-shop_dev']);
  });

  it("never takes someone's shell or agent for a command of the same name", () => {
    const { install } = adapterForType('codex')!;
    const old = {
      shell: 'exec bash',
      codex: `(${installCommandFor({ ...install, version: '0.1' })}) && env A=b codex`,
    };
    const names = Object.keys(old);
    terminal('appliance-shop__shell', 'shop', 20, { line: 'bash' });
    expect(run(stopScript('shop', names, false))).toEqual([CHECKED]);
    expect(run(runScript('shop', { shell: 'serve' }, true))).toEqual([]);
    expect(log()).toEqual(['new appliance-shop_shell']);
    // From an earlier version, which gave them the same name.
    const at40 = Object.entries(old).map(([name, command], i) => {
      terminal(`appliance-shop-api-${name}`, 'shop-api', 40 + i, { line: 'bash', command });
      return `appliance-shop-api-${name}`;
    });
    expect(run(stopScript('shop-api', names, false))).toEqual([CHECKED]);
    expect(run(findScript('shop-api', 'codex'))).toEqual(['session shop-api__codex']);
    expect(fs.existsSync(at('tmux', at40[0]!))).toBe(true);
    expect(run(runScript('shop-api', { shell: 'exec bash' }))).toEqual(['shell: already running']);
    // And commands that have this name, or look alike.
    terminal('appliance-old-shell', 'old', 60);
    expect(run(findScript('old', 'shell'))).toEqual(['session old_shell']);
    expect(run(findScript('old', 'app'))).toEqual([]);
    const command = '(command -v pnpm || npm install -g pnpm) && env pnpm dev';
    terminal('appliance-old-dev', 'old', 70, { command });
    expect(run(runScript('old', { dev: command }, true))).toEqual(['dev: already running']);
    expect(run(stopScript('old', ['dev'], false))).toEqual([CHECKED]);
    expect(log()).toContain('end appliance-old_dev');
  });

  it('names what does not end', () => {
    terminal('appliance-shop_app', 'shop', 20);
    onKill('appliance-shop_app', 'true');
    write('proc/20/stuck', '');
    expect(run(stopScript('shop', ['app'], false))).toEqual(['process 20', CHECKED]);
  });

  it('stops the containers of all its compose files, and says which go on', () => {
    container('db', 'shop');
    container('mail', 'shop/infra');
    container('other', 'shop-api');
    fs.mkdirSync(at('shop'));
    expect(run(stopScript('shop', [], false))).toEqual([CHECKED]);
    expect(log()).toEqual(['docker stop db', 'docker stop mail']);
    container('db', 'shop');
    write('stuck', '');
    expect(run(stopScript('shop', [], false))).toEqual(['container db', CHECKED]);
  });

  it('does not take silence of Docker for an answer', () => {
    write('ps-fails', '');
    expect(run(stopScript('shop', [], true))).toEqual(['unsure', CHECKED]);
    expect(run(lookScript('shop', [], 'http://localhost:3000/'))).toContain('unsure');
    write('docker-down', '');
    // Without its daemon, no container runs.
    expect(run(stopScript('shop', [], true))).toEqual([CHECKED]);
    write('dockerd', '');
    expect(run(stopScript('shop', [], true))).toEqual(['unsure', CHECKED]);
  });

  it('sees whether a command runs, also in a narrow terminal', () => {
    const line = 'bash -l';
    terminal('appliance-shop_app', 'shop', 20, { text: 'as [app ended, exit 1] says' });
    terminal('appliance-shop_api-web', 'shop', 30, { line, text: 'x\n[api-web ended, exit 2]\nvm:~$\n' });
    terminal('appliance-shop_cleared', 'shop', 40, { line, text: 'vm:~$' });
    // `exec`, in a terminal from an earlier version.
    terminal('appliance-shop_exec', 'shop', 60, { line: 'sleep 3600' });
    terminal('appliance-shop_byhand', 'shop', 50, { line, text: '[byhand ended, exit 1]' });
    proc(51, { parent: 50, session: 50 });
    const seen = parseSeen(
      run(lookScript('shop', ['app', 'api-web', 'cleared', 'byhand', 'exec', 'no'], 'x')).join('\n')
    );
    expect(seen.commands).toEqual({
      app: 'running',
      'api-web': 2,
      cleared: 'ended',
      byhand: 'running',
      exec: 'running',
      no: 'gone',
    });
    // tmux joins the lines that a narrow terminal has broken.
    expect(lookScript('shop', ['app'])).toMatch(/capture-pane -p -J -S - /);
  });

  it('starts a command again that ended, and only that', () => {
    const line = 'bash -l';
    terminal('appliance-shop_app', 'shop', 20, { line, text: '[app ended, exit 1]' });
    terminal('appliance-shop_job', 'shop', 30);
    terminal('appliance-shop__shell', 'shop', 40, { line: 'bash' });
    const said = run(runScript('shop', { app: 'serve', job: 'work' }, true));
    expect(said).toEqual(['app: had ended, so it is started again', 'job: already running']);
    expect(run(runScript('shop', { shell: 'exec bash' }))).toEqual(['shell: already running']);
    expect(log()).toEqual(['end appliance-shop_app', 'new appliance-shop_app']);
  });

  it('keeps the terminal of a command that exits or replaces its shell', () => {
    for (const [command, code] of [
      ['exit 3', 3],
      ['exec true', 0],
      ['false # x', 1],
      ['(exit 4)', 4],
    ] as const) {
      run(runScript('shop', { app: command }, true));
      fs.rmSync(at('tmux', 'appliance-shop_app'), { recursive: true });
      const inside = execFileSync('bash', [at('started')], { encoding: 'utf8', input: '', stdio: 'pipe' });
      expect(inside).toContain(`[app ended, exit ${code}]`);
    }
  });

  it('finds the ports of its commands and its containers', () => {
    terminal('appliance-shop_app', 'shop', 20);
    terminal('appliance-shop-api_app', 'shop-api', 50);
    proc(21, { parent: 20, session: 20 });
    write(
      'ports',
      [
        'tcp 0 0 127.0.0.1:3000 0.0.0.0:* LISTEN 21/node',
        'tcp 0 0 :::9229 :::* LISTEN 21/node',
        'tcp 0 0 :::4000 :::* LISTEN 50/node',
        'tcp 0 0 :::22 :::* LISTEN -',
      ].join('\n')
    );
    container('mail', 'shop', '0.0.0.0:8025->80/tcp, :::8025->80/tcp, 25/tcp');
    container('other', 'shop-api', '0.0.0.0:8026->80/tcp');
    const { ports } = parseSeen(run(lookScript('shop', ['app'])).join('\n'));
    expect(ports.sort((a, b) => a.port - b.port)).toEqual([
      { port: 3000, status: 200, isContainer: false },
      { port: 8025, status: 200, isContainer: true },
      { port: 9229, status: 0, isContainer: false },
    ]);
  });
});
