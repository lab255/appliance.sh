/** What is open and what it has run. No views here. */

import {
  batch,
  computed,
  createHandle,
  effect,
  inspectPresses,
  onCleanup,
  signal,
  type Handle,
  type Signal,
} from 'aluminium';
import { AGENTS, DEFAULTS, type AgentId, type AgentKind, type AgentSettings, type AgentState } from './agents.ts';
import {
  ABOUT,
  appletOf,
  BROWSE,
  INSTALLED,
  PLAYER,
  PLUGINS,
  PREFS,
  SETTINGS,
  type Applet,
  type Prefs,
} from './applets.ts';
import type { Edit } from './diff.ts';
import { Extensions, type Reach, type View } from './extend.ts';
import { Failures, type Tried, type Ways, withWhy } from './failures.ts';
import { brief, FEEDBACK, partAt, PROPOSAL, selfBrief, spotAt, TASK } from './feedback.ts';
import {
  APPS,
  CANCELLED,
  homeOf,
  machineOf,
  SELF,
  SHARED,
  troubleOf,
  type Appliance,
  type Converts,
  type Host,
  type PageComments,
  type Power,
  type Sink,
  type Status,
  type Trouble,
} from './host.ts';
import {
  addAction,
  addBlock,
  addNote,
  cardOf,
  installedApp,
  claimNote,
  isOn,
  partsOf,
  sameNote,
  setApart,
  toSend,
  isAddress,
  newBoard,
  parseBoard,
  removeItem,
  runs,
  slug,
  titleFor,
  type Action,
  type Block,
  type Board,
  type Note,
  type Spot,
} from './model.ts';
import { Transcript } from './output.ts';
import { ask, commandSays, commandState, tell, toast, watchClears } from './parts.ts';
import {
  active,
  agentsOf,
  CODE_OFF,
  commandFor,
  samePicks,
  type Installed,
  type Part,
  type Plugin,
} from './plugins.ts';
import { Shelf } from './shelf.ts';
import { words } from './words.ts';

/** What one block has run, or the page it shows. */
export interface Run {
  out: Transcript;
  status: Signal<Status>;
  page: Signal<string | null>;
  /** Its last command. `stopped`: by a person, whatever it says of its end. */
  last: { stopped: boolean };
}

/** A machine appliances run on: one of their own, or one they share. */
export interface Machine {
  name: string;
  power: Signal<Power | 'starting' | 'stopping'>;
  /** What starting and shutting down printed, and why it failed. */
  setup: Transcript;
  error: Signal<string | null>;
}

/** What an agent gets once a person has read it, to the letter. */
export interface Sending {
  use: AgentId;
  pick: string;
  text: string;
  notes: Note[];
  /** The command of an agent from a plugin. */
  run?: string;
}

/** An appliance and its board. It outlives its views, and so does its output. */
export interface Live {
  name: string;
  board: Signal<Board>;
  problem: Signal<string | null>;
  machine: Machine;
  shell: Transcript;
  status: Signal<Status>;
  /** Where its own files are. */
  home: string;
  folder: Signal<string>;
  draft: Signal<string>;
  last: Signal<string | null>;
  /** A board an agent wrote, to be looked at and used or not. */
  proposal: Signal<Board | null>;
  /** Changes an agent made to Appliance itself, to be read and used or not. */
  edits: Signal<Edit[] | null>;
  /** Comments on Appliance itself, to be looked at before they are sent. */
  sending: Signal<Sending | null>;
  /** The comments an agent was sent and has not answered. */
  sent: Note[];
  /** The agent that is working on them, by name. */
  asked: Signal<string | null>;
  /** Why the last one it was given did not get done. */
  trouble: Signal<string | null>;
  runs: Map<string, Run>;
}

/** How often a page had the box opened and nothing came of it, and when it was closed last. Until its card runs anew. */
interface Asks {
  unused: number;
  closed: number;
}

/**
 * Where a comment is written, from when it is opened until it is closed. What is written goes by these rules:
 *
 * 1. The boxes that the person opens have one draft, which stays when one is closed. A box that a page had opened
 *    has its own, which begins empty and ends with it. Neither ever shows up in the other.
 * 2. One comment at a time is kept from a box. It can be written in meanwhile, and be closed.
 * 3. Once the comment is kept its words are gone and the box closes, unless something else is written there by then:
 *    that stays, and the box with it. No other box and no other draft is touched.
 * 4. A box that is closed while its words are being kept leaves none of them as a draft.
 * 5. If the comment can't be kept, its words are still in its box. If that has others by then, or is closed, they are
 *    on the page where they were written until the person closes them there, and never in another box or draft.
 * 6. Going to another page ends the draft, but not what is being kept.
 */
export interface Box {
  draft: Signal<string>;
  /** The words that are being kept. */
  keeps: Signal<string | null>;
}

/** A part's comments, open: at a point in the window, or in their own place without one. */
export interface Thread {
  /** The part of the board, if it is one, and of Appliance itself, if that can be changed. */
  part: string | null;
  spot: Spot | null;
  /** Which of the two the comment is for. */
  about: 'part' | 'spot';
  /** The place on an installed app's page that was pointed at. */
  place?: Spot;
  /** What the card showed then. */
  source?: string;
  asks?: Asks;
  at?: { x: number; y: number };
  /** It stays the same one when what the comment is for changes. */
  box: Box;
}

/** The page that makes an appliance, and the one that connects agents. */
export const NEW = 'new';
export const AGENTS_PAGE = 'agents';
/** The list of all comments, which is of no part. See `opener`. */
export const LIST = 'list';
/** As many comments as a page may fill a board with. */
const MOST = 200;
const idle = (): Signal<Status> => signal<Status>({ is: 'idle' });

export class Desk {
  readonly all = signal<Live[]>([]);
  readonly place = signal<string>(NEW);
  /** Where the agents or plugins page was opened from. */
  private before = NEW;
  /** What the person uses Appliance for. Null until it was read. */
  readonly prefs = signal<Prefs | null>(null);
  readonly applet = signal<Applet>('catalogue');
  /** The one applet this window is for, or null if it can show both. */
  readonly only = signal<Applet | null>(null);
  /** There is something to switch to in this window. */
  readonly both = computed(() => !!this.prefs.get()?.workspace && this.only.get() === null);
  /** Where the page about an app was opened. */
  private list = BROWSE;
  /** Where each applet was left. */
  private readonly left: Record<Applet, string> = { catalogue: BROWSE, workspace: NEW };
  readonly shelf: Shelf;
  readonly failures: Failures;
  /** It says what this is, until that is closed. */
  readonly welcome = signal(false);
  /** Who this is for has nothing here yet, no app and no project, as is known now, and there is a Catalogue to look at. */
  private readonly isNew = computed(
    () =>
      !this.prefs.get()?.workspace &&
      this.shelf.fresh.get() &&
      this.shelf.listed.get() &&
      this.shelf.owned.get()?.length === 0
  );
  readonly welcomes = computed(() => this.welcome.get() && this.isNew.get() && !this.failures.at(BROWSE));
  /** It would be seen now. */
  private readonly greets = computed(
    () => this.isNew.get() && this.place.get() === BROWSE && !this.failures.at(BROWSE)
  );
  private greeted = false;
  private stopGreeting = () => {};
  readonly loaded = signal(false);
  readonly problem = signal<Trouble | null>(null);
  private loads = 0;
  readonly customizing = signal(false);
  /** The next press picks what to comment on. */
  readonly picking = signal(false);
  readonly thread = signal<Thread | null>(null);
  /** What is being written in the boxes that the person opens. See `Box`. */
  private readonly draft = signal('');
  /** What is being written in the one that is open, or would be in the next that the person opens. */
  get words(): Signal<string> {
    return this.thread.peek()?.box.draft ?? this.draft;
  }
  /** The list of every comment is open. */
  readonly listing = signal(false);
  readonly agents = signal<AgentState[] | null>(null);
  readonly settings = signal<AgentSettings>(DEFAULTS);
  /** What plugins changed in this window. */
  readonly extensions: Extensions;
  /** What the sidebar lists, as the window last drew it. */
  readonly rows = signal<{ key: string; title: string }[]>([]);
  /** What was added to Appliance. Null until it was read. */
  readonly plugins = signal<Installed[] | null>(null);
  /** Every agent there is: Appliance's own, then those of plugins that are on. */
  readonly kinds = computed<AgentKind[]>(() => [...AGENTS, ...active(this.plugins.get() ?? []).flatMap(agentsOf)]);
  /** The preview that has the board to itself. */
  readonly enlarged = signal<string | null>(null);
  private readonly machines = new Map<string, Machine>();
  readonly shellShown = signal(true);
  /** The button or block whose details are open in the customize panel. */
  readonly editing = signal<string | null>(null);
  /** Saves go one at a time, each on top of the last. */
  private saving: Promise<unknown> = Promise.resolve();
  readonly host: Host;

  /** A newer version that can be downloaded, and the one that the person closed the line about in this window. */
  readonly newer = signal<string | null>(null);
  readonly newerClosed = signal<string | null>(null);
  private stopNewer = () => {};

  constructor(host: Host) {
    this.host = host;
    this.failures = new Failures(
      () => this.place.peek(),
      host.packaged,
      (place) => this.rowOf(place)
    );
    effect(() => this.failures.see(this.place.get()));
    this.shelf = new Shelf(host.store, this.failures);
    this.extensions = new Extensions(this.reach());
    const { newer } = host;
    if (!newer) return;
    this.newer.set(newer.version());
    this.stopNewer = newer.onChange(() => this.newer.set(newer.version()));
  }

  async begin(): Promise<void> {
    const prefs = await this.host.prefs().catch(() => PREFS);
    const only = this.host.only ?? (prefs.workspace && !prefs.together ? 'catalogue' : null);
    // Asked for by name, it is there, whatever was chosen.
    if (only === 'workspace') prefs.workspace = true;
    const applet = only ?? (prefs.workspace ? 'workspace' : 'catalogue');
    batch(() => {
      this.prefs.set(prefs);
      this.only.set(only);
      this.applet.set(applet);
      this.place.set(this.left[applet]);
    });
    this.stopGreeting = effect(() => {
      if (this.greets.get()) return void this.greet();
      // The first app or project ends it, also if that is gone later.
      if (!this.prefs.get()?.workspace && !this.shelf.owned.get()?.length) return;
      this.greeted = true;
      this.welcome.set(false);
    });
    await Promise.all([this.startPlugins(), this.shelf.refresh(), prefs.workspace ? this.load() : undefined]);
  }
  /** Show the welcome, unless a window did before, and keep that it was shown. */
  private async greet(): Promise<void> {
    if (this.greeted) return;
    this.greeted = true;
    const { welcomed, workspace } = await this.host.prefs().catch(() => PREFS);
    if (welcomed || workspace) return;
    if (!this.greets.peek()) {
      this.greeted = false;
      return;
    }
    this.welcome.set(true);
    // If that can't be kept, it is shown again the next time.
    await this.host.savePrefs({ welcomed: true }).catch(() => undefined);
  }

  /** See what other windows did: the Catalogue's comments go to a board here. */
  async look(): Promise<void> {
    this.shelf.heed();
    if (!this.loaded.peek() || this.problem.peek()) return;
    if (this.host.self && !this.all.peek().some((l) => l.name === SELF)) await this.findSelf().catch(() => undefined);
    for (const live of this.all.peek()) {
      if (!live.problem.peek()) await this.inTurn(() => this.catchUp(live)).catch(() => undefined);
    }
  }
  private async catchUp(live: Live): Promise<void> {
    const board = await this.host.changed(live.name);
    if (board) this.show(live, board);
  }
  /** One after the other, as each builds on what the last one left. */
  private inTurn<T>(work: () => Promise<T>): Promise<T> {
    const result = this.saving.then(work);
    this.saving = result.catch(() => undefined);
    return result;
  }

  /** Go to an applet, here or in its own window. */
  switchTo(applet: Applet): void {
    const only = this.only.peek();
    if (!only) return this.go(this.left[applet]);
    if (applet !== only && !this.host.show(applet, only)) toast(words.window.elsewhere(words[applet]));
  }

  private async keep(change: Partial<Prefs>): Promise<boolean> {
    const fail = this.failures.attempt(undefined, words.window.notSaved);
    try {
      await this.host.savePrefs(change);
      this.prefs.set({ ...this.prefs.peek()!, ...change });
      return true;
    } catch (error) {
      fail(words.window.notSaved, error);
      return false;
    }
  }

  /** Build too, or only use. Nothing that was built is touched. */
  async setWorkspace(on: boolean): Promise<void> {
    if (!(await this.keep({ workspace: on }))) return;
    if (on) {
      this.only.set(null);
      if (!this.prefs.peek()!.together) await this.setTogether(true);
      this.go(NEW);
      // What it said about turning this on is no page to come back to.
      this.left.catalogue = BROWSE;
      return void (await this.load());
    }
    this.host.alone();
    this.closeComments();
    batch(() => {
      this.only.set(null);
      this.applet.set('catalogue');
    });
  }

  async setTogether(together: boolean): Promise<void> {
    if (!(await this.keep({ together }))) return;
    if (together) {
      this.only.set(null);
      this.host.alone();
      // The other window had it until now.
      if (!this.loaded.peek()) await this.load();
    } else if (this.host.show('catalogue', 'workspace')) {
      // What runs in the Workspace runs in this window, so this one stays its own.
      batch(() => {
        this.only.set('workspace');
        this.applet.set('workspace');
      });
    } else toast(words.settings.apartLater);
  }

  /** The program that opened Appliance asks the person, so nothing is asked here. */
  openClassic(): void {
    const fail = this.failures.attempt(SETTINGS);
    let error = new Error(words.settings.classicStays);
    try {
      if (this.host.openClassic?.()) return;
    } catch (why) {
      error = why as Error;
    }
    fail(words.settings.classicFailed, error, { again: () => this.openClassic() });
  }

  /** Let Appliance itself be changed, or not any more. Every window opens again, as each has it or not from the start. */
  async askChanges(): Promise<void> {
    const on = !this.prefs.peek()!.changes;
    const { askChanges, askNoChanges } = words.settings;
    // As they are now: what starts with a yes is no surprise then.
    if (on) await this.findPlugins();
    const waiting = this.plugins.peek()?.filter((each) => each.on && each.problem === CODE_OFF) ?? [];
    const help = on
      ? askChanges.help(
          waiting.map(({ id }) => id),
          this.host.hasEdits?.() ?? false
        )
      : askNoChanges.help;
    ask(
      on ? askChanges.title : askNoChanges.title,
      help,
      { title: on ? words.settings.turnOn : words.settings.turnOff, destructive: on },
      async () => {
        if (!(await this.keep({ changes: on }))) return;
        this.reopen(on ? words.settings.changesLater : words.self.originalNextTime, true);
      }
    );
  }

  async load(): Promise<void> {
    const turn = ++this.loads;
    batch(() => {
      this.problem.set(null);
      this.loaded.set(false);
    });
    const fail = this.failures.attempt(AGENTS_PAGE, words.agents.settings);
    this.host.agentSettings().then(
      (settings) => this.settings.set(settings),
      () => fail(words.agents.settings, words.agents.settingsHelp)
    );
    try {
      const all = await this.host.list();
      if (turn !== this.loads) return;
      // Its board stays, for the Appliance on this computer.
      const known = all.filter((a) => a.name !== SELF || this.host.self);
      const found = known.map((a) => this.live(a));
      batch(() => {
        this.all.set(found);
        this.loaded.set(true);
        if (!found[0]) return;
        this.left.workspace = `appliance:${found[0].name}`;
        if (this.place.peek() === NEW) this.place.set(this.left.workspace);
      });
    } catch (error) {
      if (turn === this.loads) this.stopLoading(troubleOf(error as Error));
    }
  }
  /** Stop waiting for the projects. */
  stopLoading(why = CANCELLED): void {
    this.loads++;
    batch(() => {
      this.problem.set(why);
      this.loaded.set(true);
    });
  }

  /** The appliance in view. Tracked. */
  current(): Live | null {
    const place = this.place.get();
    return this.all.get().find((l) => `appliance:${l.name}` === place) ?? null;
  }
  private now(): Live | null {
    return this.all.peek().find((l) => `appliance:${l.name}` === this.place.peek()) ?? null;
  }

  private machine(name: string, power: Power): Machine {
    let machine = this.machines.get(name);
    if (!machine) {
      machine = {
        name,
        power: signal<Power | 'starting' | 'stopping'>(power),
        setup: watchClears(new Transcript()),
        error: signal<string | null>(null),
      };
      this.machines.set(name, machine);
    }
    return machine;
  }

  private live({ name, power, board, problem }: Appliance): Live {
    const machine = this.machine(machineOf(name, board), power);
    const home = homeOf(name, machine.name);
    const live: Live = {
      name,
      board: signal(board),
      problem: signal(problem ?? null),
      machine,
      shell: watchClears(new Transcript()),
      status: idle(),
      home,
      folder: signal(home),
      draft: signal(''),
      last: signal<string | null>(null),
      proposal: signal<Board | null>(null),
      sending: signal<Sending | null>(null),
      edits: signal<Edit[] | null>(null),
      sent: [],
      asked: signal<string | null>(null),
      trouble: signal<string | null>(null),
      runs: new Map(),
    };
    for (const block of board.blocks) runOf(live, block.id);
    live.shell.line(words.terminal.inside);
    return live;
  }

  go(place: string): void {
    if (place === this.place.peek()) return;
    const applet = appletOf(place) ?? this.applet.peek();
    const only = this.only.peek();
    if (only && applet !== only) return this.switchTo(applet);
    this.closeComments();
    this.shelf.heed();
    if (place === INSTALLED) void this.shelf.list();
    if ([BROWSE, INSTALLED].includes(this.place.peek())) this.list = this.place.peek();
    this.shelf.look(place.startsWith(ABOUT) ? place.slice(ABOUT.length) : null);
    if (place.startsWith(PLAYER)) void this.shelf.open(place.slice(PLAYER.length));
    if (place === AGENTS_PAGE || place === PLUGINS) {
      const from = this.place.peek();
      if (from !== AGENTS_PAGE && from !== PLUGINS) this.before = from;
      // One may have been put there by hand since.
      void this.findPlugins();
      if (place === AGENTS_PAGE) void this.findAgents();
    }
    batch(() => {
      this.draft.set('');
      this.applet.set(applet);
      this.place.set(place);
      if (place !== SETTINGS && place !== PLUGINS) this.left[applet] = place;
      this.enlarged.set(null);
      this.customizing.set(false);
      this.editing.set(null);
    });
  }

  /** The row of the sidebar for what is shown. An app's page is part of the list it was opened from. */
  row(): string {
    return this.rowOf(this.place.get());
  }
  private rowOf(place: string): string {
    return place.startsWith(ABOUT) ? this.list : place;
  }

  /** A row of the sidebar was chosen. One that says that something failed leads to the page that says what. */
  choose(row: string): void {
    const missed = this.failures.unseen(row).pop();
    batch(() => {
      // By way of the row, which is what the page then leads back to.
      this.go(row);
      if (missed) this.go(missed);
    });
  }

  /** From an app's page to where it was opened. */
  leaveApp(): void {
    this.go(this.list);
  }

  goBack(): void {
    this.go(this.before);
  }

  /** Make an appliance to build in. Returns what is wrong with the name, if anything. */
  async create(title: string, isolated: boolean): Promise<string | null> {
    const name = slug(title);
    if (!name) return words.project.needsName;
    if (name.length > 40) return words.project.longName;
    if ([SHARED, APPS, SELF].includes(name)) return words.project.ownName(name);
    if (this.all.peek().some((l) => l.name === name)) {
      return words.project.taken(name);
    }
    const board: Board = { ...newBoard(title.trim()), ...(isolated ? { isolation: 'vm' } : {}) };
    try {
      await this.host.save(name, board);
    } catch (error) {
      return words.project.notMade((error as Error).message);
    }
    const made = this.live({ name, power: 'missing', board });
    batch(() => {
      this.all.update((all) => [...all, made].sort((a, b) => a.name.localeCompare(b.name)));
      this.go(`appliance:${name}`);
    });
    // On a machine that is already up there is nothing to wait for.
    if (made.machine.power.peek() !== 'running') void this.start(made);
    return null;
  }

  async start(live: Live): Promise<void> {
    let from: Converts;
    try {
      from = await this.host.converts(live.name);
    } catch (error) {
      const why = (error as Error).message;
      live.machine.error.set(why);
      return tell(withWhy(words.project.startFailed(live.board.peek().name), why));
    }
    if (!from) return this.boot(live, from);
    ask(
      words.project.askConvert,
      words.project.askConvertHelp(from === 'running'),
      // Nothing is lost by adding tools, but a restart ends what is running.
      from === 'running'
        ? { title: words.project.convertRestart, destructive: true }
        : { title: words.project.convertStart, destructive: false },
      () => this.boot(live, from)
    );
  }
  private boot(live: Live, agreed: Converts): void {
    const { power } = live.machine;
    const before = power.peek();
    this.setPower(live, 'starting', 'running', async (sink) => {
      if (await this.host.start(live.name, sink, agreed)) return;
      // It changed while the question was open, so ask about how it is now.
      power.set(before);
      void this.start(live);
    });
  }

  /** The other appliances on the same machine. */
  sharing(live: Live): Live[] {
    return this.all.peek().filter((other) => other !== live && other.machine === live.machine);
  }

  shutDown(): void {
    const live = this.now();
    if (live?.machine.power.peek() !== 'running') return;
    const shared = live.machine.name === SHARED;
    const names = this.sharing(live).map((other) => other.board.peek().name);
    ask(
      shared ? words.project.askShutDownShared : words.project.askShutDown(live.board.peek().name),
      shared ? words.project.askShutDownSharedHelp([live.board.peek().name, ...names]) : words.project.askShutDownHelp,
      { title: words.project.shutDown, destructive: true },
      () => {
        for (const each of [live, ...this.sharing(live)]) for (const run of each.runs.values()) run.page.set(null);
        this.setPower(live, 'stopping', 'stopped', (sink) => this.host.shutDown(live.name, sink));
      }
    );
  }

  private setPower(
    { machine, board }: Live,
    during: 'starting' | 'stopping',
    after: Power,
    go: (sink: Sink) => void
  ): void {
    const before = machine.power.peek();
    if (before === 'starting' || before === 'stopping') return;
    machine.setup.clear();
    batch(() => {
      machine.error.set(null);
      machine.power.set(during);
    });
    const starts = during === 'starting';
    const { isReady, isShutDown, startFailed, stopFailed, noStart, noStop } = words.project;
    // Said of the one this was done to, also if there are others on its machine.
    const finish = (status: Status) => {
      if (status.is !== 'failed' && status.is !== 'done') return;
      const { name } = board.peek();
      if (status.is === 'done' && status.code === 0) {
        machine.power.set(after);
        return tell((starts ? isReady : isShutDown)(name));
      }
      const why = status.is === 'failed' ? status.why : starts ? noStart : noStop;
      batch(() => {
        machine.error.set(why);
        machine.power.set(before);
      });
      tell(withWhy((starts ? startFailed : stopFailed)(name), why));
    };
    go({ write: (text) => machine.setup.write(text), status: finish });
  }

  async forget(live: Live): Promise<void> {
    const fail = this.failures.attempt();
    try {
      await this.host.forget(live.name);
    } catch (error) {
      return fail(words.project.notRemoved(live.board.peek().name), error, { again: () => void this.forget(live) });
    }
    batch(() => {
      this.all.update((all) => all.filter((l) => l !== live));
      const next = this.all.peek()[0];
      this.go(next ? `appliance:${next.name}` : NEW);
    });
  }

  /** Change the board and save it. Nothing changes on screen unless it was saved. */
  edit(change: (board: Board) => void, live = this.now(), from?: Tried): Promise<boolean> {
    const fail = this.failures.attempt(from, words.window.notSaved);
    const work = async () => {
      if (!live) return false;
      // What is on screen is not what the file says: never save over it.
      if (live.problem.peek()) {
        fail(words.window.notSaved, words.board.problemSave);
        return false;
      }
      let next: Board;
      try {
        // On top of what another window saved, not over it.
        await this.catchUp(live);
        next = structuredClone(live.board.peek());
        change(next);
        setApart(next);
        await this.host.save(live.name, next);
      } catch (error) {
        fail(words.window.notSaved, error);
        return false;
      }
      this.show(live, next);
      return true;
    };
    return this.inTurn(work);
  }

  private show(live: Live, next: Board): void {
    for (const block of next.blocks) runOf(live, block.id);
    batch(() => {
      this.stopChanged(live, next);
      live.board.set(next);
    });
    for (const watcher of this.watchers) if (watcher.live === live) watcher.tell();
  }

  /** Stop what ran for blocks that `next` removes or sets up differently. */
  private stopChanged(live: Live, next: Board): void {
    for (const block of live.board.peek().blocks) {
      if (next.blocks.some((b) => b.id === block.id && b.kind === block.kind && b.source === block.source)) continue;
      live.runs.get(block.id)?.page.set(null);
      this.endBlock(live, block.id);
    }
  }

  async remove(id: string, title: string): Promise<void> {
    const live = this.now();
    const before = live?.board.peek();
    if (!live || !before || !(await this.edit((b) => removeItem(b, id), live))) return;
    toast(words.board.removed(title), {
      title: words.undo,
      run: () => void this.edit((b) => Object.assign(b, structuredClone(before)), live),
    });
  }

  /**
   * Run a command in the shell in view. `instead` is what the shell says for
   * one of our own, which is not kept as the last command. Resolves with its
   * exit code, or null if it was not run.
   */
  runInShell(live: Live, command: string, instead?: string): Promise<number | null> {
    const text = command.trim();
    if (!text || live.status.peek().is === 'running' || live.machine.power.peek() !== 'running') {
      return Promise.resolve(null);
    }
    batch(() => {
      this.shellShown.set(true);
      if (!instead) live.last.set(text);
    });
    live.shell.line(instead ?? `❯ ${text}`);
    return new Promise((resolve) =>
      this.host.shell(live.name, text, {
        write: (out) => live.shell.write(out),
        status: (status) => {
          live.status.set(status);
          if (status.is === 'done') resolve(status.code);
          else if (status.is === 'failed') {
            live.shell.line(status.why);
            resolve(null);
          }
        },
        folder: (path) => live.folder.set(path),
      })
    );
  }

  /** A toolbar button was pressed. */
  press(live: Live, action: Action): void {
    if (!action.confirm) return void this.runInShell(live, action.run);
    // What it does is not known here, only that its board says to ask first.
    ask(
      words.board.askRun(action.title),
      action.run,
      { title: words.board.run, destructive: true },
      () => void this.runInShell(live, action.run)
    );
  }

  /** Interrupt the shell in view. */
  stop(): void {
    const live = this.now();
    if (live?.status.peek().is === 'running') this.host.interrupt(live.name);
  }
  clear(): void {
    this.now()?.shell.clear();
  }

  startBlock(live: Live, block: Block): void {
    const run = live.runs.get(block.id);
    if (!run) return;
    const source = block.source.trim();
    if (block.kind === 'preview' && isAddress(source)) return void this.showPage(live, block, source);
    if (!runs(block.kind) || !source) return this.customize(block.id);
    if (live.machine.power.peek() !== 'running') return;
    run.out.clear();
    const mine = (run.last = { stopped: false });
    this.host.run(live.name, block.id, source, {
      write: (text) => run.out.write(text),
      status: (status) => {
        run.status.set(status);
        if (!mine.stopped) this.tellEnd(live, block, status);
      },
    });
  }
  /** Said of what ends by itself, or fails. Not of what a person stops, or what ends with its project. */
  private tellEnd(live: Live, { title, kind }: Block, status: Status): void {
    const state = commandState(status, kind === 'service');
    if (live.machine.power.peek() !== 'running') return;
    if (state === 'failed' || (state === 'done' && kind !== 'service'))
      tell(words.state.of(title, commandSays(status)));
  }

  /** Load a preview's page, with the comments made on it. */
  private async showPage(live: Live, block: Block, address: string): Promise<void> {
    const { id } = block;
    const run = live.runs.get(id)!;
    if (run.status.peek().is === 'running') return;
    run.status.set({ is: 'running' });
    const on = `block.${id}`;
    try {
      const asks: Asks = { unused: 0, closed: -Infinity };
      const comments: PageComments = installedApp(address)
        ? {
            point: (spot) => this.commentOnPage(live, id, { place: spot, source: address, asks }),
            // Where they are, for its marks, and no word of them.
            watch: (heard) =>
              this.watchNotes(live, `app.${id}`, (notes) => heard(notes.map((n) => ({ ...n, text: '' })))),
          }
        : {
            add: async (text, spot) => {
              const { notes } = live.board.peek();
              return notes.length < MOST && this.edit((b) => void addNote(b, on, text, spot), live);
            },
            watch: (heard) => this.watchNotes(live, on, heard),
          };
      // Comments on Appliance itself are typed in its own box.
      const url = await this.host.page(live.name, id, address, live.name === SELF ? undefined : comments);
      batch(() => {
        run.status.set({ is: 'idle' });
        run.page.set(url);
      });
    } catch (error) {
      const status = { is: 'failed', why: (error as Error).message } as const;
      run.status.set(status);
      this.tellEnd(live, block, status);
    }
  }
  private readonly watchers = new Set<{ live: Live; tell: () => void }>();
  private watchNotes(live: Live, on: string, heard: (notes: Note[]) => void): () => void {
    const tell = () => heard(live.board.peek().notes.filter((n) => n.on === on && n.spot));
    const watcher = { live, tell };
    this.watchers.add(watcher);
    tell();
    return () => void this.watchers.delete(watcher);
  }

  stopBlock(live: Live, id: string): void {
    live.runs.get(id)?.page.set(null);
    if (this.enlarged.peek() === id) this.enlarged.set(null);
    this.endBlock(live, id);
  }
  private endBlock(live: Live, id: string): void {
    const run = live.runs.get(id);
    if (run) run.last.stopped = true;
    this.host.stop(live.name, id);
  }

  customize(id: string | null): void {
    this.closeComments();
    batch(() => {
      this.editing.set(id);
      this.customizing.set(true);
    });
  }

  toggleShell(): void {
    this.shellShown.update((on) => !on);
  }

  toggleCustomize(): void {
    if (this.customizing.peek()) this.customizing.set(false);
    else this.customize(null);
  }

  // -------------------------------------------------------------------------
  // Comments: point at the UI, say what should change, and have it changed.

  closeComments(): void {
    this.pick(false);
    const { asks, box } = this.thread.peek() ?? {};
    if (asks) Object.assign(asks, { unused: asks.unused + 1, closed: performance.now() });
    if (box && box.draft.peek().trim() === box.keeps.peek()) box.draft.set('');
    batch(() => {
      this.thread.set(null);
      this.listing.set(false);
    });
  }

  /** Open a box, and close the one that is open. */
  open(thread: Omit<Thread, 'box'>): void {
    this.closeComments();
    this.thread.set({
      ...thread,
      box: { draft: thread.asks ? signal('') : this.draft, keeps: signal<string | null>(null) },
    });
  }

  /** What opens comments and is drawn now: the mark of each part, and the button for the list. */
  private readonly openers = new Map<string, Handle>();
  /** Call it while building what opens the comments of `part`, or the list. It is given what is returned. */
  opener(part: string): Handle {
    const handle = createHandle();
    this.openers.set(part, handle);
    onCleanup(() => void (this.openers.get(part) === handle && this.openers.delete(part)));
    return handle;
  }
  /** As the person is done with them: what opened them has the keyboard again. */
  leaveComments(): void {
    const [thread, listing] = [this.thread.peek(), this.listing.peek()];
    this.closeComments();
    if (!thread) return listing ? this.openers.get(LIST)?.focus() : undefined;
    // Where a pointer opened them the keyboard was elsewhere.
    const part = thread.at ? null : thread.part;
    // Without a comment there is no mark, and one that comes later is not to take it.
    const marked = !!part && !!this.now()?.board.peek().notes.some(isOn(part));
    if (marked) this.openers.get(part)?.focus();
  }

  /** Have the next press pick what to comment on, where there is no right click. */
  pick(on: boolean): void {
    if (on === this.picking.peek()) return;
    if (on) this.closeComments();
    this.picking.set(on);
    inspectPresses(
      on
        ? (path) => {
            // The way out still works.
            if (path.some((id) => /^(comments|window)\./.test(id))) return false;
            return this.comment(path);
          }
        : null
    );
  }

  /** Open the comments of what is at `path`. Returns whether it can have any. */
  comment(path: string[], at?: Thread['at']): boolean {
    // Changing things is building.
    if (!this.prefs.peek()?.workspace) return false;
    // The one that is open is being written in.
    if (this.thread.peek() && path.includes('comments.panel')) return false;
    const live = this.now();
    const self = live?.name === SELF && !!this.host.self;
    const part = live && !self && !live.problem.peek() ? partAt(path) : null;
    const place = this.place.peek().replace(/^appliance:.*/, this.customizing.peek() ? 'customize' : 'board');
    const spot = this.host.self ? spotAt(path, place) : null;
    if (!part && !spot) return false;
    this.open({ part, spot, about: part && (part !== 'shell' || !spot) ? 'part' : 'spot', at });
    return true;
  }

  /** An installed app's page was pointed at. It has no say in what is written, nor over what is open. */
  private commentOnPage(live: Live, id: string, its: { place: Spot; source: string; asks: Asks }): boolean {
    const { asks } = its;
    if (!this.prefs.peek()?.workspace || this.now() !== live) return false;
    if (this.thread.peek() || this.listing.peek() || this.customizing.peek()) return false;
    // It may ask without a person.
    if (asks.unused >= 3 || performance.now() - asks.closed < 2000) return false;
    this.open({ part: `app.${id}`, spot: null, about: 'part', ...its });
    return true;
  }

  /** The appliance that holds Appliance's own source, if it was made. Tracked. */
  self(): Live | null {
    return this.all.get().find((l) => l.name === SELF) ?? null;
  }
  /** Take in the one another window made, if it did. */
  private async findSelf(): Promise<Live | null> {
    const board = await this.host.changed(SELF);
    return board && this.addSelf(board);
  }
  private addSelf(board: Board): Live {
    const made = this.live({ name: SELF, power: 'missing', board });
    this.all.update((all) => [...all, made]);
    return made;
  }
  private async makeSelf(): Promise<Live | null> {
    const fail = this.failures.attempt();
    const there = this.all.peek().find((l) => l.name === SELF) ?? (await this.findSelf().catch(() => null));
    if (there) return there;
    const board = newBoard(words.self.name);
    addAction(board, words.self.check, 'npm install && npm run check');
    addBlock(board, words.self.note, 'note', words.self.noteText);
    try {
      await this.host.save(SELF, board);
    } catch (error) {
      fail(words.window.notSaved, error);
      return null;
    }
    return this.addSelf(board);
  }

  /** Returns whether it was kept, which closes it. The rules are at `Box`. */
  async addComment(live: Live | null, thread: Thread): Promise<boolean> {
    const { box, asks } = thread;
    const { draft } = box;
    const text = draft.peek().trim();
    if (!text || box.keeps.peek() !== null) return false;
    const from = this.failures.from();
    box.keeps.set(text);
    const to = await this.keepComment(live, thread, text, from);
    // That may take a while, and the person may be at something else by now.
    const open = this.thread.peek()?.box === box;
    const now = draft.peek().trim();
    if (to && open && (!now || now === text)) {
      draft.set('');
      this.leaveComments();
    }
    box.keeps.set(null);
    if (!to) {
      if (!open || now !== text) this.failures.lose(from, words.comments.notKept, words.comments.wrote(text));
      return false;
    }
    if (asks) asks.unused = 0;
    if (thread.about === 'spot' && this.now() !== to) {
      toast(words.self.kept, { title: words.open, run: () => this.go(`appliance:${SELF}`) });
    }
    return true;
  }
  /** Returns the project that has it now, or null. */
  private async keepComment(live: Live | null, thread: Thread, text: string, from: Tried): Promise<Live | null> {
    const { part, spot, about, place, source } = thread;
    const own = about === 'spot';
    const to = own ? await this.makeSelf() : live;
    if (!to) return null;
    const add = (b: Board) => {
      if (own) return void addNote(b, 'desktop', text, spot!);
      // Another window may have taken the card away, or had it show another app.
      if (place && cardOf(b, part!)?.source.trim() !== source) throw new Error(words.comments.cardChanged);
      addNote(b, part!, text, place);
    };
    return (await this.edit(add, to, from)) ? to : null;
  }
  async resolve(live: Live, id: string): Promise<void> {
    await this.edit((b) => void (b.notes = b.notes.filter((n) => n.id !== id)), live);
  }

  /** A person says that a comment on an installed app's page is theirs. */
  async claim(live: Live, note: Note): Promise<void> {
    await this.edit((b) => claimNote(b, note), live);
  }

  /** Read what there is, and have its code run or not. `again`: one to start anew. */
  async findPlugins(again?: string): Promise<void> {
    await this.followPlugins(await this.pluginsNow(), again);
  }
  private reading: Promise<unknown> = Promise.resolve();
  /** One after the other: an earlier one that ends late would put back what was there before. */
  private pluginsNow(): Promise<Installed[]> {
    const read = this.reading.then(() => this.readPlugins());
    this.reading = read.catch(() => undefined);
    return read;
  }
  /** Not part of the reading, nor to be waited for by what has to be said: a plugin may never be done with its start. */
  private async followPlugins(found: Installed[], again?: string): Promise<void> {
    if (!this.host.plugins.plain) await this.extensions.follow(found, again);
  }
  private async readPlugins(): Promise<Installed[]> {
    // This also runs by itself, which ends nothing else that failed there.
    const fail = this.failures.attempt(PLUGINS, words.plugins.cantRead);
    const { plugins } = this.host;
    const { picks } = this.extensions;
    let found: Installed[] = [];
    try {
      found = await plugins.list();
      const read = await plugins.picks();
      // The same ones would draw the lists anew, and take one away that a person is choosing from.
      if (!samePicks(read, picks.peek())) picks.set(read);
    } catch (error) {
      fail(words.plugins.cantRead, error, { again: () => void this.findPlugins() });
    }
    this.plugins.set(found);
    return found;
  }
  private async startPlugins(): Promise<void> {
    // A browser may not have them read, and would be told that they can’t be.
    if (this.host.remote) return;
    const suspects = await this.host.plugins.suspects().catch(() => []);
    await this.findPlugins();
    const crashed = suspects.length ? [words.plugins.turnedOff(suspects)] : [];
    // Each time: it may not have been this person who turned it on.
    if (this.host.asksChanges && this.host.plugins.code) {
      const settings = { title: words.plugins.openSettings, run: () => this.go(SETTINGS) };
      toast([...crashed, words.settings.changesAreOn].join('. '), settings);
    } else if (crashed.length) toast(crashed[0]);
  }
  private changing: Promise<unknown> = Promise.resolve();
  /** One after the other, too, as each is made to what the last one left. */
  private async changePlugins(change: () => Promise<void>): Promise<boolean> {
    const fail = this.failures.attempt(PLUGINS);
    const changed = this.changing.then(change).then(
      () => null,
      (error: Error) => error
    );
    this.changing = changed;
    const problem = await changed;
    // What is on screen is what there is, also when it did not work.
    const found = await this.pluginsNow();
    if (problem) {
      // The list shows what was chosen, so it is drawn anew though nothing changed.
      this.extensions.picks.update((picks) => ({ ...picks }));
      fail(words.window.notSaved, problem);
    }
    await this.followPlugins(found);
    return !problem;
  }
  addPlugin = (plugin: Plugin): Promise<boolean> => this.changePlugins(() => this.host.plugins.save(plugin));
  turnPlugin = (id: string, on: boolean): Promise<boolean> => this.changePlugins(() => this.host.plugins.turn(id, on));
  pickPart = (part: Part, id: string): Promise<boolean> =>
    this.changePlugins(async () => {
      const { plugins } = this.host;
      // What is saved, as what is on screen may be from before the last choice.
      await plugins.savePicks({ ...(await plugins.picks()), [part]: id });
    });
  removePlugin(id: string, name: string): void {
    ask(
      words.plugins.askRemove(name),
      words.plugins.askRemoveHelp,
      { title: words.remove, destructive: true },
      () => void this.changePlugins(() => this.host.plugins.remove(id))
    );
  }

  /** What plugins are given of this. */
  private reach(): Reach {
    const { plugins } = this.host;
    const view = (live: Live): View => {
      const { name, toolbar, blocks } = live.board.get();
      return {
        name: live.name,
        title: name,
        running: live.machine.power.get() === 'running',
        buttons: toolbar.map(({ id, title, run }) => ({ id, title, run })),
        blocks: blocks.map(({ id, title, kind, source }) => ({ id, title, kind, source })),
      };
    };
    return {
      load: (plugin) => plugins.load(plugin),
      read: (id) => plugins.readKept(id),
      write: (id, text) => plugins.writeKept(id, text),
      appliances: () => this.all.get().map(view),
      current: () => {
        const live = this.current();
        return live && view(live);
      },
      places: () => this.rows.get().map((row) => ({ ...row, here: row.key === this.place.get() })),
      open: (place) => this.go(this.all.peek().some((l) => l.name === place) ? `appliance:${place}` : place),
      press: (button) => {
        const live = this.now();
        const action = live?.board.peek().toolbar.find((a) => a.id === button);
        if (live && action) this.press(live, action);
      },
      run: (command) => {
        const live = this.now();
        return live ? this.runInShell(live, command) : Promise.resolve(null);
      },
      toast: (message) => toast(message),
      fail: (title, error) => this.failures.attempt()(title, error),
    };
  }

  async findAgents(): Promise<void> {
    this.agents.set(await this.host.agents());
  }

  async saveSettings(change: Partial<AgentSettings>): Promise<void> {
    const next = { ...this.settings.peek(), ...change };
    const fail = this.failures.attempt();
    try {
      await this.host.saveAgentSettings(next);
      this.settings.set(next);
    } catch (error) {
      fail(words.window.notSaved, error, { again: () => void this.saveSettings(change) });
    }
  }

  /** Returns what went wrong, if anything. */
  async connect(id: AgentId, key: string): Promise<string | null> {
    try {
      await this.host.connect(id, key);
      await this.findAgents();
      return null;
    } catch (error) {
      return (error as Error).message;
    }
  }

  disconnect(id: AgentId): void {
    const { name } = AGENTS.find((a) => a.id === id)!;
    ask(
      words.agents.askRemove(name),
      words.agents.askRemoveHelp(name),
      { title: words.remove, destructive: true },
      () => {
        const fail = this.failures.attempt();
        this.host
          .disconnect(id)
          .then(() => this.findAgents())
          .catch((error: Error) => fail(words.agents.notRemoved(name), error, { again: () => this.disconnect(id) }));
      }
    );
  }

  /** The comments that Send gives to an agent. Tracked. */
  ready({ name, board }: Live): Note[] {
    const notes = toSend(board.get());
    return name === SELF ? notes.filter((n) => n.on === 'desktop') : notes;
  }

  /**
   * Give the comments to the agent that was chosen, and look at what it leaves. Those on
   * Appliance itself are shown first: `shown` is what the person has read.
   */
  async send(live: Live, shown?: Sending): Promise<void> {
    const board = live.board.peek();
    const { use, picks } = shown ? { use: shown.use, picks: { [shown.use]: shown.pick } } : this.settings.peek();
    const notes = shown?.notes ?? this.ready(live);
    if (notes.length === 0 || live.asked.peek()) return;
    // It would go to the agent as any project, and nobody would be shown the change.
    if (live.name === SELF && !this.host.self) return;
    const fail = this.failures.attempt(`appliance:${live.name}`);
    const again = () => void this.send(live);
    const instead = { title: words.comments.agents, run: () => this.go(AGENTS_PAGE) };
    const trouble = (why: string, ways: Ways, title = words.agents.notSent, error: unknown = why) => {
      live.trouble.set(why);
      // The list shows it, if it is still open.
      if (this.now() !== live || !this.listing.peek()) fail(title, error, ways);
    };
    const kind = this.kinds.peek().find((a) => a.id === use);
    // Never another one in its place: they differ in what they may do.
    if (!kind) return trouble(words.agents.gone, { instead });
    const { name, inside, pick, run } = kind;
    if (inside && live.status.peek().is === 'running') return trouble(words.agents.busy, { again });
    if (pick && !picks[use]) return trouble(words.agents.pickFirst(pick, name), { instead });
    const own = live.name === SELF ? this.host.self : undefined;
    const said = { ...board, notes };
    const reach = inside ? undefined : this.host.reach(live.name);
    const text = shown?.text ?? (own ? selfBrief(said, own.named, reach) : brief(said, reach));
    live.trouble.set(null);
    // Its plugin may have been changed while that was read.
    if (shown && shown.run !== run) {
      toast(words.agents.changed);
      return live.sending.set({ ...shown, run });
    }
    if (own && !shown) {
      this.closeComments();
      this.customizing.set(false);
      return live.sending.set({ use, pick: picks[use] ?? '', text, notes, run });
    }
    live.sending.set(null);
    live.asked.set(name);
    try {
      if (own) await own.prepare(live.name);
      else await this.host.remove(live.name, PROPOSAL);
      let done: Promise<unknown>;
      if (inside) {
        await this.host.write(live.name, FEEDBACK, text);
        const command = run ? commandFor(run, TASK) : await this.host.prepare(live.name, use, TASK);
        done = this.runInShell(live, command, `❯ ${name}: ${TASK}`).then((code) => {
          if (code !== 0) throw new Error(code === null ? words.agents.notStarted : words.agents.terminalSays);
        });
      } else {
        const title = words.agents.comments(own ? words.self.name : board.name);
        ({ done } = await this.host.handOff(live.name, use, picks[use] ?? '', title, text));
        toast(words.agents.has(name));
      }
      live.sent = notes;
      live.proposal.set(null);
      live.edits.set(null);
      await done;
    } catch (error) {
      const all = await this.host.agents().catch(() => []);
      live.asked.set(null);
      // Until it is connected, it would say the same again.
      const ways = all.some(({ id, ready }) => id === use && !ready)
        ? { instead, next: words.agents.connectFirst }
        : { again };
      return trouble(words.agents.unfinished(name, (error as Error).message), ways, words.agents.notDone(name), error);
    }
    live.asked.set(null);
    await this.checkProposal(live);
  }

  /** See whether an agent left a new board. */
  async checkProposal(live: Live): Promise<void> {
    if (live.machine.power.peek() !== 'running') return toast(words.project.startFirst);
    if (live.name === SELF && this.host.self) return this.checkEdits(live);
    const fail = this.failures.attempt(`appliance:${live.name}`);
    try {
      const text = await this.host.read(live.name, PROPOSAL);
      if (text === null) return toast(words.comments.noBoard);
      const { name, toolbar, blocks } = parseBoard(text);
      live.proposal.set({ ...newBoard(name), toolbar, blocks });
      if (this.now() === live) {
        this.closeComments();
        this.listing.set(true);
      } else toast(words.comments.newBoard(live.board.peek().name));
    } catch (error) {
      fail(words.comments.badBoard, error, { next: words.comments.badBoardNext });
    }
  }

  private async checkEdits(live: Live): Promise<void> {
    const fail = this.failures.attempt(`appliance:${live.name}`);
    try {
      const edits = await this.host.self!.changes(live.name);
      if (!edits.length) return toast(words.self.nothing);
      live.edits.set(edits);
      if (this.now() === live) {
        this.closeComments();
        this.customizing.set(false);
      } else toast(words.self.toRead, { title: words.open, run: () => this.go(`appliance:${SELF}`) });
    } catch (error) {
      fail(words.self.cantRead, error, { again: () => void this.checkEdits(live) });
    }
  }

  /** Run Appliance with the edits that were read. Returns what is wrong with them, if anything. */
  async useEdits(live: Live): Promise<string | null> {
    const edits = live.edits.peek();
    if (!edits) return null;
    try {
      await this.host.self!.use!(edits);
    } catch (error) {
      return words.self.notUsed((error as Error).message);
    }
    await this.edit((b) => void (b.notes = b.notes.filter((n) => !live.sent.some((one) => sameNote(one, n)))), live);
    live.edits.set(null);
    this.reopen(words.self.nextTime);
    return null;
  }

  async dropEdits(live: Live): Promise<void> {
    const fail = this.failures.attempt();
    live.edits.set(null);
    await this.host
      .self!.discard(live.name)
      .catch((error: Error) => fail(words.self.notDiscarded, error, { again: () => void this.dropEdits(live) }));
  }

  restoreSelf(): void {
    ask(words.self.askOriginal, words.self.askOriginalHelp, { title: words.self.doOriginal, destructive: true }, () => {
      const fail = this.failures.attempt();
      void this.host
        .self!.restore()
        .then(() => this.reopen(words.self.originalNextTime))
        .catch((error: Error) => fail(words.self.notUndone, error, { again: () => this.restoreSelf() }));
    });
  }

  /** What it started ends with the window. */
  close(): void {
    this.stopGreeting();
    this.stopNewer();
    this.extensions.close();
    this.host.close();
  }

  private reopen(otherwise: string, every = false): void {
    if (!this.host.reopen(this.only.peek(), every)) toast(otherwise);
  }

  /** Use the board an agent wrote. Its policy and the newer comments stay ours. */
  async useProposal(live: Live): Promise<void> {
    const next = live.proposal.peek();
    const before = live.board.peek();
    if (!next) return;
    const used = await this.edit((b) => {
      const { name, toolbar, blocks } = structuredClone(next);
      const has = (on: string) =>
        !on.includes('.') ||
        [...toolbar.map((a) => `run.${a.id}`), ...blocks.flatMap((c) => partsOf(c.id))].includes(on);
      const stays = (n: Note) => !live.sent.some((one) => sameNote(one, n)) && has(n.on);
      Object.assign(b, { name, toolbar, blocks, notes: b.notes.filter(stays) });
    }, live);
    if (!used) return;
    this.listing.set(false);
    await this.dropProposal(live);
    toast(words.comments.inUse, {
      title: words.undo,
      run: () => void this.edit((b) => Object.assign(b, structuredClone(before)), live),
    });
  }

  async dropProposal(live: Live): Promise<void> {
    live.proposal.set(null);
    await this.host.remove(live.name, PROPOSAL).catch(() => undefined);
  }

  /** Keep the last command as a toolbar button. */
  async pin(): Promise<void> {
    const live = this.now();
    const command = live?.last.peek();
    if (!live || !command) return;
    const title = titleFor(command);
    let id = '';
    if (!(await this.edit((b) => (id = addAction(b, title, command)), live))) return;
    toast(words.board.pinned(title), {
      title: words.board.rename,
      run: () => {
        this.go(`appliance:${live.name}`);
        this.customize(id);
      },
    });
  }
}

/**
 * What a block has run so far. Signals die with the view that makes them, so
 * this is made when the block is.
 */
function runOf(live: Live, id: string): Run {
  let run = live.runs.get(id);
  if (!run) {
    run = {
      out: watchClears(new Transcript()),
      status: idle(),
      page: signal<string | null>(null),
      last: { stopped: false },
    };
    live.runs.set(id, run);
  }
  return run;
}
