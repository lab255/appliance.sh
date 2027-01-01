import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import type { Duplex } from 'node:stream';
import { promisify } from 'node:util';
import { DEFAULTS, parseSettings, type AgentId, type AgentSettings, type AgentState } from './agents.ts';
import { mayChange, type Applet, type Prefs } from './applets.ts';
import type { Build } from './build.ts';
import { DesktopAgents } from './desktop-agents.ts';
import { direct, Page, published, type Upstream } from './desktop-pages.ts';
import { DesktopPlugins } from './desktop-plugins.ts';
import { DesktopSelf } from './desktop-self.ts';
import { DesktopStore, openedIn, type Opened } from './desktop-store.ts';
import {
  machineOf,
  SHARED,
  Unavailable,
  type Appliance,
  type Converts,
  type Host,
  type Newer,
  type Release,
  type Shown,
  type Sink,
  type Status,
} from './host.ts';
import { boardJson, installedApp, isLocal, newBoard, parseBoard, type Board } from './model.ts';
import { lookNow, newerVersion, onNewerVersion, openDownloadPage } from './newer.ts';
import { Plain } from './output.ts';
import { PageStores, type RemoveStore } from './page-stores.ts';
import { CODE_OFF, HAS_CODE } from './plugins.ts';
import { edited } from './self-files.ts';
import { spawnProblem } from './problem.ts';
import { locked, put } from './put.ts';
import { quoted, Session, spawnCli } from './session.ts';
import type { Marks } from './tokens.ts';
import { Tunnel } from './tunnel.ts';
import { words } from './words.ts';
import { canSwitch, isOriginalOnly, readPrefs, request, switchDesktop, writePrefs } from './windows.ts';

const NAME = /^[a-z0-9][a-z0-9-]*$/;

async function readText(path: string): Promise<string | null> {
  try {
    return await readFile(path, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
}

/** Quoted only where a shell needs it, to be read by people and agents. */
const plain = (word: string) => (/^[\w@%+=:,./-]+$/.test(word) ? word : quoted(word));

/** Nothing else counts: what can't be read now is still there. */
const isMissing = (path: string) =>
  stat(path).then(
    () => false,
    (error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return true;
      throw error;
    }
  );

/** Appliances on this computer, through the `appliance` command. */
export class DesktopHost implements Host {
  private readonly shells = new Map<string, Session>();
  private readonly blocks = new Map<string, Session>();
  /** Each board file as last read or written, to notice edits made elsewhere. */
  /** The machine each listed appliance is on. */
  private readonly machines = new Map<string, string>();
  /** The pages previews show, and the way into each machine they come from. */
  private readonly pages = new Map<string, Page>();
  private readonly tunnels = new Map<string, Tunnel>();
  private readonly cli: string[];
  private readonly home: string;
  private readonly helpers: DesktopAgents;
  readonly plugins: DesktopPlugins;
  readonly self: DesktopSelf;
  readonly store: DesktopStore;
  readonly only = (process.env.APPLIANCE_SHELL_APPLET || null) as Applet | null;
  private readonly user: string;
  readonly notice = process.env.APPLIANCE_SHELL_NOTE || undefined;

  readonly packaged: boolean;
  readonly release?: Release;
  readonly newer?: Newer;
  readonly asksChanges: boolean;
  readonly openClassic = canSwitch() ? switchDesktop : undefined;

  private readonly marks?: () => Marks;
  private readonly removeStore?: () => RemoveStore | null;
  private readonly program: string;
  private stores?: PageStores;

  /**
   * `marks`: what the window draws marks with now. `removeStore`: null if the system's web view has no stores to
   * give to pages. `packaged`, `changeable` and `release`: see build.ts.
   */
  constructor(
    options: {
      cli?: string[];
      home?: string;
      marks?: () => Marks;
      removeStore?: () => RemoveStore | null;
    } & Partial<Build> = {}
  ) {
    this.marks = options.marks;
    this.removeStore = options.removeStore;
    this.program = options.identifier ?? 'checkout';
    this.packaged = options.packaged ?? false;
    this.release = options.release;
    if (options.both && options.release)
      this.newer = { version: newerVersion, look: lookNow, onChange: onNewerVersion, openPage: openDownloadPage };
    this.cli = options.cli ?? ['appliance'];
    const home = options.home ?? homedir();
    this.home = join(home, '.appliance');
    this.user = home;
    this.store = new DesktopStore(this.cli, join(this.home, 'shell-catalogue-refused'), {
      storeOf: (opened) => this.appStore(opened),
      uninstalled: (id) => this.tidyPages(`app:${id}`),
    });
    this.helpers = new DesktopAgents(this.cli, home);
    const { changeable = 'always' } = options;
    this.asksChanges = changeable === 'asked';
    const may = !isOriginalOnly() && mayChange(changeable, readPrefs(home));
    this.plugins = new DesktopPlugins(home, may, this.asksChanges ? CODE_OFF : HAS_CODE);
    this.self = new DesktopSelf((name, command) => this.ask(name, command), home, may);
  }

  private file(name: string): string {
    if (!NAME.test(name)) throw new Error(`“${name}” is not a project’s name`);
    return join(this.home, 'shell', `${name}.json`);
  }

  async prefs(): Promise<Prefs> {
    return readPrefs(this.user);
  }
  async savePrefs(change: Partial<Prefs>): Promise<void> {
    await writePrefs(change, this.user);
  }
  show(applet: Applet, self: Applet): boolean {
    return request({ do: 'open', applet, self });
  }
  alone(): void {
    request({ do: 'alone', self: null });
  }
  hasEdits(): boolean {
    const root = process.env.APPLIANCE_SHELL_ROOT ?? join(import.meta.dirname, '..');
    const copy = edited(join(root, 'src'), this.user);
    return copy !== null && copy !== 'outdated';
  }
  reopen(self: Applet | null, every = false): boolean {
    return request({ do: 'reopen', self, every });
  }

  private async vms(): Promise<{ name: string; running: boolean }[]> {
    const [command, ...rest] = this.cli;
    const { stdout } = await promisify(execFile)(command, [...rest, 'vm', 'list', '--json']).catch((error) => {
      if (error.code === 'ENOENT') throw new Unavailable(spawnProblem(error));
      throw new Error(error.stderr?.trim() || error.message);
    });
    return JSON.parse(stdout);
  }

  async list(): Promise<Appliance[]> {
    const power = new Map<string, Appliance['power']>();
    for (const vm of await this.vms()) {
      if (NAME.test(vm.name) && (await this.hasWorkspace(vm.name))) {
        power.set(vm.name, vm.running ? 'running' : 'stopped');
      }
    }
    const files = await readdir(join(this.home, 'shell')).catch(() => []);
    const names = new Set(files.filter((f) => f.endsWith('.json')).map((f) => f.slice(0, -'.json'.length)));
    // A machine with a workspace and no board is an appliance of its own.
    for (const name of power.keys()) if (name !== SHARED) names.add(name);
    const found = [...names].filter((name) => NAME.test(name) && name !== SHARED).sort((a, b) => a.localeCompare(b));
    return Promise.all(
      found.map(async (name) => {
        const loaded = await this.load(name, power.has(name));
        // Without its board, its policy is not known: only its own machine is safe.
        const machine = loaded.problem ? name : machineOf(name, loaded.board);
        this.machines.set(name, machine);
        return { name, power: power.get(machine) ?? 'missing', ...loaded };
      })
    );
  }

  /** Only a VM made for development has a workspace to open a shell in. */
  private async hasWorkspace(name: string): Promise<boolean> {
    try {
      const spec = JSON.parse((await readText(join(this.home, 'vm', name, 'vm.json'))) ?? '{}');
      return spec.dev === true;
    } catch {
      return false;
    }
  }

  private async load(name: string, ownMachine: boolean): Promise<Pick<Appliance, 'board' | 'problem' | 'unkept'>> {
    const blank = (): Board => ({ ...newBoard(name), ...(ownMachine ? { isolation: 'vm' } : {}) });
    try {
      const text = await readText(this.file(name));
      return text === null ? { board: blank(), unkept: true } : { board: parseBoard(text) };
    } catch (error) {
      return { board: blank(), problem: `${this.file(name)}: ${(error as Error).message}` };
    }
  }

  async board(name: string): Promise<Board | null> {
    const text = await readText(this.file(name));
    return text === null ? null : parseBoard(text);
  }

  async change(name: string, make: (now: Board | null) => Board | null): Promise<void> {
    const path = this.file(name);
    await this.locked(async () => {
      const now = await this.board(name);
      const board = make(now && structuredClone(now));
      if (!board) return;
      const machine = machineOf(name, board);
      const hasOwn = existsSync(join(this.home, 'vm', name));
      // Another window took it away, and with it what is known of it.
      if (!now && !hasOwn) this.machines.delete(name);
      const known = this.machines.get(name);
      if (known !== undefined && known !== machine) throw new Error('a project cannot move to another machine.');
      if (!now && known === undefined && machine === name && hasOwn) {
        throw new Error(`this computer already has a machine called “${name}”.`);
      }
      const text = boardJson(board);
      parseBoard(text);
      await put(path, text);
      this.machines.set(name, machine);
    });
  }

  async forget(name: string, may?: (now: Board) => boolean): Promise<boolean> {
    const path = this.file(name);
    const isGone = await this.locked(async () => {
      const now = may && (await this.board(name));
      if (now && !may(now)) return false;
      await rm(path, { force: true });
      this.machines.delete(name);
      return true;
    });
    if (isGone) void this.tidyPages(`project:${name}`).catch(() => undefined);
    return isGone;
  }

  /** What is read there is what is written over, so other windows wait. */
  private locked<T>(work: () => Promise<T>): Promise<T> {
    return locked(join(this.home, 'shell', 'boards.lock'), work);
  }

  private machine(name: string): string {
    const machine = this.machines.get(name);
    if (machine === undefined) throw new Error(`“${name}” is not a listed project`);
    return machine;
  }

  /** Its own machine is all its own; on the shared one it has a folder. */
  private open(name: string, onIdle?: (session: Session) => void): Session {
    const machine = this.machine(name);
    return new Session(this.cli, machine, machine === SHARED ? `appliances/${name}` : null, onIdle);
  }

  async converts(name: string): Promise<Converts> {
    const machine = this.machine(name);
    const vm = (await this.vms()).find((vm) => vm.name === machine);
    if (!vm || (await this.hasWorkspace(machine))) return null;
    return vm.running ? 'running' : 'stopped';
  }

  async start(name: string, sink: Sink, agreed: Converts = null): Promise<boolean> {
    const machine = this.machine(name);
    const up = () => this.command(['vm', 'dev', 'up', '--name', machine], sink);
    let from: Converts;
    try {
      from = await this.converts(name);
    } catch (error) {
      sink.status({ is: 'failed', why: (error as Error).message });
      return true;
    }
    // It may have been started or made since. Agreeing to a restart covers a start.
    if (from && from !== agreed && agreed !== 'running') return false;
    // The tools are only put in at boot, so one that is up goes down first.
    if (from === 'running') this.takeDown(machine, sink, up);
    else up();
    return true;
  }

  shutDown(name: string, sink: Sink): void {
    const machine = this.machine(name);
    const onIt = (other: string) => this.machines.get(other) === machine;
    for (const [other, session] of this.shells) if (onIt(other)) session.kill();
    for (const [key, session] of this.blocks) if (onIt(key.split('/')[0])) session.kill();
    for (const key of [...this.pages.keys()]) if (onIt(key.split('/')[0])) this.closePage(key);
    this.tunnels.get(machine)?.close();
    this.takeDown(machine, sink, () => sink.status({ is: 'done', code: 0 }));
  }

  private takeDown(machine: string, sink: Sink, then: () => void): void {
    this.command(['vm', 'stop', '--name', machine], {
      write: (text) => sink.write(text),
      status: (status) => {
        if (status.is !== 'done' || status.code !== 0) return sink.status(status);
        this.whenOff(machine).then(then, (error) => sink.status({ is: 'failed', why: (error as Error).message }));
      },
    });
  }

  /** `vm stop` only asks. Started again before it is off, a machine would seem to run and then go. */
  private async whenOff(machine: string): Promise<void> {
    for (const end = Date.now() + 60_000; Date.now() < end; await new Promise((r) => setTimeout(r, 500))) {
      if (!(await this.vms()).some((vm) => vm.name === machine && vm.running)) return;
    }
    throw new Error('It is still shutting down after a minute.');
  }

  /** The one kind of thing run on this computer: `appliance`, on an appliance. */
  private command(args: string[], sink: Sink): void {
    const plain = new Plain();
    const child = spawnCli(this.cli, args);
    child.stdin.on('error', () => undefined).end();
    for (const stream of [child.stdout, child.stderr]) {
      stream.setEncoding('utf8').on('data', (text: string) => sink.write(plain.push(text)));
    }
    let failed = false;
    child.on('error', (error) => {
      failed = true;
      sink.status({ is: 'failed', why: spawnProblem(error) });
    });
    child.on('close', (code) => {
      if (!failed) sink.status({ is: 'done', code: code ?? -1 });
    });
    sink.status({ is: 'running' });
  }

  shell(name: string, command: string, sink: Sink): void {
    let session = this.shells.get(name);
    if (!session || session.ended) {
      session = this.open(name);
      this.shells.set(name, session);
    }
    session.run(command, sink);
  }

  interrupt(name: string): void {
    this.shells.get(name)?.interrupt();
  }

  run(name: string, block: string, command: string, sink: Sink): void {
    const key = `${name}/${block}`;
    const session = this.open(name, (done) => {
      if (this.blocks.get(key) === done) this.blocks.delete(key);
      done.kill();
    });
    this.blocks.set(key, session);
    session.run(command, sink, true);
  }

  async page(...[name, block, address, comments, framed]: Parameters<Host['page']>): Promise<Shown> {
    const app = installedApp(address);
    // A page of the web has the store of the project whose card shows it.
    const from = app ? await this.installed(app) : { url: address, store: await this.projectStore(name) };
    if (!app && !isLocal(address)) return from;
    const url = new URL(from.url);
    if (url.protocol !== 'http:') throw new Error('A server in a project is reached over http, not https.');
    const port = Number(url.port || 80);
    const machine = this.machine(name);
    const upstream: Upstream = app ? published(port) : { host: url.host, connect: () => this.reachPort(machine, port) };
    const key = `${name}/${block}`;
    this.closePage(key);
    const page = new Page(upstream, comments, this.marks, framed);
    this.pages.set(key, page);
    // With a store of its own it needs no address of its own.
    const own = app || from.store ? undefined : name;
    return { url: await page.start(url.pathname + url.search + url.hash, own), store: from.store };
  }

  private pageStores(): PageStores | null {
    const remove = this.removeStore?.();
    return remove ? (this.stores ??= new PageStores(this.home, this.program, remove)) : null;
  }

  private async projectStore(project: string): Promise<string | null> {
    const stores = this.pageStores();
    if (!stores) return null;
    return stores.store(`project:${project}`, (await this.homeOf(this.machine(project))) ?? randomUUID());
  }
  /** Without all that it says, nobody knows whose store to show the page with. So then it is not shown. */
  private async appStore({ appId, installation }: Opened): Promise<string | null> {
    const stores = this.pageStores();
    if (!stores) return null;
    if (!appId) throw new Error(words.app.tooOld);
    if (!installation) throw new Error(words.app.noRecord);
    return stores.store(`app:${appId}`, installation);
  }

  /**
   * Which machine of this name it is: one that is made again is another one. The shared one is always the same, and
   * a project there is known by its name alone. That is enough, as projects on one machine share what is on it.
   * Nothing in a machine is asked who it is.
   */
  private async homeOf(machine: string): Promise<string | null> {
    if (machine === SHARED) return SHARED;
    try {
      const { birthtimeMs, ino } = await stat(join(this.home, 'vm', machine));
      // Where that is not known, the next page gets a new store.
      return birthtimeMs ? `${birthtimeMs} ${ino}` : null;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return 'none';
      throw error;
    }
  }

  async tidyPages(only?: string): Promise<void> {
    await this.pageStores()?.tidy(async (key, of) => {
      if (only && key !== only) return true;
      const [, kind, name] = /^(\w+):(.*)$/.exec(key)!;
      if (kind === 'app') return (await this.store.installation(name)) === of;
      const isShared = of === SHARED;
      if ((isShared || of === 'none') && (await isMissing(this.file(name)))) return false;
      return isShared || (await this.homeOf(name)) === of;
    });
  }

  private async reachPort(machine: string, port: number): Promise<Duplex> {
    return (await direct(join(this.home, 'vm', machine, 'ports.sock'), port)) ?? this.tunnel(machine).connect(port);
  }

  /** Start an installed app if it is not running, and return where its page is. */
  private async installed(app: string): Promise<Shown> {
    const [command, ...rest] = this.cli;
    const run = promisify(execFile)(command, [...rest, 'runtime', 'open', app, '--print', '--json'], {
      timeout: 180_000,
    });
    const { stdout } = await run.catch((error) => {
      throw new Error(error.code === 'ENOENT' ? spawnProblem(error) : error.stderr?.trim() || error.message);
    });
    const opened = openedIn(stdout);
    const { url } = opened;
    if (!URL.canParse(url) || !isLocal(url)) throw new Error(`“${app}” has no address on this computer.`);
    return { url, store: await this.appStore(opened) };
  }

  private tunnel(machine: string): Tunnel {
    let tunnel = this.tunnels.get(machine);
    if (!tunnel || tunnel.ended) this.tunnels.set(machine, (tunnel = new Tunnel(this.cli, machine)));
    return tunnel;
  }

  private closePage(key: string): void {
    this.pages.get(key)?.close();
    this.pages.delete(key);
  }

  stop(name: string, block: string): void {
    this.closePage(`${name}/${block}`);
    const session = this.blocks.get(`${name}/${block}`);
    if (!session) return;
    session.interrupt();
    // Politely first. What ignores it, or was only just starting, is ended.
    setTimeout(() => session.kill(), 2000).unref();
  }

  /** Run a command of ours in a shell of its own, and return what it printed. */
  private ask(name: string, command: string): Promise<{ code: number; text: string }> {
    return new Promise((resolve, reject) => {
      let text = '';
      const session = this.open(name, (done) => done.kill());
      const status = (status: Status) => {
        if (status.is === 'done') resolve({ code: status.code, text });
        else if (status.is === 'failed') reject(new Error(text.trim() || status.why));
      };
      session.run(command, { write: (more) => (text += more), status }, true);
    });
  }

  async write(name: string, path: string, text: string): Promise<void> {
    // As base64, in lines a terminal takes and that mean nothing to a shell.
    const lines = Buffer.from(text).toString('base64').replace(/.{76}/g, '$&\n');
    const { code } = await this.ask(
      name,
      `mkdir -p "$(dirname ${quoted(path)})" && base64 -d > ${quoted(path)} <<END\n${lines}\nEND`
    );
    if (code !== 0) throw new Error(`${path} was not written`);
  }

  async read(name: string, path: string): Promise<string | null> {
    const file = quoted(path);
    const { code, text } = await this.ask(name, `[ -f ${file} ] || exit 44; head -c 262144 ${file} | base64`);
    if (code === 44) return null;
    if (code !== 0) throw new Error(`${path} was not read`);
    return Buffer.from(text, 'base64').toString();
  }

  async remove(name: string, path: string): Promise<void> {
    await this.ask(name, `rm -f ${quoted(path)}`);
  }

  agents(): Promise<AgentState[]> {
    return this.helpers.states();
  }
  // Not agents.json: the `appliance agent` command keeps its list by that name.
  private agentFile(): string {
    return join(this.home, 'shell-agents.json');
  }
  async agentSettings(): Promise<AgentSettings> {
    const text = await readText(this.agentFile());
    return text === null ? DEFAULTS : parseSettings(text);
  }
  async saveAgentSettings(settings: AgentSettings): Promise<void> {
    await mkdir(this.home, { recursive: true });
    await writeFile(this.agentFile(), `${JSON.stringify(settings, null, 2)}\n`);
  }
  connect(agent: AgentId, key: string): Promise<void> {
    return this.helpers.connect(agent, key);
  }
  disconnect(agent: AgentId): Promise<void> {
    return this.helpers.disconnect(agent);
  }
  prepare(name: string, agent: AgentId, task: string): Promise<string> {
    return this.helpers.prepare(this.machine(name), agent, task);
  }
  reach(name: string): string {
    const machine = this.machine(name);
    // This app may know where the engine is when their shell does not.
    const engine = process.env.APPLIANCE_VM ? `APPLIANCE_VM=${quoted(process.env.APPLIANCE_VM)} ` : '';
    const folder = machine === SHARED ? `cd appliances/${name} && ` : '';
    return `${engine}${this.cli.map(plain).join(' ')} vm dev shell --name ${machine} -- '${folder}ls -a'`;
  }
  handOff(name: string, agent: AgentId, pick: string, title: string, task: string): Promise<{ done: Promise<void> }> {
    this.machine(name);
    return this.helpers.handOff(name, agent, pick, title, task);
  }

  close(): void {
    this.stores?.close();
    this.plugins.close();
    this.helpers.close();
    for (const page of this.pages.values()) page.close();
    for (const tunnel of this.tunnels.values()) tunnel.close();
    for (const session of [...this.shells.values(), ...this.blocks.values()]) session.kill();
  }
}
