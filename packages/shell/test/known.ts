// Tests that fail on a system because of a fault that is not fixed yet. They
// still run there, and the run fails when one of them starts to pass, or fails
// in another way than is described.

import type { TestOptions } from 'node:test';

interface Fault {
  /** What is wrong, for whoever reads the report. */
  why: string;
  /** What it says when it fails for that reason. */
  match: RegExp;
}

export function failsOn(faults: Partial<Record<NodeJS.Platform, Fault>>): TestOptions {
  const fault = faults[process.platform];
  // `expectFailure` is newer than the types.
  return (fault ? { expectFailure: { label: fault.why, match: fault.match } } : {}) as TestOptions;
}

/** For what a window asks of the launcher. */
export const NO_SIGNAL =
  'Windows has no SIGUSR2, with which a window asks the launcher to open, close or restart one: src/windows.ts';
/** For what presses Control-C. */
export const NO_TERMINAL =
  'On Windows the shell has pipes and no terminal, in the product too, so Control-C is only a character: src/session.ts';
