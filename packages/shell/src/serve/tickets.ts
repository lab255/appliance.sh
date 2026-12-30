/**
 * What Appliance puts in the address when it opens a browser. A page that brings
 * none was opened by something else: a bookmark, a website, another program. It
 * lets nobody in by itself, and is only in memory.
 */

import { randomBytes } from 'node:crypto';

/** How long one can wait to be used. */
export const UNUSED = 10 * 60_000;
export const MOST_TICKETS = 8;

interface Ticket {
  readonly made: number;
  /** Of the first browser that brought it. It is for no other. */
  key: string | null;
  /** The page that it opened came from here, and not from something in the browser. */
  isDelivered: boolean;
}

/** `unseen`: somebody has it, and nobody was given the page that it opens. */
export type Taken = 'good' | 'not good' | 'unseen';

/** Nobody used it in time. */
const isOver = ({ made, key }: Ticket) => key === null && Date.now() - made >= UNUSED;

export class Tickets {
  /** Those that were used are in the order in which they last were. */
  private readonly all = new Map<string, Ticket>();

  /** `connected`: those of the pages that are connected now. They go last. */
  make(connected: ReadonlySet<string>): string {
    for (const [ticket, its] of this.all) if (isOver(its)) this.all.delete(ticket);
    if (this.all.size >= MOST_TICKETS) {
      const all = [...this.all];
      const [first] =
        all.find(([ticket, { key }]) => key !== null && !connected.has(ticket)) ??
        all.find(([, { key }]) => key === null) ??
        all[0];
      this.all.delete(first);
    }
    const ticket = randomBytes(16).toString('base64url');
    this.all.set(ticket, { made: Date.now(), key: null, isDelivered: false });
    return ticket;
  }

  /** Of the browsers that brought one. */
  keys(): string[] {
    return [...this.all.values()].flatMap(({ key }) => key ?? []);
  }

  /** A browser was given the page for it. */
  deliver(ticket: string): void {
    const its = this.all.get(ticket);
    if (its) its.isDelivered = true;
  }
  /** Nothing was opened with it. */
  drop(ticket: string): void {
    this.all.delete(ticket);
  }
  /** None is good any more. */
  clear(): void {
    this.all.clear();
  }

  /** Whether it is good for this key, which the browser has shown that it has. From then on it is for this key only. */
  take(ticket: string | undefined, key: string): Taken {
    const its = ticket === undefined ? undefined : this.all.get(ticket);
    if (!its || isOver(its) || (its.key !== null && its.key !== key)) return 'not good';
    if (!its.isDelivered) return 'unseen';
    its.key = key;
    this.all.delete(ticket!);
    this.all.set(ticket!, its);
    return 'good';
  }
}
