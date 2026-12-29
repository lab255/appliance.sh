/** What became of the calls that change something, for a page that did not hear it. */

import type { CallError, Returns } from './api.ts';

/** How long after its end. */
export const KEPT = 10 * 60_000;
/** How many of one session. No person does so much in that time. */
export const MOST_KEPT = 100;

type Result = Returns<'ops.result'>;
export type Outcome = { value: Extract<Result, { value: unknown }>['value'] } | { error: CallError };

interface Op {
  /** Null while it runs. */
  outcome: Outcome | null;
  until: number;
}

export class Ops {
  /** By session, as one may not hear of another's. */
  private readonly kept = new Map<string, Map<string, Op>>();
  private readonly now: () => number;
  constructor(now: () => number) {
    this.now = now;
  }

  private of(session: string): Map<string, Op> {
    let ops = this.kept.get(session);
    if (!ops) this.kept.set(session, (ops = new Map()));
    for (const [op, { until }] of ops) if (until <= this.now()) ops.delete(op);
    return ops;
  }

  /**
   * Returns why it can't be done, or null. None goes to make room, as it could be done again then.
   * `busy`: something else is being done. Nothing is kept of such a call.
   */
  begin(session: string, op: string, busy: boolean): 'bad-request' | 'busy' | 'too-many' | null {
    const ops = this.of(session);
    if (ops.has(op)) return 'bad-request';
    if (busy) return 'busy';
    if (ops.size >= MOST_KEPT) return 'too-many';
    ops.set(op, { outcome: null, until: Infinity });
    return null;
  }
  end(session: string, op: string, outcome: Outcome): void {
    // Unless the session is over, and nobody can ask any more.
    if (this.kept.get(session)?.has(op)) this.kept.get(session)!.set(op, { outcome, until: this.now() + KEPT });
  }
  /** Null if there is no such one here. */
  result(session: string, op: string): Result | null {
    const found = this.kept.has(session) && this.of(session).get(op);
    if (!found) return null;
    return found.outcome ? { done: true, ...(found.outcome as { value: null }) } : { pending: true };
  }
  /** The session is over. */
  forget(session: string): void {
    this.kept.delete(session);
  }
}
