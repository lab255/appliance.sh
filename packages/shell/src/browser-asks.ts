/**
 * Who asks the person when a browser wants something: a window with the Catalogue, as the server has none. Like
 * browser-use.ts, the program that opens the windows always uses the original of this.
 */

import type { Duplex } from 'node:stream';
import type { Applet } from './applets.ts';
import type { Problem, Use } from './browser-use.ts';
import type { Its, Keeper } from './serve/main.ts';
import { talkOver, type Talk } from './talk.ts';

/** How the server for browsers is, for every window. */
export interface State {
  /** The person turned it on. */
  on: boolean;
  /** It is off by itself: the `appliance` command is too old for it. */
  isTooOld: boolean;
  use: Use;
  guests: Its[];
  problems: Problem[];
}
/** What a window can be asked. */
export type Shows = Pick<Keeper, 'yes' | 'tell'> & {
  /** From the start, and each time that something is not as it was. */
  now(state: State): void;
};
/** What a window can ask. */
export type Keeps = {
  /** It is there, and can ask the person. */
  ready(): void;
  /** The person turns it on or off. */
  choose(on: boolean): void;
  /** For a browser to begin at, or null if it is not sure that Appliance answers there. */
  address(): Promise<string | null>;
  /** Nothing was opened with it. */
  takeBack(address: string): void;
  /** Send one browser away, or all of them without a code. */
  end(code: string | null): void;
};
/** Who does what a window asks. */
export type Does = Omit<Keeps, 'ready'> & { state(): State };

/** A new window has so long to be there, in milliseconds. */
const THERE_WITHIN = 20_000;

export class BrowserAsks {
  private readonly open: () => void;
  private readonly does: () => Does;
  private readonly within: number;
  private readonly windows = new Map<Talk<Keeps, Shows>, { of: () => Applet | null; isReady: boolean }>();
  private readonly waiting = new Set<() => void>();

  /** `open` opens the Catalogue's window. */
  constructor(open: () => void, does: () => Does, within = THERE_WITHIN) {
    this.open = open;
    this.does = does;
    this.within = within;
  }

  /** A window was opened. `of` is what it is for now, or null for all. */
  add(pipe: Duplex, of: () => Applet | null): void {
    const its = { of, isReady: false };
    const talk = talkOver<Keeps, Shows>(pipe, {
      ready: () => {
        its.isReady = true;
        this.show(talk);
        for (const look of this.waiting) look();
      },
      choose: (on) => this.does().choose(on),
      address: () => this.does().address(),
      takeBack: (address) => this.does().takeBack(address),
      end: (code) => this.does().end(code),
    });
    this.windows.set(talk, its);
    pipe.on('close', () => this.windows.delete(talk));
  }

  /** Something is not as it was. */
  changed(): void {
    for (const [talk, { isReady }] of this.windows) if (isReady) this.show(talk);
  }
  private show(talk: Talk<Keeps, Shows>): void {
    void talk.ask('now', this.does().state()).catch(() => undefined);
  }

  private get catalogue() {
    return [...this.windows].filter(([, { of }]) => of() !== 'workspace');
  }
  private get ready(): Talk<Keeps, Shows> | undefined {
    return this.catalogue.find(([, { isReady }]) => isReady)?.[0];
  }
  private find(over?: AbortSignal): Promise<Talk<Keeps, Shows>> {
    if (over?.aborted) return Promise.reject(new Error('it is over'));
    if (this.ready) return Promise.resolve(this.ready);
    return new Promise((found, failed) => {
      const end = (which?: Talk<Keeps, Shows>) => {
        clearTimeout(timer);
        this.waiting.delete(look);
        over?.removeEventListener('abort', stop);
        if (which) found(which);
        else failed(new Error('no window is there to ask in'));
      };
      const look = () => this.ready && end(this.ready);
      const stop = () => end();
      const timer = setTimeout(stop, this.within);
      this.waiting.add(look);
      over?.addEventListener('abort', stop);
      if (!this.catalogue.length) this.open();
    });
  }

  readonly yes = async (question: Parameters<Shows['yes']>[0], over?: AbortSignal): Promise<boolean | 'early'> =>
    (await this.find(over)).ask('yes', question, over);
  readonly tell = async (browser: Parameters<Shows['tell']>[0]): Promise<void> =>
    (await this.find()).ask('tell', browser);
}
