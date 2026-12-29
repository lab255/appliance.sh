/** What did not work, on the page where it was done. No views here. */

import { signal } from 'aluminium';

export interface Failure {
  /** What did not happen. */
  title: string;
  /** The reason, as a sentence. */
  why: string;
  /** All that the program said, if that is more. */
  said?: string;
  again?: () => void;
}
/** `error`: what was thrown, or the reason in our own words. */
export type Fail = (title: string, error: unknown, again?: () => void) => void;

/** The last one of each page. It stays until it is closed, or until something is done there again. */
export class Failures {
  private readonly all = signal<ReadonlyMap<string, Failure>>(new Map());
  private readonly here: () => string;
  /** `here`: the page that is shown. */
  constructor(here: () => string) {
    this.here = here;
  }

  /** Tracked. */
  at(place: string): Failure | undefined {
    return this.all.get().get(place);
  }

  /**
   * Something is tried. What it returns is for when that fails, wherever the person is by then.
   * `only`: this one is cleared and no other, for what is saved along the way.
   */
  attempt(place = this.here(), only?: string): Fail {
    if (!only || this.all.peek().get(place)?.title === only) this.clear(place);
    return (title, error, again) =>
      this.all.update((all) => {
        const said = (error instanceof Error ? error.message : String(error)).trim();
        const [first] = said.split('\n');
        return new Map(all).set(place, { title, why: sentence(first), ...(said !== first && { said }), again });
      });
  }

  clear(place: string): void {
    if (!this.all.peek().has(place)) return;
    this.all.update((all) => new Map([...all].filter(([at]) => at !== place)));
  }
}

/** Reasons are written to follow a colon. A first word that may be a name, of a file or a server, stays as it is. */
function sentence(why: string): string {
  const line = why.trim().replace(/^[a-z]+(?=[ ,’])/, (word) => word[0].toUpperCase() + word.slice(1));
  return /[\w)”’]$/.test(line) ? `${line}.` : line;
}
