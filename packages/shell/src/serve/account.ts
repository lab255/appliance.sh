/**
 * Who this computer is signed in as. A browser is let in for that one sign-in: when it is over, so is all that it had,
 * also if the same person signs in again.
 */

import { Unsure } from '../host.ts';

/** Who it is, by the name that the account site has for them, and which sign-in. */
export interface Who {
  subject: string;
  signIn: string;
}

/** While a browser is let in this is looked at so often, in milliseconds. */
export const EVERY = 60_000;
/** After so many of those without an answer it counts as signed out. */
export const SILENCES = 5;

const nameOf = (who: Who | null) => JSON.stringify(who && [who.subject, who.signIn]);

export class Account {
  private readonly look: () => Promise<Who | null>;
  /** The last answer. */
  private known?: string;
  private running: Promise<unknown> = Promise.resolve();
  private next?: Promise<Who | null>;
  private timer?: NodeJS.Timeout;
  private silent = 0;
  /** The sign-in that was there is not any more. This is said before whoever reads hears of it. */
  over = () => {};
  /** The command is too old to say which sign-in it is. It may be another as well as the same one, each time. */
  unsure = () => {};

  /** `look` asks the command. It has to end. */
  constructor(look: () => Promise<Who | null>) {
    this.look = look;
  }

  /** Who it is now. There is one request at a time. One that is on its way can be from before, so it does not do. */
  read(): Promise<Who | null> {
    return (this.next ??= this.running.then(() => {
      this.next = undefined;
      const now = this.ask();
      this.running = now.catch(() => undefined);
      return now;
    }));
  }
  private async ask(): Promise<Who | null> {
    const who = await this.look().catch((error) => {
      if (error instanceof Unsure) this.end(this.unsure);
      throw error;
    });
    const before = this.known;
    this.known = nameOf(who);
    this.silent = 0;
    if (before !== undefined && before !== this.known) this.over();
    return who;
  }

  /** Nobody can say that it is still signed in as it was. */
  private end(say: () => void): void {
    this.silent = 0;
    this.known = undefined;
    say();
  }

  /** Look now and then, for as long as somebody is let in. */
  watch(isNeeded: () => boolean): void {
    this.timer ??= setTimeout(() => {
      this.timer = undefined;
      if (!isNeeded()) return void (this.silent = 0);
      this.watch(isNeeded);
      this.read().catch(() => {
        // One says nothing.
        if (++this.silent < SILENCES) return;
        this.end(this.over);
      });
    }, EVERY).unref();
  }
}
