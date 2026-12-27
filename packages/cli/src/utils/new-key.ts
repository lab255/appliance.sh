import { randomUUID } from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { createApplianceClient } from '@appliance.sh/sdk';
import chalk from 'chalk';
import type { Credentials } from './credentials.js';
import { writeSecretFile } from './fs-acl.js';
import {
  areSameStates,
  checkLoginsCanBeSaved,
  isSavedLogin,
  PROFILES_FILE,
  readLoginStates,
  readProfilesStrict,
  withProfilesLock,
  type LoginStates,
  type LoginsToSave,
} from './profile-store.js';
import { shownAddress } from './vm-login.js';

export interface NewKey {
  id: string;
  secret: string;
}

/** Saves the key, and returns the profiles that have it now. */
export type SaveKey = (key: NewKey) => readonly string[];

/** A key in a file of its own. `file` is null when no folder took one. */
interface KeptKey extends NewKey {
  apiUrl: string;
  file: KeptFile | null;
}

/** A file as it was read, to know it again before it is deleted. */
interface KeptFile {
  path: string;
  /** Its device and inode. */
  node?: string;
  content?: string;
  hasOtherLinks?: boolean;
}

/** Says that a file is one of these. The engine and the desktop write it too. */
const KEPT_KEY_FORMAT = { type: 'appliance-unsaved-key', version: 1 };

/**
 * The only way to get a new key from a server. Most give a key out once, or take
 * another one back for it, so it goes to a file of its own before anything else
 * is done with it. That file is removed when the key is checked, saved and read
 * back. After every other end it is still there, and the message names it.
 * `savedUrl` is the address in the profile, when the server was asked at another.
 */
export async function saveNewKey(
  logins: LoginsToSave & { apiUrl: string; savedUrl?: string },
  make: () => Promise<NewKey>,
  save: SaveKey
): Promise<NewKey> {
  const before = checkLoginsCanBeSaved(logins);
  const kept = await makeAndKeep(logins.apiUrl, make);
  if (kept.file) {
    const until = `The new key ${kept.id} for ${shownAddress(kept.apiUrl)} is in ${kept.file.path} until it is saved.`;
    const command = loginCommand(nameToUse(logins.names, before), kept.file.path);
    console.error(chalk.dim(`${until} If this stops before that, run: ${command}`));
  }
  await saveKeptKey(kept, logins.names, before, save, logins.savedUrl);
  return kept;
}

/** Get a new key and leave it in its file, for a server that is not at its own
 *  address yet. Also returns how to save it later. */
export async function keepNewKey(
  apiUrl: string,
  name: string,
  make: () => Promise<NewKey>
): Promise<NewKey & { howToSave: string }> {
  const names = [unusedName(name)];
  const before = checkLoginsCanBeSaved({ names, makeActive: true });
  const kept = await makeAndKeep(apiUrl, make);
  return { ...kept, howToSave: howToSave(kept, names, before) };
}

/** Save a key that `saveNewKey` left in a file, and remove the file. */
export async function saveKeyFromFile(
  file: string,
  name: string,
  save: (credentials: Credentials) => void
): Promise<void> {
  const kept = readKeptKey(file);
  const before = checkLoginsCanBeSaved({ names: [name], makeActive: true });
  await saveKeptKey(kept, [name], before, ({ id: keyId, secret }) => {
    save({ apiUrl: kept.apiUrl, keyId, secret });
    return [name];
  });
}

async function saveKeptKey(
  kept: KeptKey,
  names: readonly string[],
  before: LoginStates,
  save: SaveKey,
  savedUrl = kept.apiUrl
): Promise<void> {
  try {
    await checkKey(kept.apiUrl, kept);
    withProfilesLock(() => {
      const now = readLoginStates(names);
      const changed = names.find((name) => now[name] !== before[name]);
      if (changed) throw new Error(`The login '${changed}' was changed meanwhile, so it was not replaced.`);
      const login = { apiUrl: savedUrl, keyId: kept.id, secret: kept.secret };
      const notSaved = save(kept).find((name) => !isSavedLogin(name, login));
      if (notSaved) throw new Error(`The login '${notSaved}' does not have the new key after it was saved.`);
    });
  } catch (cause) {
    const reason = (cause instanceof Error ? cause.message : String(cause)).replace(/\.?$/, '.');
    throw new Error(`${reason}\n${howToSave(kept, names, before)}`);
  }
  if (!kept.file) return;
  const { path: file, node, content } = kept.file;
  try {
    const now = readFile(file);
    if (now.node !== node || now.content !== content) throw new Error('it was changed meanwhile');
    fs.unlinkSync(file);
    if (!now.hasOtherLinks) return;
    const leftover = leftoverOf(now);
    const place = leftover ? ` It is ${leftover}.` : '';
    console.error(chalk.yellow(`Another copy of this key file exists. Find it and delete it.${place}`));
  } catch (cause) {
    const problem = `The key is saved, but ${file} was not deleted: ${(cause as Error).message}.`;
    console.error(chalk.yellow(`${problem} Delete it yourself if it still has the key.`));
  }
}

/** Throws when the server does not say that this is its key. */
export async function checkKey(apiUrl: string, { id: keyId, secret }: NewKey): Promise<void> {
  const client = createApplianceClient({ baseUrl: apiUrl, credentials: { keyId, secret }, product: 'cli' });
  const self = await client.whoami();
  if (self.success && self.data?.id === keyId) return;
  let reason = self.success ? 'the server does not say that this is its key' : withoutAnswer(self.error);
  if (reason === 'HTTP 404') {
    // An older server does not have this question. This one it answers only to its own keys.
    const projects = await client.listProjects();
    const isRefused = async (credentials?: { keyId: string; secret: string }) => {
      const result = await createApplianceClient({ baseUrl: apiUrl, credentials, product: 'cli' }).listProjects();
      return !result.success && withoutAnswer(result.error) === 'HTTP 401';
    };
    const needsKey = (await isRefused()) && (await isRefused({ keyId, secret: `not-${randomUUID()}` }));
    if (projects.success && idsOf(projects.data) && needsKey) return;
    if (!projects.success) reason = withoutAnswer(projects.error);
  }
  throw new Error(`Credential verification failed: ${reason}`);
}

/** The ids in a list that a server gave, or null when it is not such a list. */
export function idsOf(list: unknown): string[] | null {
  if (!Array.isArray(list)) return null;
  const ids: unknown[] = list.map((entry) => entry?.id);
  return ids.every((id) => typeof id === 'string' && id !== '') ? (ids as string[]) : null;
}

/** An error of a request, without what the server wrote and without its
 *  address: a key or a password can be in both. */
export function withoutAnswer(error: Error): string {
  const status = /^HTTP \d{3}\b/.exec(error.message)?.[0];
  if (status) return status;
  const codes = [error, (error as { cause?: unknown }).cause].map(
    (from) => (from as { code?: unknown } | undefined)?.code
  );
  const code = codes.find((value) => typeof value === 'string' && /^\w+$/.test(value));
  return `no usable answer from the server${code ? ` (${code})` : ''}`;
}

/** Make a key and put it in a file. Nothing is between the two. */
async function makeAndKeep(apiUrl: string, make: () => Promise<NewKey>): Promise<KeptKey> {
  const { id, secret } = (await make()) ?? {};
  if (!isKey(id, secret)) throw new Error('The answer of the server has no key.');
  return { id, secret, apiUrl, file: keepKey({ apiUrl, keyId: id, secret }) };
}

/** Whether these can be a key. The id is shown, so it must not have the secret. */
const isKey = (id: unknown, secret: unknown): boolean =>
  typeof id === 'string' && typeof secret === 'string' && secret !== '' && isKeyId(id) && !id.includes(secret);

export const isKeyId = (id: string): boolean => /^[\w-]{1,128}$/.test(id) && !id.startsWith('sk_');

/** Put a key in a new file that only this user can read. */
function keepKey(key: Credentials): KeptFile | null {
  const value = JSON.stringify({ ...KEPT_KEY_FORMAT, ...key }, null, 2);
  for (const folder of [path.dirname(PROFILES_FILE), os.homedir(), os.tmpdir()]) {
    for (let number = 1; ; number += 1) {
      const file = path.join(folder, `unsaved-key-${number}.json`);
      try {
        writeSecretFile(file, value, { replace: false });
      } catch (cause) {
        if ((cause as NodeJS.ErrnoException).code === 'EEXIST') continue;
        break;
      }
      try {
        return readFile(file);
      } catch {
        // Then it is not known again, and not deleted.
        return { path: file };
      }
    }
  }
  return null;
}

function readKeptKey(name: string): KeptKey {
  const cannot = `Could not read a key from ${name}`;
  const wrong = new Error(`${cannot}: it is not a file that Appliance keeps a new key in.`);
  let file: KeptFile;
  let value: unknown;
  try {
    // As it was typed: path.resolve() takes `..` out before a link is followed.
    file = readFile(name);
    value = JSON.parse(file.content!);
  } catch (cause) {
    // The error of a parser can have a part of the file.
    if (cause instanceof SyntaxError) throw wrong;
    throw new Error(`${cannot}: ${(cause as Error).message}.`);
  }
  // Nothing more either: the file is deleted later.
  const { type, version, apiUrl, keyId: id, secret, ...others } = (value ?? {}) as Record<string, unknown>;
  const isFormat = type === KEPT_KEY_FORMAT.type && version === KEPT_KEY_FORMAT.version;
  if (!isFormat || Object.keys(others).length > 0 || typeof apiUrl !== 'string' || !apiUrl || !isKey(id, secret)) {
    throw wrong;
  }
  return { apiUrl, id: id as string, secret: secret as string, file };
}

/** Never through a link: only the link would be deleted later. */
function readFile(file: string): KeptFile {
  const isFile = fs.lstatSync(file).isFile();
  if (!isFile) throw new Error('it is a link or not a file');
  const descriptor = fs.openSync(file, 'r');
  try {
    const { dev, ino, nlink } = fs.fstatSync(descriptor, { bigint: true });
    const node = `${dev}:${ino}`;
    if (nodeOf(file) !== node) throw new Error('it was changed meanwhile');
    return { path: file, node, hasOtherLinks: Number(nlink) > 1, content: fs.readFileSync(descriptor, 'utf8') };
  } finally {
    fs.closeSync(descriptor);
  }
}

function nodeOf(file: string): string | undefined {
  const stats = fs.lstatSync(file, { bigint: true, throwIfNoEntry: false });
  return stats && `${stats.dev}:${stats.ino}`;
}

/** The name that the file had while it was written, which is still there when
 *  the program was stopped right after that. Only to show it. */
function leftoverOf({ path: file, node }: KeptFile): string | undefined {
  const folder = path.dirname(file);
  try {
    const names = fs.readdirSync(folder).flatMap((name) => {
      if (name.startsWith(`${path.basename(file)}.`)) return [path.join(folder, name, 'new')];
      return /^unsaved-key\.[\da-f-]+\.new$/.test(name) ? [path.join(folder, name)] : [];
    });
    return names.find((name) => nodeOf(name) === node);
  } catch {
    return undefined;
  }
}

/** Never the key itself. */
function howToSave({ id, apiUrl, file }: KeptKey, names: readonly string[], before: LoginStates): string {
  const key = `The new key ${id} for ${shownAddress(apiUrl)}`;
  if (!file) return `${key} could not be kept in a file either: it is lost, so remove it on the server.`;
  const command = loginCommand(nameToUse(names, before), file.path);
  return `${key} is in ${file.path}. To save it, run: ${command}\nThat also deletes the file, when the login worked.`;
}

/** The profile that was meant, or a new name when it has another login now. */
function nameToUse([name]: readonly string[], before: LoginStates): string {
  try {
    return areSameStates(before, readLoginStates(Object.keys(before))) ? name! : unusedName(name!);
  } catch {
    return name!;
  }
}

function unusedName(name: string): string {
  const { profiles } = readProfilesStrict();
  let unused = name;
  for (let number = 2; profiles[unused]; number += 1) unused = `${name}-${number}`;
  return unused;
}

const loginCommand = (name: string, file: string) =>
  `appliance login --profile ${argument(name)} --key-file ${argument(file)}`;

function argument(value: string): string {
  if (process.platform === 'win32') return /^[\w.:\\~-]+$/.test(value) ? value : `"${value}"`;
  return /^[\w./:-]+$/.test(value) ? value : `'${value.replace(/'/g, `'\\''`)}'`;
}
