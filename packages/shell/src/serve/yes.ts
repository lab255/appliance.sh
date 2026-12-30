/**
 * The yes of the person at this computer, without which no browser gets in. It is
 * for one key. Nothing that a browser sends gives it, or says anything about it.
 */

import { fingerprintOf, type Browser } from './key.ts';
import type { Broke } from './socket.ts';

/** Without an answer for so long, it is a no. */
export const ANSWER_WITHIN = 60_000;
/**
 * After so many without a yes, in this time, nothing is asked for a while. A question whose browser goes away counts
 * too, but only once for each: a page that is loaded again asks again.
 */
export const TIMES = 3;
export const IN = 10 * 60_000;
export const QUIET = 15 * 60_000;
/** How often one browser is asked about in that time, whatever came of it. A sign-in before each can take no time. */
export const SHOWN = 3;

export interface Question {
  browser: Browser;
  /** The waiting page shows the same. */
  code: string;
}
/** Why `gone` is aborted if it was Appliance that sent the browser away. The person is not to blame for that. */
export const SENT_AWAY = 'sent away';
/** Ask the person. `over`: the answer counts no more, so the question can go. */
export type Ask = (question: Question, over: AbortSignal) => Promise<boolean>;

/** `later`: nobody was asked, as there were too many already. `failed`: the question could not be put. */
export type Answer = 'yes' | 'no' | 'no answer' | 'later' | 'failed';

interface Waiting {
  key: string;
  browser: Browser;
  gone: AbortSignal;
  answer(answer: Answer): void;
}

export class Yes {
  private readonly put: Ask;
  private readonly broke: Broke;
  private readonly given = new Set<string>();
  private readonly queue: Waiting[] = [];
  private asking = false;
  /** When there was no yes. */
  private missed: { at: number; left?: string }[] = [];
  private quietUntil = 0;
  /** When each browser was asked about. */
  private readonly shown = new Map<string, number[]>();

  constructor(ask: Ask, broke: Broke) {
    this.put = ask;
    this.broke = broke;
  }

  has(key: string): boolean {
    return this.given.has(key);
  }
  /** All that have one. */
  keys(): Iterable<string> {
    return this.given;
  }
  /** All that a person was asked about, too. */
  known(): Iterable<string> {
    return [...this.given, ...this.shown.keys()];
  }
  takeBack(key: string): void {
    this.given.delete(key);
  }
  /** Whether nobody is asked about this one now. */
  isQuiet(key: string): boolean {
    return Date.now() < this.quietUntil || this.lately(key).length >= SHOWN;
  }
  private lately(key: string): number[] {
    for (const [one, all] of this.shown) if (Date.now() - all.at(-1)! >= IN) this.shown.delete(one);
    return (this.shown.get(key) ?? []).filter((at) => Date.now() - at < IN);
  }

  /** Ask for a yes for this key, after those that wait already. `gone`: its browser went away. */
  ask(key: string, browser: Browser, gone: AbortSignal): Promise<Answer> {
    return new Promise((answer) => {
      this.queue.push({ key, browser, gone, answer });
      void this.next();
    });
  }

  private async next(): Promise<void> {
    if (this.asking) return;
    const waiting = this.queue.shift();
    if (!waiting) return;
    const { key, browser, gone, answer } = waiting;
    this.asking = true;
    // Those that are not shown are not counted.
    if (gone.aborted) answer('no answer');
    // The same browser asked before, and got it while this one waited.
    else if (this.given.has(key)) answer('yes');
    else if (this.isQuiet(key)) answer('later');
    else {
      this.shown.set(key, [...this.lately(key), Date.now()]);
      let got = await this.show({ browser, code: fingerprintOf(key) }, gone);
      // It was sent away as the answer came.
      if (gone.aborted) got = 'no answer';
      if (got === 'yes') this.given.add(key);
      // Those say nothing of the person.
      else if (got !== 'failed' && gone.reason !== SENT_AWAY) this.miss(gone.aborted ? key : undefined);
      answer(got);
    }
    this.asking = false;
    void this.next();
  }

  private async show(question: Question, gone: AbortSignal): Promise<Answer> {
    const over = new AbortController();
    const stop = () => over.abort();
    const timer = setTimeout(stop, ANSWER_WITHIN);
    gone.addEventListener('abort', stop);
    try {
      return await Promise.race([
        // Whatever is not a yes is a no.
        (async () => this.put(question, over.signal))().then(
          (is) => (is === true ? 'yes' : 'no'),
          (error) => {
            // Nobody waits for it any more.
            if (over.signal.aborted) return 'no answer';
            this.broke(error);
            return 'failed';
          }
        ),
        new Promise<Answer>((resolve) => over.signal.addEventListener('abort', () => resolve('no answer'))),
      ]);
    } finally {
      clearTimeout(timer);
      gone.removeEventListener('abort', stop);
      // It may still be on the screen.
      stop();
    }
  }

  /** `left`: the key of a browser that went away. */
  private miss(left?: string): void {
    const now = Date.now();
    this.missed = this.missed.filter((one) => now - one.at < IN && (!left || one.left !== left));
    this.missed.push({ at: now, left });
    if (this.missed.length >= TIMES) this.quietUntil = now + QUIET;
  }
}
