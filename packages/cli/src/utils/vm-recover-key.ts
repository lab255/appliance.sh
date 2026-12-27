import * as fs from 'node:fs';
import { spawnSync } from 'node:child_process';
import { select } from '@inquirer/prompts';
import { apiServerUrlForHostPort } from '@appliance.sh/helper';
import { savedCredentials, type KeychainApiKey, type SavedCredential } from './credential-store.js';
import {
  isPlainVmName,
  readVmBootstrapToken,
  resolveVmBinary,
  restartAdvice,
  startCommand,
  vmNameArg,
  type EngineVmStatus,
} from './microvm-up.js';
import {
  LEGACY_CREDENTIALS_FILE,
  readProfilesStrict,
  readVmLogins,
  saveVmLogins,
  type ProfilesFile,
  type VmLogins,
} from './profile-store.js';
import { checkVmLogins, isVmLogin, profilesForVm } from './vm-login.js';
import { askAboutKey } from './vm-login-keys.js';

// `appliance vm recover-key`. The server in a VM makes a first key only while
// it has none. When this computer has lost that key, the VM still has it on
// its disk, and only the owner of the VM can read it there.
//
// Two rules: a key is never shown, not in output, an error text or a command
// line. And when it is not certain that a saved login is lost, it stays as it
// is, and the person is told what is in the way.

/** Where the server in a VM keeps its keys, one JSON file each. */
export const VM_KEYS_DIR = '/persist/appliance-data/api-keys';

/** How long finding the engine and all calls to it and to the server may take together. */
const TIME_LIMIT_MS = 90_000;
/** How long one of them may take. */
const CALL_LIMIT_MS = 30_000;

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
 *  not exactly what the script prints, or a key is not what the server stores. */
export function parseKeys(output: string): VmKey[] | null {
  const lines = output.split(/\r?\n/).filter((line) => line !== '');
  const count = lines.pop();
  if (count !== `keys:${lines.length}`) return null;
  const keys: VmKey[] = [];
  for (const line of lines) {
    const record = line.startsWith('key:') ? line.slice('key:'.length) : '';
    const bytes = Buffer.from(record, 'base64');
    // Node skips what is not Base64.
    if (bytes.toString('base64') !== record) return null;
    try {
      const key: unknown = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
      if (!isVmKey(key)) return null;
      keys.push(key);
    } catch {
      return null;
    }
  }
  if (new Set(keys.map((key) => key.id)).size !== keys.length) return null;
  const used = (key: VmKey) => Date.parse(key.lastUsedAt ?? key.createdAt);
  return keys.sort((a, b) => used(b) - used(a));
}

/** Every field that is used here, so that nothing can fail after the key was saved. */
function isVmKey(value: unknown): value is VmKey {
  const key = value as Partial<Record<keyof VmKey, unknown>> | null;
  const isDate = (date: unknown) =>
    typeof date === 'string' && /^\d{4}-\d\d-\d\dT/.test(date) && !Number.isNaN(Date.parse(date));
  return (
    typeof key?.id === 'string' &&
    /^[\w-]{1,100}$/.test(key.id) &&
    typeof key.name === 'string' &&
    typeof key.secret === 'string' &&
    key.secret !== '' &&
    isDate(key.createdAt) &&
    (key.lastUsedAt === undefined || isDate(key.lastUsedAt)) &&
    (key.role === undefined || typeof key.role === 'string')
  );
}

/** A key without its secret. The name can come from someone else, so it could
 *  be anything: also one of the secrets. */
function describeKey(key: VmKey, secrets: string[]): string {
  const day = (date: string) => date.slice(0, 10);
  const name = key.name.replace(/\p{C}/gu, '');
  const shown = name && !hasSecret(name, secrets) ? `${name} ` : '';
  const role = key.role === 'member' ? ', limited access' : '';
  return `${shown}(made ${day(key.createdAt)}, ${key.lastUsedAt ? `last used ${day(key.lastUsedAt)}` : 'never used'}${role})`;
}

const hasSecret = (text: string, secrets: string[]) => secrets.some((secret) => text.includes(secret));

/** `timeLeft` gives the milliseconds that are left, now and for this call. */
export interface RecoverKeyDeps {
  /** The answer of `appliance-vm status`, or null without one. */
  status(name: string, timeLeft: () => number): unknown;
  /** Null when the VM did not give a whole answer. */
  readKeys(name: string, timeLeft: () => number): string | null;
  ask: typeof askAboutKey;
  /** Null without a terminal to ask in. */
  choose: ((name: string, choices: { name: string; value: string }[]) => Promise<string>) | null;
}

function runEngine(args: (timeout: number) => string[], timeLeft: () => number): string | null {
  const engine = resolveVmBinary(timeLeft);
  const timeout = timeLeft();
  if (!engine || timeout <= 0) return null;
  const run = spawnSync(engine, args(timeout), { encoding: 'utf8', timeout, windowsHide: true });
  return run.status === 0 ? run.stdout : null;
}

const defaultDeps = (): RecoverKeyDeps => ({
  status(name, timeLeft) {
    try {
      return JSON.parse(runEngine(() => ['status', name], timeLeft) ?? 'null');
    } catch {
      return null;
    }
  },
  readKeys(name, timeLeft) {
    // The engine gives up after `--within` seconds, before this does.
    const within = (timeout: number) => String(Math.max(1, Math.floor(timeout / 1000) - 5));
    const args = (timeout: number) => ['shell', name, '--root', '--within', within(timeout), '--', readKeysScript()];
    return runEngine(args, timeLeft);
  },
  ask: askAboutKey,
  choose:
    process.stdin.isTTY && process.stdout.isTTY
      ? (name, choices) =>
          select({ message: `Which key of the VM '${name}' do you want to save on this computer?`, choices })
      : null,
});

type RunningStatus = Pick<EngineVmStatus, 'phase' | 'clusterReady' | 'cluster'> & { hostPort: number };

/** The fields of a status that are used here, or null when one is not what the engine prints. */
function parseStatus(value: unknown, name: string): 'missing' | 'stopped' | RunningStatus | null {
  const status = value as Partial<Record<keyof EngineVmStatus, unknown>> | null;
  if (status?.name !== name || typeof status.exists !== 'boolean' || typeof status.running !== 'boolean') return null;
  if (!status.exists) return 'missing';
  if (!status.running) return 'stopped';
  const { hostPort, clusterReady, cluster, phase } = status;
  if (typeof hostPort !== 'number' || !Number.isInteger(hostPort) || hostPort < 1 || hostPort > 65535) return null;
  if (typeof clusterReady !== 'boolean') return null;
  if (cluster !== undefined && typeof cluster !== 'boolean') return null;
  if (phase !== undefined && typeof phase !== 'string') return null;
  return { hostPort, clusterReady, cluster, phase };
}

/** Save a key that the VM still has to this computer. Returns what to tell
 *  the person; an error says whether anything was changed. */
export async function recoverKey(name: string, keyId?: string, deps = defaultDeps()): Promise<string> {
  if (!isPlainVmName(name)) {
    throw new Error("This command takes only VM names of the letters a to z, digits, spaces, '.', '_' and '-'.");
  }
  const start = `\`${startCommand(name)}\``;
  const unclear = `The server in the VM '${name}' gives no clear answer. Nothing was changed. Wait a minute and try again, or start it with ${start}.`;

  let deadline = performance.now() + TIME_LIMIT_MS;
  /** The time for one call: also this ends with the time for all of them. */
  const callTime = () => {
    const end = Math.min(deadline, performance.now() + CALL_LIMIT_MS);
    if (end <= performance.now()) throw new Error(unclear);
    return () => Math.floor(end - performance.now());
  };

  const status = parseStatus(deps.status(name, callTime()), name);
  if (!status) throw new Error(`Could not find out if the VM '${name}' is running. Nothing was changed.`);
  if (status === 'missing') throw new Error(`There is no VM named '${name}'.`);
  if (status === 'stopped') throw new Error(`The VM '${name}' is not running. Start it with ${start}, then try again.`);
  if (status.cluster === false) {
    throw new Error(`The VM '${name}' runs without a server. Start it with ${start}, then try again.`);
  }
  if (!status.clusterReady || !['ready', 'failed', undefined].includes(status.phase)) {
    throw new Error(
      `The VM '${name}' is still starting. Nothing was changed. Try again when \`appliance vm status --name ${vmNameArg(name)}\` says that it is ready.`
    );
  }

  const url = apiServerUrlForHostPort(status.hostPort);
  const ask = async (key: KeychainApiKey) => {
    const answer = await deps.ask(url, key, callTime()());
    if (answer === 'unclear') throw new Error(unclear);
    return answer === 'accepted';
  };

  const before = readSaved(name, url);
  /** What to save where: the keys that work stay with their profile. */
  const toSave = new Map<string, KeychainApiKey>();
  const lost: string[] = [];
  const unknown: SavedLogin[] = [];
  let working: KeychainApiKey | undefined;
  for (const login of before.logins) {
    if (!login.key) lost.push(login.profile);
    else if (!login.hasProfile) unknown.push(login);
    else if (await ask(login.key)) {
      working ??= login.key;
      if (!login.isComplete) toSave.set(login.profile, login.key);
    } else lost.push(login.profile);
  }

  let vmKeys: VmKey[] | undefined;
  const readVmKeys = () => {
    vmKeys ??= parseKeys(deps.readKeys(name, callTime()) ?? '') ?? undefined;
    if (!vmKeys || vmKeys.some((key) => hasSecret(key.id, [...before.secrets, ...vmKeys!.map((k) => k.secret)]))) {
      throw new Error(`Could not read the keys in the VM '${name}'. Nothing was changed.`);
    }
    return vmKeys;
  };
  // A key in the credential store without a profile: nothing says which server
  // it is for, so it is not sent anywhere before it was found in the VM.
  for (const { profile, key, places } of unknown) {
    if (!readVmKeys().some(({ id, secret }) => id === key?.keyId && secret === key.secret)) {
      throw conflict(profile, `${places} has a key for it that is not one of the VM '${name}'`);
    }
    if (await ask(key!)) {
      working ??= key;
      toSave.set(profile, key!);
    } else lost.push(profile);
  }
  if (lost.length === 0 && toSave.size === 0) {
    return `The saved key for the VM '${name}' works. Nothing was changed.`;
  }

  let text = 'the working key of this computer';
  if (lost.length > 0 && !working) {
    const keys = readVmKeys();
    const secrets = [...before.secrets, ...keys.map((key) => key.secret)];
    const list = (some: VmKey[]) =>
      some.map((key) => ({ value: key.id, name: `${key.id}  ${describeKey(key, secrets)}` }));
    const listed = (some: VmKey[]) =>
      list(some)
        .map((line) => `  ${line.name}`)
        .join('\n');
    if (keys.length === 0) throw new Error(`The VM '${name}' has no key yet. ${makeKeyAdvice(name)}`);

    let id = keyId ?? (keys.length === 1 ? keys[0].id : undefined);
    if (!id) {
      if (!deps.choose) {
        throw new Error(`The VM '${name}' has ${keys.length} keys. Choose one with --key <id>:\n${listed(keys)}`);
      }
      const begin = performance.now();
      id = await deps.choose(name, list(keys));
      deadline += performance.now() - begin; // the time that a person needs does not count
    }
    const key = keys.find((candidate) => candidate.id === id);
    if (!key) throw new Error(`The VM '${name}' has no key with this id. It has:\n${listed(keys)}`);

    // The key is from this VM's disk, so a server that accepts it is this VM's.
    working = { keyId: key.id, secret: key.secret };
    text = `the key ${describeKey(key, secrets)}`;
    if (!(await ask(working))) {
      const accepted: VmKey[] = [];
      for (const other of keys) {
        if (other !== key && (await ask({ keyId: other.id, secret: other.secret }))) accepted.push(other);
      }
      throw new Error(
        accepted.length > 0
          ? `The VM '${name}' refused this key, so it was not saved. Choose one that it accepts with --key <id>:\n${listed(accepted)}`
          : `The VM '${name}' refuses every key that it has, so none was saved. ${restartAdvice(name)} Then run this again.\n` +
            `If it still refuses them, the last resort is a new VM: \`appliance vm reset --name ${vmNameArg(name)}\`. ` +
            'This deletes all apps and data in the VM.'
      );
    }
  }
  for (const profile of lost) toSave.set(profile, working!);

  const quoted = (names: Iterable<string>) => [...names].map((profile) => `'${profile}'`).join(' and ');
  saveVmLogins(name, url, toSave, before.seen, { outcome: 'The key was not saved.', storeOnly: true });
  const file = readProfilesStrict();
  for (const [profile, key] of toSave) {
    const now = readLogin(profile, file, url);
    if (!now.isComplete || now.key?.keyId !== key.keyId || now.key.secret !== key.secret) {
      throw new Error(
        `The key works, but a different one was read back from the profile '${profile}'. Run this again.`
      );
    }
  }
  return lost.length > 0
    ? `Saved ${text} for the VM '${name}' to the profile ${quoted(toSave.keys())}.`
    : `The saved key for the VM '${name}' works. The profile ${quoted(toSave.keys())} was not up to date and is repaired.`;
}

function makeKeyAdvice(name: string): string {
  try {
    readVmBootstrapToken(name);
    return `Make one with \`${startCommand(name)}\`.`;
  } catch {
    return `${restartAdvice(name)} This makes one.`;
  }
}

interface SavedLogin {
  profile: string;
  /** False when only the credential store of the system has something. */
  hasProfile: boolean;
  /** Undefined when it is lost. */
  key?: KeychainApiKey;
  /** Whether the profile says that it has this key, for the VM's address. */
  isComplete: boolean;
  /** Where the key is, to tell the person. */
  places: string;
}

interface Saved {
  seen: VmLogins;
  logins: SavedLogin[];
  secrets: string[];
}

/** The logins that a key of this VM is saved to, and every secret that this
 *  computer has, to never show one. Changes nothing, and refuses to go on when
 *  one of them is not the VM's, or is damaged or not the same everywhere. */
function readSaved(name: string, url: string): Saved {
  const seen = readVmLogins(name);
  const { file } = seen;
  checkVmLogins(name, file, 'Nothing was changed.');
  const logins = profilesForVm(name).map((profile) => readLogin(profile, file, url));
  const saved = [...Object.values(file.profiles), ...logins.map(({ key }) => key), readOldLogin()];
  const secrets = saved.flatMap((login) => (typeof login?.secret === 'string' && login.secret ? [login.secret] : []));
  return { seen, logins, secrets };
}

/** The login that old versions of the CLI use. Saving a key leaves it there
 *  when no profile has it. */
function readOldLogin(): { secret?: unknown } | null {
  try {
    return JSON.parse(fs.readFileSync(LEGACY_CREDENTIALS_FILE, 'utf8'));
  } catch {
    return null;
  }
}

function readLogin(profile: string, file: ProfilesFile, url: string): SavedLogin {
  const entry = file.profiles[profile];
  let found: SavedCredential[];
  try {
    found = savedCredentials(profile, entry ?? { keyId: '', secret: '', managed: 'cli' });
  } catch {
    throw new Error(
      `Could not read the saved key of the profile '${profile}', so nothing was changed. Run \`appliance doctor\` to find out why.`
    );
  }
  const places = [...new Set(found.map(({ place }) => place))].join(' and ');
  const damaged = found.find(({ key }) => !key);
  if (damaged) throw conflict(profile, `its key in ${damaged.place} is damaged`);
  const key = found[0]?.key ?? undefined;
  if (found.some((other) => other.key?.keyId !== key?.keyId || other.key?.secret !== key?.secret)) {
    throw conflict(
      profile,
      `there are different keys for it in ${places}`,
      'Run `appliance doctor --fix`, which keeps the one that works. '
    );
  }
  const isComplete = !!key && entry?.keyId === key.keyId && isVmLogin(entry.apiUrl, url);
  return { profile, hasProfile: entry !== undefined, key, isComplete, places };
}

function conflict(profile: string, what: string, advice = ''): Error {
  return new Error(
    `The profile '${profile}' is not clear: ${what}. Nothing was changed. ${advice}` +
      `If you do not need this login any more, remove it with \`appliance profile remove ${profile.includes(' ') ? `"${profile}"` : profile}\`, then run this again.`
  );
}
