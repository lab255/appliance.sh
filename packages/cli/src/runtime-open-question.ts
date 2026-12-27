/** How another program is asked about an app that nobody vouches for, and how it answers. */

import { canonicaliseJson } from '@appliance.sh/sdk';
import { z } from 'zod';

/** What the question is about. An answer repeats it, and counts for nothing else. */
export interface OpenSubject {
  target: string;
  appId: string;
  name: string;
  version: string;
  digest: string;
  publisher: string;
  publisherKeyId: string | null;
  signature: 'valid' | 'unsigned' | 'invalid';
}

const answerInput = z.object({
  subject: z.record(z.string(), z.unknown()),
  /** For 30 days, or for this one time. */
  remember: z.boolean(),
});
export type OpenAnswer = z.infer<typeof answerInput>;

/**
 * Written to standard output, where nothing else is written before it. So no
 * name of an app and no error, which go to standard error, can look like one.
 */
export async function writeOpenQuestion(subject: OpenSubject): Promise<void> {
  const line = `${JSON.stringify({ question: 'unknown-publisher', subject })}\n`;
  // The process ends right after this. On Windows a pipe would not have it all by then.
  await new Promise<void>((resolve) => process.stdout.write(line, () => resolve()));
}

export async function readOpenAnswer(): Promise<OpenAnswer> {
  let text = '';
  for await (const chunk of process.stdin) text += chunk;
  try {
    return answerInput.parse(JSON.parse(text));
  } catch {
    throw new Error('The answer on standard input is not one that --answer-stdin can read.');
  }
}

export function answers(answer: OpenAnswer, subject: OpenSubject): boolean {
  return canonicaliseJson(answer.subject) === canonicaliseJson(subject);
}
