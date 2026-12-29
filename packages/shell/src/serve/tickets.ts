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
}

export class Tickets {
  /** Those that were used are in the order in which they last were. */
  private readonly all = new Map<string, Ticket>();

  make(): string {
    if (this.all.size >= MOST_TICKETS) {
      const [oldest] = this.all.keys();
      const unused = [...this.all].find(([, { key }]) => key === null);
      this.all.delete(unused?.[0] ?? oldest);
    }
    const ticket = randomBytes(16).toString('base64url');
    this.all.set(ticket, { made: Date.now(), key: null });
    return ticket;
  }

  /** Whether it is good for this key, which the browser has shown that it has. From then on it is for this key only. */
  take(ticket: string | undefined, key: string): boolean {
    const its = ticket === undefined ? undefined : this.all.get(ticket);
    if (!its || (its.key === null ? Date.now() - its.made >= UNUSED : its.key !== key)) return false;
    its.key = key;
    this.all.delete(ticket!);
    this.all.set(ticket!, its);
    return true;
  }
}
