/** What did not work, on the page where it was done. No views here. */

import { signal } from 'aluminium';
import { Unavailable } from './host.ts';
import { tell } from './parts.ts';
import { words } from './words.ts';

/** What can be done about it. */
export interface Ways {
  /** Do the same again. Not offered where that can't end in another way. */
  again?: () => void;
  /** Offered where trying again is not. */
  instead?: { title: string; run: () => void };
  /** What to do next, in words, if the reason does not say that itself. */
  next?: string;
}
export interface Failure extends Omit<Ways, 'next'> {
  /** What did not happen. */
  title: string;
  /** The reason, and what to do next. */
  why: string;
  /** What the program itself said, if that is more or in other words. */
  said?: string;
}
/** `error`: what was thrown, or the reason in our own words. */
export type Fail = (title: string, error: unknown, ways?: Ways) => void;

/** Those we know, by the code that the system or our own command gave. `forGood`: trying again says the same. */
const CAUSES: Record<string, { why: string; forGood?: true }> = (() => {
  const { full, notAllowed, noFile, notAnApp, tooLarge, blocked } = words.causes;
  return {
    ...Object.fromEntries(['ENOSPC', 'EDQUOT', 'disk-full'].map((code) => [code, { why: full }])),
    ...Object.fromEntries(['EACCES', 'EPERM', 'EROFS', 'not-allowed'].map((code) => [code, { why: notAllowed }])),
    'no-file': { why: noFile, forGood: true },
    'not-an-app': { why: notAnApp, forGood: true },
    'too-large': { why: tooLarge, forGood: true },
    blocked: { why: blocked, forGood: true },
    changed: { why: words.page.changed, forGood: true },
  };
})();

/** The last one of each page. It stays until it is closed, or until something is done there again. */
export class Failures {
  private readonly all = signal<ReadonlyMap<string, Failure>>(new Map());
  /** The page that is shown. */
  readonly here: () => string;
  private readonly packaged: boolean;
  /** `packaged`: the command is part of the app. */
  constructor(here: () => string, packaged = false) {
    this.here = here;
    this.packaged = packaged;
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
    return (title, error, ways) => {
      const what = { title, ...this.about(error, ways) };
      this.all.update((all) => new Map(all).set(place, what));
      tell(withWhy(title, what.why));
    };
  }

  clear(place: string): void {
    if (!this.all.peek().has(place)) return;
    this.all.update((all) => new Map([...all].filter(([at]) => at !== place)));
  }

  private about(error: unknown, { again, instead, next }: Ways = {}): Omit<Failure, 'title'> {
    const said = (error instanceof Error ? error.message : String(error)).trim();
    const code = (error as { code?: unknown } | null)?.code;
    const known =
      this.packaged && error instanceof Unavailable
        ? { why: `${words.states.broken}. ${words.states.brokenHelp}`, forGood: true }
        : typeof code === 'string' && Object.hasOwn(CAUSES, code)
          ? CAUSES[code]
          : undefined;
    const [first] = said.split('\n');
    const why = known?.why ?? [sentence(first), next].filter(Boolean).join(' ');
    const more = known ? said !== why : said !== first;
    return { why, ...(more && { said }), ...(again && !known?.forGood ? { again } : instead && { instead }) };
  }
}

/** What did not work and why, to be heard. Of a longer reason only the first line, which says it. */
export const withWhy = (title: string, why: string) => `${title}. ${sentence(why.trim().split('\n')[0])}`;

/** Reasons are written to follow a colon. A first word that may be a name, of a file or a server, stays as it is. */
function sentence(why: string): string {
  const line = why.trim().replace(/^[a-z]+(?=[ ,’])/, (word) => word[0].toUpperCase() + word.slice(1));
  return /[\w)”’]$/.test(line) ? `${line}.` : line;
}
