import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { confirm } from '@inquirer/prompts';
import chalk from 'chalk';
import type { ManifestContext } from '@appliance.sh/sdk';
import { evaluateManifestSource, SANDBOX_CONTRACT, type SandboxOptions } from '../sandbox/index.js';
import { printable } from './printable.js';

// A manifest that is code (appliance.ts, appliance.js, …) is only evaluated
// after a person allowed exactly this content, on this computer and in a
// terminal. The yes is for the content and not for the folder: any change asks
// again. Everything that evaluates such a file goes through here.

/** Name of the error when nobody allowed the code. */
export const CODE_NOT_ALLOWED = 'Code Not Allowed';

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

/** For a command that serves others, such as `appliance mcp`: a question here would not reach a person. */
export function neverAskAboutCode(): void {
  someoneIsHere = false;
}

/** Evaluates the manifest in `filePath`. It is read once: what was allowed is what runs. */
export async function evaluateProjectCode(
  filePath: string,
  context: ManifestContext,
  options?: SandboxOptions
): Promise<unknown> {
  const file = path.basename(filePath);
  const bytes = fs.readFileSync(filePath);
  await requireYes(file, path.dirname(path.resolve(filePath)), sha256(bytes));
  return evaluateManifestSource(bytes.toString('utf8'), path.extname(file).toLowerCase(), context, options);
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
      'Next: use an appliance.json instead. Only a person can allow the code, in a terminal: ' +
        `they run \`appliance manifest read\` in ${printable(folder)}, and answer the question.`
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
  const temporary = `${file}.${process.pid}.tmp`;
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    // Read again: another command may have saved a yes during the question.
    const allowed = { ...readAllowed(), [digest]: entry };
    fs.writeFileSync(temporary, `${JSON.stringify({ version: 1, allowed }, null, 2)}\n`, { mode: 0o600 });
    fs.renameSync(temporary, file);
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    console.error(chalk.yellow(`The answer counts for this time only, because it could not be saved: ${reason}`));
  }
}
