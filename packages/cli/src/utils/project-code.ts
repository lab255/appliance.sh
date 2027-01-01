import { createHash, randomBytes } from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { confirm } from '@inquirer/prompts';
import chalk from 'chalk';
import type { ManifestContext } from '@appliance.sh/sdk';
import { evaluateManifestSource, SANDBOX_CONTRACT, type SandboxOptions } from '../sandbox/index.js';
import { isPathContained } from './bundle-read.js';
import { inQuotes } from './errors.js';
import { printable } from './printable.js';

// A manifest that is code (appliance.ts, appliance.js, …) is only evaluated
// after a person allowed exactly this content, on this computer and in a
// terminal. The yes is for the content and not for the folder: any change asks
// again. Everything that evaluates such a file goes through here.

/** Name of the error when nobody allowed the code. */
export const CODE_NOT_ALLOWED = 'Code Not Allowed';

/** As for an appliance.json. */
const MOST_BYTES = 256 * 1024;

interface Allowed {
  file: string;
  folder: string;
  /** SHA-256 of the bytes alone. */
  content: string;
  allowedAt: string;
}

const sha256 = (data: string | Uint8Array) => createHash('sha256').update(data).digest('hex');

/** In the home folder, by the digest of what was allowed. */
export const allowedCodeFile = () => path.join(os.homedir(), '.appliance', 'project-code.json');

/** The answers of this run. They also count when they could not be saved. */
const answers = new Map<string, boolean>();

let someoneIsHere = true;

/** For a command that serves others, such as `appliance mcp`, where a question would not reach a person, and for `--yes`. */
export function neverAskAboutCode(): void {
  someoneIsHere = false;
}

/** Evaluates the manifest in `filePath`. It is read once: what was allowed is what runs. */
export async function evaluateProjectCode(
  filePath: string,
  context: ManifestContext,
  options?: SandboxOptions
): Promise<unknown> {
  const bytes = await readAllowedCode(filePath);
  return evaluateManifestSource(bytes.toString('utf8'), path.extname(filePath).toLowerCase(), context, options);
}

/** The bytes of a manifest in code, or an error when nobody allowed exactly these. It runs nothing. */
export async function readAllowedCode(filePath: string): Promise<Buffer> {
  const bytes = readCode(filePath);
  await requireYes(path.basename(filePath), path.dirname(path.resolve(filePath)), sha256(bytes));
  return bytes;
}

function readCode(filePath: string): Buffer {
  const name = printable(path.basename(filePath));
  const real = fs.realpathSync.native(filePath);
  if (!isPathContained(fs.realpathSync.native(path.dirname(filePath)), real)) {
    throw new Error(`${name} is a link to a file outside its folder, so it is not read.`);
  }
  // Not through a link that came just now, and without waiting for a pipe. Windows has neither flag.
  const { O_RDONLY, O_NOFOLLOW = 0, O_NONBLOCK = 0 } = fs.constants;
  const descriptor = fs.openSync(real, O_RDONLY | O_NOFOLLOW | O_NONBLOCK);
  try {
    if (!fs.fstatSync(descriptor).isFile()) throw new Error(`${name} is not a file.`);
    const buffer = Buffer.alloc(MOST_BYTES + 1);
    let length = 0;
    for (let count = -1; count !== 0 && length < buffer.length; length += count) {
      count = fs.readSync(descriptor, buffer, length, buffer.length - length, null);
    }
    if (length > MOST_BYTES) throw new Error(`${name} is larger than 256 KB, so it is not read.`);
    return buffer.subarray(0, length);
  } finally {
    fs.closeSync(descriptor);
  }
}

async function requireYes(file: string, folder: string, content: string): Promise<void> {
  // The name is part of it, because its extension decides how the code is read.
  const digest = sha256(JSON.stringify(['project-code', SANDBOX_CONTRACT, file, content]));
  const allowed = readAllowed();
  if (answers.get(digest) ?? allowed[digest]) return;

  const canAsk = someoneIsHere && process.stdin.isTTY && process.stderr.isTTY;
  if (canAsk && !answers.has(digest)) {
    const earlier = Object.values(allowed).filter((entry) => entry.file === file && entry.folder === folder);
    const yes = await ask(file, folder, content, earlier);
    answers.set(digest, yes);
    if (yes) return saveAllowed(digest, { file, folder, content, allowedAt: new Date().toISOString() });
  }
  throw notAllowed(file, folder, answers.has(digest));
}

async function ask(file: string, folder: string, content: string, earlier: Allowed[]): Promise<boolean> {
  const lines = [
    '',
    chalk.yellow(`${printable(file)} is code. Appliance runs it to get the settings of this app.`),
    `  Folder:  ${printable(folder)}`,
    `  Content: sha256 ${content.slice(0, 16)}`,
    'The settings it gives can name a build command, which Appliance runs on this computer.',
  ];
  if (earlier.some((entry) => entry.content === content)) {
    lines.push('This version of Appliance runs such files in another way, so it asks again.');
  } else if (earlier.length > 0) {
    lines.push(chalk.yellow('It has changed since you last allowed it.'));
  }
  lines.push('Read the file first. A yes is for exactly this content, and any change asks again.');
  console.error(lines.join('\n'));
  try {
    // Not on stdout, which may be read by another program.
    return await confirm({ message: 'Allow this code?', default: false }, { output: process.stderr });
  } catch {
    return false;
  }
}

function notAllowed(file: string, folder: string, answered: boolean): Error {
  const lines = [`${printable(file)} was not run: it is code, and this exact content is not allowed on this computer.`];
  if (!answered) {
    lines.push(
      'Next: use an appliance.json instead (with --file appliance.json while the code is there too). ' +
        'Only a person can allow the code, in a terminal. They run this and answer the question:\n' +
        `  appliance manifest read ${printable(inQuotes(path.join(folder, file)))}`
    );
  }
  if (process.env.APPLIANCE_TRUST_MANIFEST) lines.push('APPLIANCE_TRUST_MANIFEST is not used any more.');
  const error = new Error(lines.join('\n'));
  error.name = CODE_NOT_ALLOWED;
  return error;
}

function readAllowed(): Record<string, Allowed> {
  try {
    const stored: unknown = JSON.parse(fs.readFileSync(allowedCodeFile(), 'utf8'));
    const entries = Object.entries((stored as { allowed?: object } | null)?.allowed ?? {});
    return Object.fromEntries(entries.filter(([, entry]) => entry && typeof entry === 'object'));
  } catch {
    // Without a readable file nothing is allowed, and the question comes again.
    return {};
  }
}

function saveAllowed(digest: string, entry: Allowed): void {
  const file = allowedCodeFile();
  const temporary = `${file}.${randomBytes(6).toString('hex')}.tmp`;
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    // Read again: another command may have saved a yes during the question.
    const allowed = { ...readAllowed(), [digest]: entry };
    fs.writeFileSync(temporary, `${JSON.stringify({ version: 1, allowed }, null, 2)}\n`, { flag: 'wx', mode: 0o600 });
    fs.renameSync(temporary, file);
  } catch (error) {
    try {
      fs.rmSync(temporary, { force: true });
    } catch {
      // Then the folder can't be used either, and nothing was written.
    }
    const reason = error instanceof Error ? error.message : String(error);
    console.error(chalk.yellow(`The answer counts for this time only, because it could not be saved: ${reason}`));
  }
}
