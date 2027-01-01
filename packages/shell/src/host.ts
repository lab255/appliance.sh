import type { AgentId, AgentSettings, AgentState } from './agents.ts';
import type { Applet, Prefs } from './applets.ts';
import type { Connection } from './connection.ts';
import type { Edit } from './diff.ts';
import type { Start } from './extend.ts';
import type { Board, Note, Spot } from './model.ts';
import type { Installed, Picks, Plugin } from './plugins.ts';
import type { Store } from './shelf.ts';

/** This computer can't do it at all, whatever is tried. */
export class Unavailable extends Error {}

/** What came is not from whom it should be, or is older than what was seen before. It was not used. */
export class Unverified extends Error {}
/** Nothing came. */
export class Unreachable extends Error {}

/** What is there now is not what was looked at, so it was not installed. */
export class Changed extends Error {
  readonly code = 'changed';
}

/** Only somebody at the computer itself can do it, in Appliance. The message says why. */
export class AtComputer extends Error {}

/** Why something can't be shown. `why`: what the program that was asked said. */
export interface Trouble {
  is: 'failed' | 'unverified' | 'unreachable' | 'unavailable' | 'computer' | 'cancelled';
  why: string;
}
export const troubleOf = (error: Error): Trouble => ({
  is:
    error instanceof Unavailable
      ? 'unavailable'
      : error instanceof Unverified
        ? 'unverified'
        : error instanceof Unreachable
          ? 'unreachable'
          : error instanceof AtComputer
            ? 'computer'
            : 'failed',
  why: error.message,
});
/** The person did not want to wait for it. */
export const CANCELLED: Trouble = { is: 'cancelled', why: '' };

/** What became of a command. A negative code is a command that was stopped. */
export type Status = { is: 'idle' } | { is: 'running' } | { is: 'done'; code: number } | { is: 'failed'; why: string };

/** Where a command's output and status go. */
export interface Sink {
  write(text: string): void;
  status(status: Status): void;
  /** The shell's folder, after each command. */
  folder?(path: string): void;
}

/** The machine appliances share, unless their isolation policy asks for their own. */
export const SHARED = 'appliance';

/** The machine installed apps run on. It is made without us, so its name is taken. */
export const APPS = 'appliance-runtime';

export { SELF } from './applets.ts';

/** Where an appliance's own files are on its machine. */
export const homeOf = (name: string, machine: string) =>
  `/persist/workspace${machine === SHARED ? `/appliances/${name}` : ''}`;

export const machineOf = (name: string, board: Board) => (board.isolation === 'vm' ? name : SHARED);

/** `missing`: it has a board, but its machine was never set up. */
export type Power = 'running' | 'stopped' | 'missing';
/** The state of a machine that starting would change for good, or null if it would not. */
export type Converts = null | 'stopped' | 'running';

export interface Appliance {
  name: string;
  /** Of its machine, which others may share. */
  power: Power;
  board: Board;
  /** Why the board could not be read. `board` is then a blank stand-in. */
  problem?: string;
  /** Nothing was kept of it yet: a machine to build in that was not made here. `board` is a blank one. */
  unkept?: true;
}

/** The comments on one page: what its script may see and do. It has one of the first two. */
export interface PageComments {
  /** For a project's own page, which has a box to write in. Returns whether it was kept. */
  add?(text: string, spot: Spot): Promise<boolean>;
  /** For an installed app's: open Appliance's own box for that place. Returns whether it did. */
  point?(spot: Spot): boolean;
  /** Hear of them now and whenever they change. Returns how to stop. */
  watch(heard: (notes: Note[]) => void): () => void;
}

/**
 * Hears which server a page wanted in a frame, and was not given: another one of this computer. `document`
 * is the path of the page. With `null` that one is loaded now, and what was said of it before is over.
 */
export type Framed = (document: string, server: string | null) => void;

/**
 * Appliance's own source. An agent changes a copy of it in the appliance
 * `SELF`. As Appliance runs with all you can do on this computer, a change is
 * read by a person before any of it runs here.
 *
 * An installed app has this too, without `use`: people can comment on it, and read
 * what an agent made of that. None of it runs there.
 */
export interface Self {
  /** What is running is an edited copy. */
  readonly edited: boolean;
  /** What a part of the window is called in its source: see `ownNames`. */
  named(id: string): string;
  /** Put the source in the appliance, or leave what an agent did there before. */
  prepare(name: string): Promise<void>;
  /** How the source there differs from what is running. */
  changes(name: string): Promise<Edit[]>;
  /** Put it back as what is running. */
  discard(name: string): Promise<void>;
  /** Run with exactly these edits from the next start on. Refuses what does not start. Without it they are only read. */
  use?(edits: Edit[]): Promise<void>;
  /** Run the original from the next start on. */
  restore(): Promise<void>;
}

/** What was added to Appliance on this computer. */
export interface Plugins {
  /** One may have code. Without it a plugin only adds buttons, cards and agents. */
  readonly code: boolean;
  /** Asked to open without their code. */
  readonly plain: boolean;
  list(): Promise<Installed[]>;
  save(plugin: Plugin): Promise<void>;
  turn(id: string, on: boolean): Promise<void>;
  remove(id: string): Promise<void>;
  picks(): Promise<Picks>;
  savePicks(picks: Picks): Promise<void>;
  /** Turn off those whose code ended Appliance last time, and return which. */
  suspects(): Promise<string[]>;
  /** Run a plugin's code, up to the function that starts it. */
  load(plugin: Plugin): Promise<Start>;
  /** What a plugin keeps. */
  readKept(id: string): Promise<string | null>;
  writeKept(id: string, text: string): Promise<void>;
  /** Read the plugin in a folder of this computer. Without it there are no folders here. */
  open?(folder: string): Promise<Plugin>;
  /** The folder of one that was added. */
  where?(id: string): string;
}

export interface Newer {
  /** The version that can be downloaded, or null. */
  version(): string | null;
  /** Look now. Returns whether there was an answer: without one, nobody knows whether there is a newer version. */
  look(): Promise<boolean>;
  /** Hear when the version changes. Returns how to stop. */
  onChange(callback: () => void): () => void;
  /** Open the page to download it from, in the person's browser. */
  openPage(): void;
}

/** An Appliance that was installed: what it is called, and which it is. */
export interface Release {
  name: string;
  version: string;
}

/**
 * What the shell can reach. The desktop and the web differ only here.
 *
 * Commands always run inside the named appliance, never on this computer:
 * there is deliberately no method that would do otherwise. What is started
 * here is a program that runs agents, by `handOff`, and Appliance's own next
 * version, by `self`, once a person has read it.
 */
export interface Host {
  /** Set when nothing here is real, to be shown for as long as it is so. */
  readonly notice?: string;
  /** Everything it needs came with it, so what is missing can only come back by installing it again. */
  readonly packaged?: boolean;
  /**
   * Set in a browser: all is asked of Appliance over this, and it is asked only for what a
   * browser may have done. An app opens in a tab of its own.
   */
  readonly remote?: Connection;
  /** For Settings to say. There is none for a checkout, or sample data. */
  readonly release?: Release;
  /** Whether there is a newer version. Only for an app that is on the page it is downloaded from. */
  readonly newer?: Newer;
  /** This window is for one applet only. */
  readonly only: Applet | null;
  prefs(): Promise<Prefs>;
  /** Only what a person changed: another window, or another Appliance, may have changed the rest since. */
  savePrefs(change: Partial<Prefs>): Promise<void>;
  /** Open an applet's own window beside this one, which is for `self` from now on. */
  show(applet: Applet, self: Applet): boolean;
  /** Close the other windows, as this one has both applets now. */
  alone(): void;
  /** Start this window again now, which is for `self`, or `every` window. Returns whether it can. */
  reopen(self: Applet | null, every?: boolean): boolean;
  /**
   * Ask for Appliance Classic, the earlier desktop, where the app has it too. The question is asked by
   * the program that opened Appliance, which closes this window on a yes. Returns whether it is there to ask.
   */
  readonly openClassic?: () => boolean;
  /** People choose in Settings whether Appliance itself can be changed. */
  readonly asksChanges?: boolean;
  /** An edited copy of Appliance is there, which runs once that is allowed. */
  hasEdits?(): boolean;
  /** Gets and runs finished appliances. */
  readonly store: Store;
  list(): Promise<Appliance[]>;
  /**
   * Whether starting it would turn a machine made for something else, like
   * deploys, into one to build on too. That can't be undone, so ask first.
   */
  converts(name: string): Promise<Converts>;
  /**
   * Boot the appliance's machine, making it first if it does not exist.
   * `agreed` is what `converts` said when the person agreed. Returns false, with
   * nothing done, if by now it says something they did not agree to.
   */
  start(name: string, sink: Sink, agreed: Converts): Promise<boolean>;
  /** Shut its machine down, and with it every appliance on that machine. */
  shutDown(name: string, sink: Sink): void;
  /** Its board as it is kept now, or null if there is none. */
  board(name: string): Promise<Board | null>;
  /**
   * The only way to write a board. `make` is given what is kept at that moment, or null if there is none,
   * and says what is to be kept instead, or null to leave it. No other window writes in between.
   */
  change(name: string, make: (now: Board | null) => Board | null): Promise<void>;
  /** Take an appliance that was never finished off the list, if `may` says so of what is kept now. Returns whether it is off. */
  forget(name: string, may?: (now: Board) => boolean): Promise<boolean>;
  /** Run in the appliance's own shell, which keeps its folder and variables. */
  shell(name: string, command: string, sink: Sink): void;
  /** Interrupt the shell's command. Asking again ends the shell. */
  interrupt(name: string): void;
  /** Run on its own, for a block. */
  run(name: string, block: string, command: string, sink: Sink): void;
  stop(name: string, block: string): void;
  /**
   * Have a preview's page ready to be shown, and return where. A local
   * address is a server inside the appliance, never one of this computer's.
   * Without `comments` the page is as it came.
   */
  page(name: string, block: string, address: string, comments?: PageComments, framed?: Framed): Promise<string>;
  /**
   * Where the pages of this project, or of this installed app, keep their cookies and all else: an id of a store
   * in the web view. Asked each time that one is shown. Null if they have none of their own, as where the system
   * has no such stores.
   */
  pageStore?(whose: { project: string } | { app: string }): Promise<string | null>;
  /** As Appliance starts: what is left of the pages of projects and apps that are gone is removed. */
  tidyPages?(): Promise<void>;
  /** Write a text file in the appliance, at a path in its folder. */
  write(name: string, path: string, text: string): Promise<void>;
  /** Read one, or null if there is none. */
  read(name: string, path: string): Promise<string | null>;
  remove(name: string, path: string): Promise<void>;
  readonly plugins: Plugins;
  /** Appliance's own agents, and how each stands now. */
  agents(): Promise<AgentState[]>;
  agentSettings(): Promise<AgentSettings>;
  saveAgentSettings(settings: AgentSettings): Promise<void>;
  /** Keep an agent's key on this computer. Appliances use it without seeing it. */
  connect(agent: AgentId, key: string): Promise<void>;
  disconnect(agent: AgentId): Promise<void>;
  /** The command that has an agent inside the appliance do `task`, in its shell. */
  prepare(name: string, agent: AgentId, task: string): Promise<string>;
  /** How a program on this computer runs a command in the appliance's folder. */
  reach(name: string): string;
  /** Give the task to a program on this computer. `done` is when its agent finished. */
  handOff(name: string, agent: AgentId, pick: string, title: string, task: string): Promise<{ done: Promise<void> }>;
  /** Without it, Appliance itself can't be commented on from here. */
  readonly self?: Self;
  /** End everything this host started. Appliances keep running. */
  close(): void;
}
