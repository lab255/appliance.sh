import type { ManifestProblem } from '@appliance.sh/sdk';

/** A manifest that is refused, with each problem for programs, and all of them in the message. */
export class ManifestError extends Error {
  constructor(
    file: string,
    readonly problems: ManifestProblem[]
  ) {
    const [first] = problems;
    // About the file as a whole, the sentence says it all.
    const isWhole = problems.length === 1 && !first.path;
    super(isWhole ? first.message : `${headline(file, problems)}\n\n${problemLines(problems)}`);
  }
}

export const count = (n: number, what: string) => `${n} ${what}${n === 1 ? '' : 's'}`;

/** "appliance.json has 2 problems and 1 note." */
export function headline(file: string, problems: readonly ManifestProblem[]): string {
  const notes = problems.filter(({ level }) => level === 'note').length;
  const parts = [
    ...(problems.length > notes ? [count(problems.length - notes, 'problem')] : []),
    ...(notes ? [count(notes, 'note')] : []),
  ];
  return `${file} has ${parts.join(' and ')}.`;
}

/** One line for each, with the field in a column of its own. */
export function problemLines(problems: readonly ManifestProblem[]): string {
  const width = Math.min(30, Math.max(...problems.map(({ path: field }) => field.length)));
  return problems.map(({ path: field, message }) => `  ${field && `${field.padEnd(width)}  `}${message}`).join('\n');
}
