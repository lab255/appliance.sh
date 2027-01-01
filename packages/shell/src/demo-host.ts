import { mayChange, PREFS, type Applet, type Changeable, type Prefs } from './applets.ts';
import { DEFAULTS, type AgentId, type AgentSettings, type AgentState } from './agents.ts';
import type { Edit } from './diff.ts';
import { PROPOSAL } from './feedback.ts';
import {
  homeOf,
  machineOf,
  SELF,
  type Appliance,
  type Host,
  type PageComments,
  type Plugins,
  type Power,
  type Self,
  type Shown,
  type Sink,
} from './host.ts';
import { DemoPlugins } from './demo-plugins.ts';
import { DemoStore } from './demo-store.ts';
import { addAction, addBlock, boardJson, newBoard, type Board } from './model.ts';

/** What a command would have printed, and its exit code; none runs on. */
const REPLIES: Record<string, [string, number?]> = {
  'pnpm run dev': ['ready in 412 ms\nLocal: http://localhost:5173/\n'],
  'pnpm run test': ['24 passed (24)\nDuration 1.38s\n', 0],
  'pnpm run lint': ['src/basket.ts:14  unused variable “total”\n', 1],
  'git status --short': [' M src/basket.ts\n', 0],
};

/** Stands for the command that starts an agent. */
const AGENT = 'sample agent';

/** A change an agent might make to Appliance itself. */
const EDIT: Edit = {
  file: 'ui.ts',
  before: `/** Where the sidebar folds away, and what it takes when it does not. */
const NARROW = 700;
const SIDEBAR = 240;
/** Below this width the customize panel takes the board's place. */
const BESIDE = 860;
const GAP = 12;
`,
  after: `/** Where the sidebar folds away, and what it takes when it does not. */
const NARROW = 700;
const SIDEBAR = 280;
/** Below this width the customize panel takes the board's place. */
const BESIDE = 900;
const GAP = 12;
`,
};

/** Shows the sample app's page, where there is a way to. */
export type SamplePage = (comments: PageComments) => string;

/** What a web page can do about its windows. */
export interface DemoWindows {
  only: Applet | null;
  prefs(): Prefs;
  savePrefs(prefs: Prefs): void;
  show(applet: Applet): boolean;
  /** A sample page for an installed appliance. */
  page(name: string): string;
}

function shop(page: boolean): Board {
  const board = newBoard('Corner Shop');
  addAction(board, 'Dev', 'pnpm run dev');
  addAction(board, 'Test', 'pnpm run test');
  addAction(board, 'Undo All Changes', 'git checkout .');
  board.toolbar[2].confirm = true;
  addBlock(board, 'Tests', 'command', 'pnpm run test');
  addBlock(board, 'Server', 'service', 'pnpm run dev');
  addBlock(board, 'Lint', 'command', 'pnpm run lint');
  if (page) addBlock(board, 'Shop', 'preview', 'http://localhost:5173/');
  addBlock(board, 'Before a release', 'note', 'Run the tests, then check the basket page on a phone.');
  return board;
}

/** Stands for Appliance's own source. */
const SAMPLE_SELF: Self = {
  edited: false,
  named: (id) => id,
  prepare: async () => undefined,
  changes: async () => [EDIT],
  discard: async () => undefined,
  restore: async () => undefined,
};

/** Sample data, for the web preview and `--demo`. It runs nothing. */
export class DemoHost implements Host {
  readonly notice = 'Sample data. Commands are not run, and changes are gone when you leave.';
  private readonly files = new Map<string, string>();
  private readonly powers = new Map<string, Power>([
    ['appliance', 'running'],
    ['field-notes', 'stopped'],
  ]);
  private readonly stops = new Map<string, () => void>();
  private boards = new Map<string, Board>([['field-notes', { ...newBoard('Field Notes'), isolation: 'vm' }]]);
  readonly store: DemoStore;
  readonly only: Applet | null;
  private readonly sample?: SamplePage;
  private readonly windows?: DemoWindows;
  private kept: Prefs = { ...PREFS, workspace: true };
  readonly plugins: Plugins;
  readonly self: Self;
  readonly asksChanges: boolean;
  /** `changeable`: see build.ts. */
  constructor(sample?: SamplePage, windows?: DemoWindows, changeable: Changeable = 'always') {
    this.asksChanges = changeable === 'asked';
    const may = mayChange(changeable, windows?.prefs() ?? this.kept);
    this.plugins = new DemoPlugins(may, this.asksChanges);
    // A new one each time: tests change it.
    this.self = { ...SAMPLE_SELF, ...(may ? { use: async () => undefined } : {}) };
    this.sample = sample;
    this.windows = windows;
    this.store = new DemoStore(windows?.page);
    this.only = windows?.only ?? ((globalThis.process?.env?.APPLIANCE_SHELL_APPLET || null) as Applet | null);
    this.boards = new Map([['corner-shop', shop(!!sample)], ...this.boards]);
  }
  async prefs(): Promise<Prefs> {
    return this.windows?.prefs() ?? this.kept;
  }
  async savePrefs(change: Partial<Prefs>): Promise<void> {
    this.kept = { ...(await this.prefs()), ...change };
    this.windows?.savePrefs(this.kept);
  }
  show(applet: Applet): boolean {
    return this.windows?.show(applet) ?? false;
  }
  alone(): void {}
  reopen = () => false;
  async board(name: string): Promise<Board | null> {
    return structuredClone(this.boards.get(name)) ?? null;
  }
  async page(...[, , address, comments]: Parameters<Host['page']>): Promise<Shown> {
    const sample = address.startsWith('http://localhost') && comments && this.sample?.(comments);
    return { url: sample || address, store: null };
  }

  private machine(name: string): string {
    return machineOf(name, this.boards.get(name) ?? newBoard(name));
  }
  async list(): Promise<Appliance[]> {
    return [...this.boards].map(([name, board]) => ({
      name,
      power: this.powers.get(this.machine(name)) ?? 'missing',
      board,
    }));
  }
  async change(name: string, make: (now: Board | null) => Board | null): Promise<void> {
    const next = make(await this.board(name));
    if (next) this.boards.set(name, next);
  }
  async forget(name: string, may: (now: Board) => boolean = () => true): Promise<boolean> {
    const now = await this.board(name);
    if (now && !may(now)) return false;
    this.boards.delete(name);
    return true;
  }

  async converts(): Promise<null> {
    return null;
  }
  async start(name: string, sink: Sink): Promise<boolean> {
    this.power(name, 'running', 'Starting the project…\nReady.\n', sink);
    return true;
  }
  shutDown(name: string, sink: Sink): void {
    this.power(name, 'stopped', 'Shutting down…\n', sink);
  }
  private power(name: string, power: Power, text: string, sink: Sink): void {
    sink.status({ is: 'running' });
    sink.write(text);
    setTimeout(() => {
      this.powers.set(this.machine(name), power);
      sink.status({ is: 'done', code: 0 });
    }, 900);
  }

  private play(key: string, command: string, sink: Sink): void {
    const [text, code] = REPLIES[command] ?? ['Sample data: this command was not run.\n', 0];
    sink.status({ is: 'running' });
    sink.write(text);
    if (code !== undefined) return sink.status({ is: 'done', code });
    this.stops.set(key, () => sink.status({ is: 'done', code: -1 }));
  }
  private end(key: string): void {
    this.stops.get(key)?.();
    this.stops.delete(key);
  }
  shell(name: string, command: string, sink: Sink): void {
    sink.folder?.(homeOf(name, this.machine(name)));
    if (command === AGENT) return this.propose(name, sink);
    this.play(name, command, sink);
  }
  /** What an agent might make of the comments: the same every time. */
  private propose(name: string, sink: Sink): void {
    this.leave(name);
    sink.status({ is: 'running' });
    const made = name === SELF ? 'changed Appliance’s source' : 'wrote a new board';
    sink.write(`Sample reply: I read your comments and ${made} for you to look at.\n`);
    setTimeout(() => sink.status({ is: 'done', code: 0 }), 700);
  }
  private leave(name: string): void {
    const board = structuredClone(this.boards.get(name) ?? newBoard(name));
    board.notes = [];
    if (board.toolbar[0]) board.toolbar[0].title = 'Start Server';
    if (!board.blocks.some((b) => b.id === 'changes')) addBlock(board, 'Changes', 'command', 'git status --short');
    this.files.set(`${name}/${PROPOSAL}`, boardJson(board));
  }
  async write(name: string, path: string, text: string): Promise<void> {
    this.files.set(`${name}/${path}`, text);
  }
  async read(name: string, path: string): Promise<string | null> {
    return this.files.get(`${name}/${path}`) ?? null;
  }
  async remove(name: string, path: string): Promise<void> {
    this.files.delete(`${name}/${path}`);
  }
  interrupt(name: string): void {
    this.end(name);
  }
  run(name: string, block: string, command: string, sink: Sink): void {
    this.play(`${name}/${block}`, command, sink);
  }
  stop(name: string, block: string): void {
    this.end(`${name}/${block}`);
  }

  private settings: AgentSettings = DEFAULTS;
  private readonly keys = new Set<AgentId>(['claude-code']);
  async agents(): Promise<AgentState[]> {
    const own = (id: AgentId): AgentState => {
      const ready = this.keys.has(id);
      return { id, ready, detail: ready ? 'Connected (sample)' : 'Not connected' };
    };
    return [
      own('claude-code'),
      own('codex'),
      { id: 'bb', ready: true, detail: 'Connected (sample)', choices: [{ id: 'shop', title: 'corner-shop' }] },
      { id: 'herdr', ready: false, detail: 'Not installed' },
    ];
  }
  async agentSettings(): Promise<AgentSettings> {
    return this.settings;
  }
  async saveAgentSettings(settings: AgentSettings): Promise<void> {
    this.settings = settings;
  }
  async connect(agent: AgentId): Promise<void> {
    this.keys.add(agent);
  }
  async disconnect(agent: AgentId): Promise<void> {
    this.keys.delete(agent);
  }
  async prepare(_name: string, agent: AgentId): Promise<string> {
    if (!this.keys.has(agent)) throw new Error('it is not connected');
    return AGENT;
  }
  reach(name: string): string {
    return `appliance vm dev shell --name ${this.machine(name)} -- ls`;
  }
  async handOff(name: string): Promise<{ done: Promise<void> }> {
    this.leave(name);
    return { done: new Promise((resolve) => setTimeout(resolve, 1500)) };
  }
  close(): void {
    this.stops.clear();
  }
}
