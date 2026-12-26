import * as fs from 'node:fs';
import { spawnSync } from 'node:child_process';
import { select } from '@inquirer/prompts';
import { apiServerUrlForHostPort } from '@appliance.sh/helper';
import { createApplianceClient, type AuthFailureCause } from '@appliance.sh/sdk';
import { vmNameForProfile } from './cluster-target.js';
import { probeProfileCredential, resolveProfileSecret } from './credential-store.js';
import {
  DEFAULT_VM_NAME,
  LEGACY_MICROVM_PROFILE,
  profileForVm,
  readVmBootstrapToken,
  resolveVmBinary,
  restartAdvice,
  startCommand,
  vmPorts,
  vmNameArg,
  type EngineVmStatus,
} from './microvm-up.js';
import { PROFILES_FILE, readProfiles, saveKeyToProfiles, withProfilesLock } from './profile-store.js';

// `appliance vm recover-key`. The server in a VM makes a first key only while
// it has none. When this computer has lost that key, the VM still has it on
// its disk, and only the owner of the VM can read it there.
//
// The key must never be shown: not in output, an error text or a command
// line. So no error here passes on what the VM or a file said.

/** Where the server in a VM keeps its keys, one JSON file each. */
export const VM_KEYS_DIR = '/persist/appliance-data/api-keys';

/** How long all requests to the VM and its server may take together. */
const TIME_LIMIT_MS = 90_000;

/**
 * Print every key file on a line of its own, and then their number. The files
 * are encoded: what is in them must not look like the end of a line, or like
 * a line of the engine's own.
 */
export function readKeysScript(dir = VM_KEYS_DIR): string {
  return (
    `{ n=0; for f in ${dir}/*.json; do [ -f "$f" ] || continue; ` +
    `echo "key:$(base64 < "$f" | tr -d '\\n')"; n=$((n+1)); done; echo "keys:$n"; } | head -c 1000000`
  );
}

export interface VmKey {
  id: string;
  name: string;
  secret: string;
  createdAt: string;
  lastUsedAt?: string;
  role?: string;
}

/** The keys in the VM's answer, the last used first. Null when the answer is
 *  not whole, or a key is not what the server stores. */
export function parseKeys(output: string): VmKey[] | null {
  const lines = output.split('\n').map((line) => line.trim());
  const records = lines.flatMap((line) => (line.startsWith('key:') ? [line.slice('key:'.length)] : []));
  if (!lines.includes(`keys:${records.length}`)) return null;
  let keys: unknown[];
  try {
    keys = records.map((record) => JSON.parse(Buffer.from(record, 'base64').toString('utf8')));
  } catch {
    return null;
  }
  if (!keys.every(isVmKey)) return null;
  const used = (key: VmKey) => key.lastUsedAt ?? key.createdAt;
  return keys.sort((a, b) => used(b).localeCompare(used(a)));
}

/** Every field that is used here, so that nothing can fail after the key was saved. */
function isVmKey(value: unknown): value is VmKey {
  const key = value as Partial<Record<keyof VmKey, unknown>> | null;
  const isDate = (date: unknown) => typeof date === 'string' && /^\d{4}-\d\d-\d\dT/.test(date);
  return (
    typeof key?.id === 'string' &&
    /^[\w-]{1,100}$/.test(key.id) &&
    typeof key.name === 'string' &&
    typeof key.secret === 'string' &&
    key.secret !== '' &&
    !key.id.includes(key.secret) &&
    isDate(key.createdAt) &&
    (key.lastUsedAt === undefined || isDate(key.lastUsedAt)) &&
    (key.role === undefined || typeof key.role === 'string')
  );
}

/** A key without its secret. The name can come from someone else, so it could
 *  be anything: also one of the secrets. */
function describeKey(key: VmKey, all: VmKey[]): string {
  const day = (date: string) => date.slice(0, 10);
  const name = key.name.replace(/\p{C}/gu, '');
  const shown = name && !all.some(({ secret }) => name.includes(secret)) ? `${name} ` : '';
  const role = key.role === 'member' ? ', limited access' : '';
  return `${shown}(made ${day(key.createdAt)}, ${key.lastUsedAt ? `last used ${day(key.lastUsedAt)}` : 'never used'}${role})`;
}

/** What a server says of a key. Only a server that knows about the key can
 *  refuse it: a fault or a wrong clock says nothing about the key. */
export type KeyAnswer = 'accepted' | 'refused' | 'unclear';

export async function askAboutKey(url: string, keyId: string, secret: string, timeout: number): Promise<KeyAnswer> {
  const client = createApplianceClient({ baseUrl: url, credentials: { keyId, secret }, product: 'cli', timeout });
  const result = await client.whoami();
  if (result.success) return result.data?.id === keyId ? 'accepted' : 'unclear';
  try {
    const body = JSON.parse(/^HTTP 401: (.*)$/s.exec(result.error.message)?.[1] ?? '') as { cause?: AuthFailureCause };
    return body.cause === 'unknown_key' || body.cause === 'signature_mismatch' ? 'refused' : 'unclear';
  } catch {
    return 'unclear';
  }
}

export interface RecoverKeyDeps {
  /** Null without a clear answer of the engine. */
  status(name: string, timeout: number): EngineVmStatus | null;
  /** Null when the VM did not give a whole answer. */
  readKeys(name: string, timeout: number): string | null;
  ask: typeof askAboutKey;
  /** Null without a terminal to ask in. */
  choose: ((name: string, keys: VmKey[]) => Promise<string>) | null;
}

function runEngine(args: string[], timeout: number): string | null {
  const engine = resolveVmBinary(timeout);
  const run = engine && spawnSync(engine, args, { encoding: 'utf8', timeout, windowsHide: true });
  return run && run.status === 0 ? run.stdout : null;
}

const defaultDeps = (): RecoverKeyDeps => ({
  status(name, timeout) {
    try {
      const status = JSON.parse(runEngine(['status', name], timeout) ?? '') as EngineVmStatus | null;
      return status?.name === name ? status : null;
    } catch {
      return null;
    }
  },
  readKeys(name, timeout) {
    // The engine gives up after `--within` seconds, before this does.
    const within = String(Math.max(1, Math.floor(timeout / 1000) - 5));
    return runEngine(['shell', name, '--root', '--within', within, '--', readKeysScript()], timeout);
  },
  ask: askAboutKey,
  choose:
    process.stdin.isTTY && process.stdout.isTTY
      ? (name, keys) =>
          select({
            message: `Which key of the VM '${name}' do you want to save on this computer?`,
            choices: keys.map((key) => ({ name: `${key.id}  ${describeKey(key, keys)}`, value: key.id })),
          })
      : null,
});

/** Save a key that the VM still has to this computer. Returns what to tell
 *  the person; an error says whether anything was changed. */
export async function recoverKey(name: string, keyId?: string, deps = defaultDeps()): Promise<string> {
  const start = `\`${startCommand(name)}\``;
  const unclear = `The server in the VM '${name}' gives no clear answer. Nothing was changed. Wait a minute and try again, or start it with ${start}.`;
  // The time that a person needs to choose does not count.
  let left = TIME_LIMIT_MS;
  const timed = async <T>(work: (timeout: number) => T | Promise<T>): Promise<T> => {
    if (left <= 0) throw new Error(unclear);
    const begin = Date.now();
    try {
      return await work(Math.min(left, 30_000));
    } finally {
      left -= Date.now() - begin;
    }
  };

  const status = await timed((timeout) => deps.status(name, timeout));
  if (!status) throw new Error(`Could not find out if the VM '${name}' is running. Nothing was changed.`);
  if (!status.exists) throw new Error(`There is no VM named '${name}'.`);
  if (!status.running) throw new Error(`The VM '${name}' is not running. Start it with ${start}, then try again.`);

  const url = apiServerUrlForHostPort(status.hostPort ?? vmPorts(name).hostPort);
  const ask = async (key: { keyId: string; secret: string }) => {
    const answer = await timed((timeout) => deps.ask(url, key.keyId, key.secret, timeout));
    if (answer === 'unclear') throw new Error(unclear);
    return answer;
  };

  // Every profile that the key would go to: not the login to another server
  // that has the same name, and none whose key still works.
  checkProfilesFile();
  const names = name === DEFAULT_VM_NAME ? [profileForVm(name), LEGACY_MICROVM_PROFILE] : [profileForVm(name)];
  const read = () => names.map((profile) => savedAt(name, profile));
  const before = read();
  const own = before.filter((saved) => !saved.apiUrl || isServerAt(saved.apiUrl, url));
  if (own.length === 0) {
    const others = before.map((saved) => `'${saved.profile}' (${hostOf(saved.apiUrl)})`).join(', ');
    throw new Error(
      `The profile for the VM '${name}' has the address of another server: ${others}. Nothing was changed. ` +
        `If the VM had this address before, \`appliance doctor --fix --vm ${vmNameArg(name)}\` puts it right.`
    );
  }
  const lost: string[] = [];
  let working: { keyId: string; secret: string } | undefined;
  for (const saved of own) {
    if (saved.secret && (await ask(saved)) === 'accepted') working ??= saved;
    else lost.push(saved.profile);
  }
  if (lost.length === 0) return `The saved key for the VM '${name}' works. Nothing was changed.`;

  const [key, text] = working
    ? [working, 'the working key of this computer']
    : await keyFromVm(name, keyId, deps, timed, ask);

  withProfilesLock(() => {
    checkProfilesFile();
    if (JSON.stringify(read()) !== JSON.stringify(before)) {
      throw new Error(
        `Another program has just saved a key for the VM '${name}'. Nothing was changed. Run this again to check that key.`
      );
    }
    try {
      saveKeyToProfiles(lost, { apiUrl: url, keyId: key.keyId, secret: key.secret });
      if (!lost.every((profile) => holds(name, profile, key))) throw new Error('A different key was read back.');
    } catch (cause) {
      const saved = lost.filter((profile) => holds(name, profile, key)).map((profile) => `'${profile}'`);
      const result =
        saved.length > 0
          ? `not everything could be saved, only the key of ${saved.join(' and ')}`
          : 'it could not be saved';
      throw new Error(`The key works, but ${result}: ${reason(cause)} The VM still has it, so you can try again.`);
    }
  });
  return `Saved ${text} for the VM '${name}' to the profile ${lost.map((profile) => `'${profile}'`).join(' and ')}.`;
}

/** The key to save, and how to call it. */
async function keyFromVm(
  name: string,
  keyId: string | undefined,
  deps: RecoverKeyDeps,
  timed: <T>(work: (timeout: number) => T | Promise<T>) => Promise<T>,
  ask: (key: { keyId: string; secret: string }) => Promise<KeyAnswer>
): Promise<[{ keyId: string; secret: string }, string]> {
  const keys = parseKeys((await timed((timeout) => deps.readKeys(name, timeout))) ?? '');
  if (!keys) throw new Error(`Could not read the keys in the VM '${name}'. Nothing was changed.`);
  if (keys.length === 0) {
    const make = canMakeKey(name)
      ? `Make one with \`${startCommand(name)}\`.`
      : `${restartAdvice(name)} This makes one.`;
    throw new Error(`The VM '${name}' has no key yet. ${make}`);
  }

  const listed = (some: VmKey[]) => some.map((key) => `  ${key.id}  ${describeKey(key, keys)}`).join('\n');
  let id = keyId ?? (keys.length === 1 ? keys[0].id : undefined);
  if (!id) {
    if (!deps.choose)
      throw new Error(`The VM '${name}' has ${keys.length} keys. Choose one with --key <id>:\n${listed(keys)}`);
    id = await deps.choose(name, keys);
  }
  const key = keys.find((candidate) => candidate.id === id);
  if (!key) throw new Error(`The VM '${name}' has no key with this id. It has:\n${listed(keys)}`);

  // The key is from this VM's disk, so a server that accepts it is this VM's.
  const credentials = (some: VmKey) => ({ keyId: some.id, secret: some.secret });
  if ((await ask(credentials(key))) === 'accepted') return [credentials(key), `the key ${describeKey(key, keys)}`];
  const accepted: VmKey[] = [];
  for (const other of keys.filter((candidate) => candidate !== key)) {
    if ((await ask(credentials(other))) === 'accepted') accepted.push(other);
  }
  if (accepted.length > 0) {
    throw new Error(
      `The VM '${name}' refused this key, so it was not saved. Choose one that it accepts with --key <id>:\n${listed(accepted)}`
    );
  }
  throw new Error(
    `The VM '${name}' refuses every key that it has, so none was saved. ${restartAdvice(name)} Then run this again.\n` +
      `If it still refuses them, the last resort is a new VM: \`appliance vm reset --name ${vmNameArg(name)}\`. ` +
      'This deletes all apps and data in the VM.'
  );
}

function canMakeKey(name: string): boolean {
  try {
    return readVmBootstrapToken(name) !== '';
  } catch {
    return false;
  }
}

/** Whether a saved address is that of the VM's server on this computer. */
export function isServerAt(saved: string, url: string): boolean {
  try {
    // For the name `local`, only an address on this computer is a VM's.
    return vmNameForProfile('local', saved) !== null && new URL(saved).port === new URL(url).port;
  } catch {
    return false;
  }
}

function hostOf(url: string | undefined): string {
  try {
    return new URL(url ?? '').host;
  } catch {
    return 'unknown';
  }
}

interface SavedKey {
  profile: string;
  /** Undefined when there is no such profile. */
  apiUrl?: string;
  keyId: string;
  /** Empty when it is lost. */
  secret: string;
}

/** What is saved under this name now, also when only the credential store has
 *  it. A key that is there but cannot be read is an error, so that it is never
 *  replaced. Changes nothing. */
function savedAt(name: string, profile: string): SavedKey {
  const entry = readProfiles({ migrateCredentials: false }).profiles[profile];
  const known = entry ?? { keyId: '', secret: '', managed: 'cli' as const };
  const { state } = probeProfileCredential(profile, known);
  if (state === 'denied' || state === 'helper-missing' || state === 'conflict') {
    throw new Error(
      `Could not read the saved key for the VM '${name}', so nothing was changed. Run \`appliance doctor --vm ${vmNameArg(name)}\` to find out why.`
    );
  }
  const saved = { profile, apiUrl: entry?.apiUrl };
  if (state === 'malformed') return { ...saved, keyId: known.keyId, secret: '' };
  if (state === 'missing') return { ...saved, keyId: known.keyId, secret: known.secret };
  return { ...saved, ...resolveProfileSecret(profile, known) };
}

function holds(name: string, profile: string, key: { keyId: string; secret: string }): boolean {
  try {
    const saved = savedAt(name, profile);
    return saved.keyId === key.keyId && saved.secret === key.secret;
  } catch {
    return false;
  }
}

/** A damaged file reads as an empty one, and saving would then drop every
 *  other key in it. */
function checkProfilesFile(): void {
  try {
    const file = JSON.parse(fs.readFileSync(PROFILES_FILE, 'utf8')) as { profiles?: unknown } | null;
    if (file?.profiles && typeof file.profiles === 'object' && !Array.isArray(file.profiles)) return;
  } catch (cause) {
    if ((cause as NodeJS.ErrnoException).code === 'ENOENT') return;
  }
  throw new Error(
    `Could not read ${PROFILES_FILE}, so nothing was changed. Repair this file or move it away, then try again.`
  );
}

function reason(cause: unknown): string {
  const text = cause instanceof Error ? cause.message : String(cause);
  return /[.!?]$/.test(text) ? text : `${text}.`;
}
