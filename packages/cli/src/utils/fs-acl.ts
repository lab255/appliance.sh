import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

export interface WindowsAclOptions {
  /** Give child files and directories the same owner-only ACL. */
  directory?: boolean;
}

/** A SID has at most 184 characters, a command line 32,767. */
const ACCOUNTS_PER_CALL = 50;

/** For one call, which takes much less than a second. Others can wait for a lock meanwhile. */
const LIMIT_SECONDS = 30;

function run(command: 'whoami' | 'icacls', args: string[], p: string) {
  const options = { encoding: 'utf8', windowsHide: true, timeout: LIMIT_SECONDS * 1000 } as const;
  const result = spawnSync(command, args, options);
  if (result.error) {
    const isLate = (result.error as NodeJS.ErrnoException).code === 'ETIMEDOUT';
    const why = isLate ? `${command} did not answer within ${LIMIT_SECONDS} seconds` : result.error.message;
    throw new Error(`cannot restrict ${p}: ${why}`);
  }
  return result;
}

function currentWindowsSid(p: string): string {
  const result = run('whoami', ['/user', '/fo', 'csv', '/nh'], p);
  if (result.status !== 0) {
    throw new Error(`cannot restrict ${p}: whoami failed: ${(result.stderr || result.stdout).trim()}`);
  }

  const row = result.stdout.trim().split(/\r?\n/, 1)[0] ?? '';
  const fields: string[] = [];
  let field = '';
  let quoted = false;
  for (let index = 0; index < row.length; index += 1) {
    const char = row[index]!;
    if (char === '"') {
      if (quoted && row[index + 1] === '"') {
        field += '"';
        index += 1;
      } else {
        quoted = !quoted;
      }
    } else if (char === ',' && !quoted) {
      fields.push(field);
      field = '';
    } else {
      field += char;
    }
  }
  fields.push(field);
  const sid = fields.find((value) => /^S-\d+(?:-\d+)+$/i.test(value.trim()))?.trim();
  if (!sid) throw new Error(`cannot restrict ${p}: whoami returned no valid user SID`);
  return sid;
}

function runIcacls(p: string, args: string[], action: string): string {
  const result = run('icacls', [p, ...args], p);
  if (result.status !== 0) {
    throw new Error(`cannot restrict ${p}: ${action}: ${(result.stderr || result.stdout).trim()}`);
  }
  return result.stdout;
}

/** The DACL as SDDL: accounts as SIDs, whatever the language of Windows. */
function windowsDacl(p: string): string {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'appliance-acl-'));
  try {
    const saved = path.join(directory, 'acl');
    runIcacls(p, ['/save', saved], 'read the ACEs');
    // The first line is the file's name.
    return fs.readFileSync(saved, 'utf16le').trim().split(/\r?\n/).pop()!;
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
}

/** The account of every ACE. SDDL has short names for well-known accounts. */
export function daclAccounts(dacl: string): string[] {
  return [...new Set([...dacl.matchAll(/\([^;()]*(?:;[^;()]*){4};([^;()]+)/g)].map((ace) => ace[1]!))];
}

/** Protected, and exactly one full-access entry for each accepted account. */
export function isOwnerOnlyDacl(dacl: string, sid: string, directory = false): boolean {
  const aces = /^D:P(?:AI|AR)*((?:\([^()]*\))+)$/.exec(dacl)?.[1]?.slice(1, -1).split(')(');
  // The built-in Administrator can be the current user.
  const user = sid.endsWith('-500') && aces?.some((ace) => ace.endsWith(';LA')) ? 'LA' : sid;
  const accounts = new Set([user === 'S-1-5-18' ? 'SY' : user, 'SY', 'BA']);
  const expected = [...accounts].map((account) => `A;${directory ? 'OICI' : ''};FA;;;${account}`);
  return aces?.sort().join() === expected.sort().join();
}

/** Remove every account's grants (g) or denials (d), and grant the accepted ones again. */
function removeAces(p: string, kind: 'g' | 'd', dacl: string, grant: string[]): void {
  const accounts = daclAccounts(dacl).map((account) => `*${account}`);
  // In groups, because Windows limits the length of a command line.
  for (let start = 0; start < accounts.length; start += ACCOUNTS_PER_CALL) {
    const group = accounts.slice(start, start + ACCOUNTS_PER_CALL);
    try {
      runIcacls(p, [`/remove:${kind}`, ...group, ...grant], 'replace the other ACEs with the accepted ones');
    } catch {
      // icacls gives no reason, for a deleted account say. The caller checks what is left.
    }
  }
}

/**
 * Windows analogue of chmod 0600/0700: protect the DACL and retain exactly the
 * current user, SYSTEM, and Administrators. The two privileged principals can
 * take ownership regardless of the DACL. Secret-file callers let errors
 * propagate; directory callers may catch and warn because a secret's file is
 * restricted itself before anything is written to it.
 *
 * Other processes use these files meanwhile, so every icacls call must leave
 * the current user its access: one call writes the DACL once.
 */
export function restrictWindowsAcl(p: string, options: WindowsAclOptions = {}): void {
  if (process.platform !== 'win32') return;
  const sid = currentWindowsSid(p);
  const permission = options.directory ? '(OI)(CI)F' : 'F';
  const accepted = [...new Set([sid, 'S-1-5-18', 'S-1-5-32-544'])];
  const grant = ['/grant:r', ...accepted.map((account) => `*${account}:${permission}`)];
  runIcacls(p, ['/setowner', `*${sid}`], `set owner to *${sid}`);
  runIcacls(p, ['/inheritance:r', ...grant], 'remove inherited ACEs and grant the accepted accounts access');

  let dacl = windowsDacl(p);
  if (isOwnerOnlyDacl(dacl, sid, options.directory)) return;
  // /grant:r leaves other accounts' entries, and denials. A denial can be all
  // that keeps an account out of a wider grant, so every grant goes first.
  removeAces(p, 'g', dacl, grant);
  dacl = windowsDacl(p);
  if (isOwnerOnlyDacl(dacl.replace(/\(D;[^()]*\)/g, ''), sid, options.directory)) {
    if (isOwnerOnlyDacl(dacl, sid, options.directory)) return;
    removeAces(p, 'd', dacl, grant);
    dacl = windowsDacl(p);
    if (isOwnerOnlyDacl(dacl, sid, options.directory)) return;
  }
  throw new Error(`cannot restrict ${p}: other access entries are still there: ${dacl}`);
}

/** Create an owner-only directory, warning if Windows cannot tighten its ACL. */
export function ensurePrivateDirectory(p: string): void {
  fs.mkdirSync(p, { recursive: true, mode: 0o700 });
  fs.chmodSync(p, 0o700);
  try {
    restrictWindowsAcl(p, { directory: true });
  } catch (cause) {
    const detail = cause instanceof Error ? cause.message : String(cause);
    console.warn(`Warning: ${detail}`);
  }
}

/**
 * Put `value` in `file`, through a new file that is empty until only the
 * accepted accounts can open it. On Windows a program that opened the file
 * earlier could still read it, so the file is made in a folder that is already
 * restricted. On any error `file` stays as it was.
 *
 * On Windows the rights are set and checked. On macOS and Linux the file has
 * mode 0600 from the start; an access list that it inherits from a folder is
 * not looked at.
 */
export function writeSecretFile(file: string, value: string | Buffer, options: { replace?: boolean } = {}): void {
  const directory = fs.mkdtempSync(`${file}.`);
  try {
    restrictWindowsAcl(directory, { directory: true });
    const temporary = path.join(directory, 'new');
    const descriptor = fs.openSync(temporary, 'wx', 0o600);
    try {
      fs.chmodSync(temporary, 0o600);
      restrictWindowsAcl(temporary);
      fs.writeFileSync(descriptor, value);
      fs.fsyncSync(descriptor);
    } finally {
      fs.closeSync(descriptor);
    }
    // Both keep the rights of the new file. A link fails if `file` exists.
    if (options.replace === false) fs.linkSync(temporary, file);
    else fs.renameSync(temporary, file);
  } finally {
    // Never an error: `file` may be in place already, and if not, the first
    // error is the one that counts.
    try {
      fs.rmSync(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    } catch (cause) {
      console.warn(`Warning: could not remove ${directory}: ${cause instanceof Error ? cause.message : String(cause)}`);
    }
  }
}
