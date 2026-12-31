/** What did not work, on the page where it was done. No views here. */

import { batch, signal } from 'aluminium';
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
/** Where something is tried: the page, and the row of the sidebar that it is under then. */
export interface Tried {
  place: string;
  row: string;
}
/** `error`: what was thrown, or the reason in our own words. */
export type Fail = (title: string, error: unknown, ways?: Ways) => void;

/** Those we know, by the code that the system or our own command gave. `forGood`: trying again says the same. */
const CAUSES: Record<string, { why: string; forGood?: true }> = (() => {
  const { full, notAllowed, noFile, notAnApp, tooLarge, blocked, settings } = words.causes;
  return {
    ...Object.fromEntries(['ENOSPC', 'EDQUOT', 'disk-full'].map((code) => [code, { why: full }])),
    ...Object.fromEntries(['EACCES', 'EPERM', 'EROFS', 'not-allowed'].map((code) => [code, { why: notAllowed }])),
    'no-file': { why: noFile, forGood: true },
    'not-an-app': { why: notAnApp, forGood: true },
    'too-large': { why: tooLarge, forGood: true },
    blocked: { why: blocked, forGood: true },
    'settings-damaged': { why: settings, forGood: true },
    changed: { why: words.page.changed, forGood: true },
  };
})();

/** The last one of each page. It stays until it is closed, or until something is done there again. */
export class Failures {
  private readonly all = signal<ReadonlyMap<string, Failure>>(new Map());
  /** What a person wrote that could not be kept and is nowhere else, the latest last. Only closing it ends it. */
  private readonly lost = signal<ReadonlyMap<string, readonly Failure[]>>(new Map());
  /** The pages whose failure was not seen yet, the latest last, each with the row of the sidebar that it is under. */
  private readonly missed = signal<ReadonlyMap<string, string>>(new Map());
  /** The page that is shown. */
  readonly here: () => string;
  /** Pages that are no more, each with the one that the person was led to instead. */
  private readonly gone = new Map<string, string>();
  private readonly packaged: boolean;
  private readonly rowOf: (place: string) => string;
  /** `packaged`: the command is part of the app. `rowOf`: the row of the sidebar that a page is under now. */
  constructor(here: () => string, packaged = false, rowOf = (place: string) => place) {
    this.here = here;
    this.packaged = packaged;
    this.rowOf = rowOf;
  }

  /** Tracked. */
  at(place: string): Failure | undefined {
    return this.all.get().get(place);
  }

  /** The pages under this row with a failure that was not seen yet, the latest last. Tracked. */
  unseen(row: string): string[] {
    return [...this.missed.get()].flatMap(([place, under]) => (under === row ? [place] : []));
  }

  /** This page is shown, and its failure with it. */
  see(place: string): void {
    if (this.missed.peek().has(place)) this.missed.update((all) => without(all, place));
  }

  /** Here and now. Kept for what goes on after a question, as another list may be shown by the time of its answer. */
  from(place = this.here()): Tried {
    return { place, row: this.rowOf(place) };
  }

  /**
   * Something is tried. What it returns is for when that fails, wherever the person is by then.
   * `only`: this one is cleared and no other, for what is saved along the way.
   */
  attempt(at: string | Tried = this.here(), only?: string): Fail {
    const from = typeof at === 'string' ? this.from(at) : at;
    if (!only || this.all.peek().get(from.place)?.title === only) this.clear(from.place);
    return (title, error, ways) => {
      const { place, row } = this.still(from);
      const what = { title, ...this.about(error, ways) };
      batch(() => {
        this.all.update((all) => new Map(all).set(place, what));
        this.miss({ place, row });
      });
      tell(withWhy(title, what.why));
    };
  }
  /** This page is no more, and the person is led to `to`. What they wrote goes along, also if it can't be kept only later. */
  leave(place: string, to: string): void {
    batch(() => {
      const lost = this.lost.peek().get(place);
      this.lost.update((all) => without(all, place));
      this.clear(place);
      this.see(place);
      this.gone.set(place, to);
      for (const { title, why } of lost ?? []) this.lose(this.from(place), title, why);
    });
  }
  /** There is a page of this name, maybe again. */
  back(place: string): void {
    this.gone.delete(place);
  }
  /** Where to say it by now. */
  private still(at: Tried): Tried {
    let { place } = at;
    for (let to = this.gone.get(place); to; to = this.gone.get(to)) place = to;
    return place === at.place ? at : { place, row: this.rowOf(place) };
  }

  private miss({ place, row }: Tried): void {
    this.see(place);
    if (place !== this.here()) this.missed.update((all) => new Map(all).set(place, row));
  }

  clear(place: string): void {
    if (!this.all.peek().has(place)) return;
    batch(() => {
      this.all.update((all) => without(all, place));
      if (!this.lost.peek().has(place)) this.see(place);
    });
  }

  /** `why` has all that the person wrote. It stays beside the failure of the page, whatever is done there next. */
  lose(from: Tried, title: string, why: string): void {
    const at = this.still(from);
    const what = { title, why };
    batch(() => {
      this.lost.update((all) => new Map(all).set(at.place, [...(all.get(at.place) ?? []), what]));
      this.miss(at);
    });
    tell(withWhy(title, why));
  }
  /** Tracked. */
  lostAt(place: string): readonly Failure[] {
    return this.lost.get().get(place) ?? [];
  }
  /** The person has read it. */
  letGo(place: string, what: Failure): void {
    const rest = (this.lost.peek().get(place) ?? []).filter((one) => one !== what);
    this.lost.update((all) => (rest.length ? new Map(all).set(place, rest) : without(all, place)));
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

const without = <V>(all: ReadonlyMap<string, V>, place: string) => new Map([...all].filter(([at]) => at !== place));

/** What did not work and why, to be heard. Of a longer reason only the first line, which says it. */
export const withWhy = (title: string, why: string) => `${title}. ${sentence(why.trim().split('\n')[0])}`;

/** Reasons are written to follow a colon. A first word that may be a name, of a file or a server, stays as it is. */
function sentence(why: string): string {
  const line = why.trim().replace(/^[a-z]+(?=[ ,’])/, (word) => word[0].toUpperCase() + word.slice(1));
  return /[\w)”’]$/.test(line) ? `${line}.` : line;
}
