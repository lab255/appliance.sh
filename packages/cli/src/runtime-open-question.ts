/** How another program is asked about an app that nobody vouches for, and how it answers. */

import type { EntitlementGrant, InstalledApp } from '@appliance.sh/sdk';
import { z } from 'zod';
import type { ReplacedApp } from './utils/app-publisher.js';
import { DEFAULT_BUNDLE_LIMITS } from './utils/bundle-read.js';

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
  /** The digest of what runs of the app, which a yes can stop. Null: nothing does. */
  running: string | null;
  /** Only for a file that is run without installing it: the digest of the app in `shown.sharesDataOf`, if there is one. */
  sharesDataDigest?: string;
}

/** What else to show with it. What the digest does not decide is where it came from, and whose data it shares. */
export interface OpenDetails {
  license: string;
  source: string;
  controlsSummary: InstalledApp['controlsSummary'];
  /** Only for a file that is run without installing it: the installed app with which it shares the data that was allowed. */
  sharesDataOf?: ReplacedApp;
}

export interface OpenAnswer {
  subject: Record<Exclude<keyof OpenSubject, 'sharesDataDigest'>, string | null> & { sharesDataDigest?: string };
  /** For 30 days, or for this one time. */
  remember: boolean;
}

const answerInput = z.object({
  subject: z.object({
    target: z.string(),
    appId: z.string(),
    name: z.string(),
    version: z.string(),
    digest: z.string(),
    publisher: z.string(),
    publisherKeyId: z.string().nullable(),
    signature: z.string(),
    running: z.string().nullable(),
    sharesDataDigest: z.string().optional(),
  }),
  remember: z.boolean(),
});
/** What a subject says beyond the manifest is a few hundred bytes. */
const MAX_ANSWER_BYTES = DEFAULT_BUNDLE_LIMITS.maxManifestBytes + 8 * 1024;

/**
 * Written to standard output, where nothing else is written before it. So no
 * name of an app and no error, which go to standard error, can look like one.
 */
export async function writeOpenQuestion(subject: OpenSubject, shown: OpenDetails): Promise<void> {
  const details = JSON.stringify(shown);
  const line = `{"question":"unknown-publisher","subject":${subjectJson({ ...subject })},"shown":${details}}\n`;
  await writeWhole(line);
}

/** In place of a question, as no answer helps: the app needs this, and it is not allowed now. */
export async function writeNotGranted({ id, control, value }: EntitlementGrant): Promise<void> {
  await writeWhole(`${JSON.stringify({ error: { code: 'not-granted', grant: { id, control, value } } })}\n`);
}

/** The process ends right after this. On Windows a pipe would not have it all by then. */
function writeWhole(line: string): Promise<void> {
  return new Promise((resolve) => process.stdout.write(line, () => resolve()));
}

/** The one way to write a subject: these fields, in this order. */
function subjectJson(subject: OpenAnswer['subject']): string {
  const { target, appId, name, version, digest, publisher, publisherKeyId, signature, running, sharesDataDigest } =
    subject;
  const all = { target, appId, name, version, digest, publisher, publisherKeyId, signature, running, sharesDataDigest };
  return JSON.stringify(all);
}

/** There is one way to write an answer, too, so nothing in it can be read in two ways. */
export async function readOpenAnswer(): Promise<OpenAnswer> {
  const chunks: Buffer[] = [];
  let length = 0;
  try {
    for await (const chunk of process.stdin as AsyncIterable<Buffer>) {
      length += chunk.length;
      if (length > MAX_ANSWER_BYTES) throw new Error('too long');
      chunks.push(chunk);
    }
    const bytes = Buffer.concat(chunks);
    const answer = answerInput.parse(JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)));
    const written = Buffer.from(`{"subject":${subjectJson(answer.subject)},"remember":${answer.remember}}`);
    if (!bytes.equals(written) && !bytes.equals(Buffer.concat([written, Buffer.from('\n')]))) {
      throw new Error('written in another way');
    }
    return answer;
  } catch {
    throw new Error('The answer on standard input is not one that --answer-stdin can read.');
  }
}

export function answers(answer: OpenAnswer, subject: OpenSubject): boolean {
  return subjectJson(answer.subject) === subjectJson({ ...subject });
}
