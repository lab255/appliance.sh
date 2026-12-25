// Tests that fail on a system because of a fault that is not fixed yet. They
// still run there, and count as "todo" in the report, with the reason. The run
// fails when one starts to pass, or fails in another way than is described.
//
// Node's own `expectFailure` does not say why or look at the error in the
// Node this repository uses.

import assert from 'node:assert/strict';
import type { TestContext } from 'node:test';

interface Fault {
  /** What is wrong, for whoever reads the report. */
  why: string;
  /** What the error has when it is that fault, and only then: all of `actual`, or the whole message. */
  error: { actual: unknown } | { message: string };
}
type Run = (t: TestContext) => Promise<void>;

export function failsOn(faults: Partial<Record<NodeJS.Platform, Fault>>, run: Run): Run {
  const fault = faults[process.platform];
  if (!fault) return run;
  return async (t) => {
    const error = await run(t).then(
      () => null,
      (error: unknown) => error
    );
    if (error === null) throw new Error(`This works now, so take its mark off. It was: ${fault.why}`);
    try {
      assert.throws(() => {
        throw error;
      }, fault.error);
    } catch {
      throw error;
    }
    t.todo(fault.why);
  };
}

/** For what a window asks of the launcher. */
export const NO_SIGNAL =
  'Windows has no SIGUSR2, with which a window asks the launcher to open, close or restart one: src/windows.ts';
/** What the window that asks ends with. */
export const UNKNOWN_SIGNAL = 'TypeError [ERR_UNKNOWN_SIGNAL]: Unknown signal: SIGUSR2';
/** The first line of each error a program printed. */
export const errorsIn = (text: string) => text.split(/\r?\n/).filter((line) => /^\w*Error\b/.test(line));
