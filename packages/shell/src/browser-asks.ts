/**
 * Who asks the person when a browser wants something: a window with the Catalogue, as the server has none. Like
 * browser-use.ts, the program that opens the windows always uses the original of this.
 */

import type { Duplex } from 'node:stream';
import type { Applet } from './applets.ts';
import type { Keeper } from './serve/main.ts';
import { talkOver, type Talk } from './talk.ts';

/** What a window can be asked. */
export type Shows = Pick<Keeper, 'yes' | 'tell'>;
/** What a window can ask. */
export type Keeps = {
  /** It is there, and can ask the person. */
  ready(): void;
};

/** A new window has so long to be there, in milliseconds. */
const THERE_WITHIN = 20_000;

export class BrowserAsks {
  private readonly open: () => void;
  private readonly within: number;
  private readonly windows = new Map<Talk<Keeps, Shows>, { of: () => Applet | null; isReady: boolean }>();
  private readonly waiting = new Set<() => void>();

  /** `open` opens the Catalogue's window. */
  constructor(open: () => void, within = THERE_WITHIN) {
    this.open = open;
    this.within = within;
  }

  /** A window was opened. `of` is what it is for now, or null for all. */
  add(pipe: Duplex, of: () => Applet | null): void {
    const its = { of, isReady: false };
    const talk = talkOver<Keeps, Shows>(pipe, {
      ready: () => {
        its.isReady = true;
        for (const look of this.waiting) look();
      },
    });
    this.windows.set(talk, its);
    pipe.on('close', () => this.windows.delete(talk));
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

  readonly yes = async (question: Parameters<Shows['yes']>[0], over?: AbortSignal): Promise<boolean> =>
    (await this.find(over)).ask('yes', question, over);
  readonly tell = async (browser: Parameters<Shows['tell']>[0]): Promise<void> =>
    (await this.find()).ask('tell', browser);
}
