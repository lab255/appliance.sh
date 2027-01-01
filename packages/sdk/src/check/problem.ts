import { fieldPath, quote } from './quote';
import { SENTENCES, VALUES } from './sentences';

export interface ManifestProblem {
  /** Stable, for programs: what is wrong. */
  code: string;
  /** A note says what is worth a look, and is no reason to refuse the file. */
  level: 'problem' | 'note';
  /** The field as it is written in the file, or nothing for the file as a whole. */
  path: string;
  /** For people: what is there, and what to write. */
  message: string;
}

export type Path = readonly PropertyKey[];

const NOTES = new Set([
  'env.secret:app',
  'command.secret',
  'license.public-domain',
  'payload.here',
  'assets.no-icon',
  'framework.unknown',
  'framework.none',
  'start.none',
  'folder.link',
  'folder.many',
]);

const codeOf = (key: string): string => key.split(':')[0];

/** A problem with a sentence of the table. */
export function problem<K extends keyof typeof SENTENCES>(
  key: K,
  path: Path,
  ...values: Parameters<(typeof SENTENCES)[K]>
): ManifestProblem {
  const sentence = SENTENCES[key] as (...all: unknown[]) => string;
  return {
    code: codeOf(key),
    level: NOTES.has(key) ? 'note' : 'problem',
    path: fieldPath(path),
    message: sentence(...values),
  };
}

/** A problem with the one value of a field, which can be missing. */
export function wrongValue(key: keyof typeof VALUES, path: Path, value: unknown): ManifestProblem {
  const [what, how] = VALUES[key];
  if (value === undefined) {
    // After "must be" or a colon it reads on, and here it is a sentence of its own.
    const alone = what === 'must be' ? `Write ${how}` : how[0].toUpperCase() + how.slice(1);
    return problem('field.missing', path, fieldPath(path), alone);
  }
  const text = what === ':' ? `${quote(value)}: ${how}` : `${quote(value)} ${what} ${how}`;
  return { code: codeOf(key), level: 'problem', path: fieldPath(path), message: text };
}

/** Problems only, without the notes. */
export const withoutNotes = (problems: readonly ManifestProblem[]): ManifestProblem[] =>
  problems.filter(({ level }) => level === 'problem');
