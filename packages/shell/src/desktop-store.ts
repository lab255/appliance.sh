/** Appliances installed on this computer, through `appliance runtime`. */

import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { lstatSync, readdirSync, statSync } from 'node:fs';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { Changed, Unavailable, Unreachable, Unverified, type Shown } from './host.ts';
import { spawnProblem } from './problem.ts';
import type {
  Accepted,
  Browsed,
  Consent,
  Listing,
  Need,
  Owned,
  Lacking,
  Permission,
  Permissions,
  Question,
  Store,
  Tier,
  Unvouched,
} from './shelf.ts';
import { words } from './words.ts';

interface Entry {
  appId: string;
  name: string;
  version: string;
  description: string;
  license: string;
  categories: string[];
  publisher: { name: string; tier: Tier };
  bundle: { url: string; digest: string };
}
interface Row {
  app: {
    appId: string;
    name: string;
    version: string;
    license: string;
    publisher: { name: string; tier: string };
    digest: string;
  };
  descriptor: { ui: { type: string }; state: string; exitCode?: number };
}
interface Entitlements {
  appId: string;
  state: string;
  installerId: string;
  grants: Grant[];
}
type Grant = { id: string } & (
  | { control: 'egress-host'; value: { host: string } }
  | { control: 'mount'; value: { name: string; source: string; access: string } }
  | { control: 'published-port'; value: { name: string } }
  | { control: 'resources'; value: { cpus?: number; memoryMib?: number; diskGib?: number } }
);

/** All that `needText` says is there. If not, it is not known what this is about. */
function isGrant(grant: Grant): boolean {
  const all = (...said: unknown[]) => said.every((each) => typeof each === 'string' && each);
  if (!all(grant.id, grant.control)) return false;
  switch (grant.control) {
    case 'egress-host':
      return all(grant.value.host);
    case 'mount':
      return all(grant.value.name, grant.value.source, grant.value.access);
    case 'published-port':
      return all(grant.value.name);
    case 'resources': {
      const { cpus, memoryMib, diskGib } = grant.value;
      const known = [cpus, memoryMib, diskGib].filter((each) => each !== undefined);
      return known.length > 0 && known.every((each) => Number.isFinite(each) && each > 0);
    }
    default:
      return true;
  }
}

/** What it is allowed to do, for someone who has never seen a manifest. */
export function needText(grant: Grant): string {
  switch (grant.control) {
    case 'egress-host':
      return words.asks.connect(grant.value.host);
    case 'mount': {
      const { name, source, access } = grant.value;
      if (source !== 'host') return words.asks.ownFiles(name);
      return words.asks.folder(name, access === 'read-only');
    }
    case 'published-port':
      return words.asks.reached(grant.value.name);
    case 'resources': {
      const { cpus, memoryMib, diskGib } = grant.value;
      const parts = [
        cpus && words.asks.processors(cpus),
        memoryMib && words.asks.memory(memoryMib),
        diskGib && words.asks.disk(diskGib),
      ];
      return words.asks.upTo(parts.filter((part) => typeof part === 'string'));
    }
    default:
      // A newer `appliance` than this. Say what it is called, not that it is nothing.
      return words.asks.unclear((grant as Grant).id);
  }
}

const tier = (from: string): Tier => (from === 'first-party' ? from : from === 'unknown' ? 'unknown' : 'known');

/** `CODE:{...}` in what the command says stands for a question, not a failure. */
export function questionIn(said: string): Question | null {
  const [, code, json] = /(UNKNOWN_PUBLISHER|ENTITLEMENT_GRANT_REQUIRED):(\{.*\})/.exec(said) ?? [];
  if (!code) return null;
  if (code === 'UNKNOWN_PUBLISHER') {
    const { name, publisher, signature, digest, replaces } = JSON.parse(json) as Record<string, string> & {
      replaces?: { name: string; version: string; digest: string } | null;
    };
    const asked: Question = {
      about: 'publisher',
      name,
      publisher,
      signed: signature === 'valid',
      ...(digest && { digest }),
    };
    // An older command does not say, and takes no answer about it.
    if (replaces === undefined) return asked;
    if (!replaces) return { ...asked, replaced: 'none' };
    return { ...asked, replaces: `${replaces.name} ${replaces.version}`, replaced: replaces.digest };
  }
  const { appId, digest, grants, requiredGrantIds } = JSON.parse(json) as {
    appId: string;
    /** An older command does not say. */
    digest?: string;
    grants: Grant[];
    requiredGrantIds: string[];
  };
  const needs = grants.map(
    (grant): Need => ({
      id: grant.id,
      text: needText(grant),
      required: requiredGrantIds.includes(grant.id),
      ...(isFolder(grant) ? { notYet: true } : {}),
    })
  );
  return { about: 'needs', name: appId, needs, ...(digest && { digest }) };
}

/**
 * A folder of this computer. `appliance` asks for one, but shares none with any app so far:
 * `unattachedMountWarnings` there says so each time an app starts.
 */
const isFolder = (grant: Grant) => grant.control === 'mount' && grant.value.source === 'host';

/** `out`: what it wrote besides its error, to standard output. `code`: the one in there, if there is one. */
class CommandError extends Error {
  readonly out: string;
  readonly code: unknown;
  constructor(message: string, out: string) {
    super(message);
    this.out = out;
    this.code = codeIn(out);
  }
}

/**
 * The question of `appliance runtime open --json-question` is all there is on
 * standard output. What an error says is no question, as it can quote any name.
 */
export function unvouchedIn(out: string): Unvouched | null {
  try {
    const { question, subject } = JSON.parse(out);
    if (question !== 'unknown-publisher') return null;
    const { name, publisher } = subject;
    return typeof name === 'string' && typeof publisher === 'string' ? { name, publisher, subject } : null;
  } catch {
    return null;
  }
}

/** The code of an error, which with `--json` is all there is on standard output. */
function codeIn(out: string): unknown {
  try {
    return JSON.parse(out).error.code;
  } catch {
    return null;
  }
}

/** What it refused to open an app without, which is not for the text of an error to say either. */
function lackingIn(out: string): Lacking | null {
  try {
    const { code, grant } = JSON.parse(out).error;
    return code === 'not-granted' && isGrant(grant) ? { lacks: needText(grant) } : null;
  } catch {
    return null;
  }
}

/**
 * Why there is no Catalogue, by the code of `appliance runtime search --json`.
 * One without a code is about something else, or from a command that has none yet.
 */
function noCatalogue(error: unknown): unknown {
  if (!(error instanceof CommandError)) return error;
  try {
    const { code } = JSON.parse(error.out).error;
    if (code === 'unverified') return new Unverified(error.message);
    if (code === 'unreachable') return new Unreachable(error.message);
  } catch {
    // Then it is not known why.
  }
  return error;
}

/** What `appliance runtime install` downloads, and not a file. Only the Catalogue says what may come from there. */
const DOWNLOADED = /^[a-z][a-z0-9+.-]*:\/\//i;

/** What a refusal is called. Any other file beside them is not ours, so it says nothing and stays. */
const REFUSAL = /^refused-[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;

/** What `appliance runtime open --print` said. An older command says only where the page is. */
export interface Opened {
  url: string;
  /** The app that it found: it takes a name as well as an id, in capitals or not. */
  appId?: string;
  /** See `DesktopStore.installation`. Left out if there is no record of it. */
  installation?: string;
}
export function openedIn(said: string): Opened {
  const last = said.trim().split('\n').pop() ?? '';
  return last.startsWith('{') ? { url: '', ...(JSON.parse(last) as Partial<Opened>) } : { url: last };
}

/** Where the pages of installed apps keep what they keep. */
export interface AppPages {
  storeOf(opened: Opened): Promise<string | null>;
  /** From a workspace. It may still be in another. */
  uninstalled(id: string): Promise<void>;
}

export class DesktopStore implements Store {
  private readonly cli: string[];
  /**
   * A folder with an empty file for each time that a list could not be
   * verified, for every window and after a restart. A check that worked removes
   * those that were there when it began, and no other. While one is left,
   * nothing is got from the Catalogue. What is trusted does not depend on it.
   */
  private readonly refusals: string;
  /** One could not be kept, so only this window knows. */
  private unkept = false;
  private browsing = 0;
  /** `checksDigests` found that it does. */
  private checks = false;
  private readonly pages?: AppPages;
  /** `cli`: how to run `appliance`, from this folder. */
  constructor(cli: string[], refusals: string, pages?: AppPages) {
    this.pages = pages;
    this.cli = cli.map((part, n) => {
      const isPath = n === 0 ? /[\\/]/.test(part) : statSync(part, { throwIfNoEntry: false })?.isFile();
      return isPath ? resolve(part) : part;
    });
    this.refusals = refusals;
  }

  /** Read each time, as another window may have been told. */
  refused(): boolean {
    return this.unkept || this.kept()?.length !== 0;
  }
  /** Null if that can't be read or is no folder, which counts as refused. A link is none, wherever it leads. */
  private kept(): string[] | null {
    try {
      if (!lstatSync(this.refusals).isDirectory()) return null;
      return readdirSync(this.refusals).filter((name) => REFUSAL.test(name));
    } catch (error) {
      return (error as NodeJS.ErrnoException).code === 'ENOENT' ? [] : null;
    }
  }

  private async refuse(): Promise<void> {
    try {
      if (!this.kept()) await rm(this.refusals, { force: true });
      await mkdir(this.refusals, { recursive: true, mode: 0o700 });
      await writeFile(join(this.refusals, `refused-${randomUUID()}`), '', { flag: 'wx' });
    } catch {
      this.unkept = true;
    }
  }

  /** A check has worked. `before`: what was kept when it began. What can't be removed stays refused. */
  private async accept(before: string[] | null): Promise<void> {
    this.unkept = false;
    // Or the link or file in its place. This removes no folder, so nothing that was refused since.
    const old = before ? before.map((name) => join(this.refusals, name)) : [this.refusals];
    await Promise.all(old.map((path) => rm(path, { force: true }).catch(() => undefined)));
  }

  private run(...args: string[]): Promise<string> {
    return this.tell('', args);
  }
  /** `input`: what it reads. `cwd`: the folder it runs in, if not this one. */
  private tell(input: string, args: string[], cwd?: string): Promise<string> {
    const [command, ...rest] = this.cli;
    // A stop waits up to 20 minutes for a start.
    const timeout = args[0] === 'stop' ? 1_260_000 : 600_000;
    const options = { maxBuffer: 32 << 20, timeout, env: { ...process.env, NO_COLOR: '1' }, cwd };
    return new Promise((resolve, reject) => {
      const child = execFile(command, [...rest, 'runtime', ...args], options, (error, out, err) => {
        if (!error) return resolve(out);
        if ((error as NodeJS.ErrnoException).code === 'ENOENT')
          return reject(new Unavailable(spawnProblem(error as NodeJS.ErrnoException)));
        reject(new CommandError(err.trim() || out.trim() || words.app.noReason, out));
      });
      child.stdin?.on('error', () => undefined).end(input);
    });
  }

  async browse(): Promise<Browsed> {
    const [turn, before] = [++this.browsing, this.kept()];
    const said = await this.run('search', '--json').catch(async (error) => {
      const why = noCatalogue(error);
      if (why instanceof Unverified && turn === this.browsing) await this.refuse();
      throw why;
    });
    const { entries, stale, fetchedAt, problem } = JSON.parse(said) as {
      entries: Entry[];
      stale: boolean;
      /** When it came from the catalogue. Its signature is checked each time, so that says nothing. */
      fetchedAt?: string;
      /** It is a saved list, as this was wrong with the one that should have come. */
      problem?: string;
    };
    const listings = entries.map(
      (e): Listing => ({
        id: e.appId,
        name: e.name,
        version: e.version,
        about: e.description,
        license: e.license,
        publisher: e.publisher.name,
        tier: e.publisher.tier,
        categories: e.categories,
        source: e.bundle.url,
        digest: e.bundle.digest,
      })
    );
    // An answer that was overtaken by a later one is not shown, and does not count here either.
    if (turn === this.browsing) {
      if (!problem) await this.accept(before);
      else if (problem === 'unverified') await this.refuse();
    }
    const checked = Date.parse(fetchedAt ?? '');
    return {
      listings,
      stale,
      saved: !!problem,
      refused: problem === 'unverified' || this.refused(),
      ...(Number.isNaN(checked) ? {} : { checked: new Date(checked) }),
    };
  }

  async installed(): Promise<Owned[]> {
    const rows = JSON.parse(await this.run('list', '--json')) as Row[];
    return rows.map(({ app, descriptor: { ui, state, exitCode } }) => ({
      id: app.appId,
      name: app.name,
      version: app.version,
      license: app.license,
      publisher: app.publisher.name,
      tier: tier(app.publisher.tier),
      digest: app.digest,
      running: ['starting', 'running', 'degraded'].includes(state),
      ...(state === 'failed' || (state === 'exited' && exitCode)
        ? { trouble: exitCode ? { exit: exitCode } : {} }
        : {}),
      opens: ui.type === 'web',
    }));
  }

  /** An older command knows no `--expect-digest`, and would install whatever is there. */
  private async checksDigests(): Promise<boolean> {
    return (this.checks ||= (await this.run('install', '--help')).includes('--expect-digest'));
  }

  async install(source: string, { unknown, replaced, needs, digest }: Consent): Promise<Question | null> {
    if (source.startsWith('-')) throw new Error(words.app.notAFile);
    // Here, as everything that gets an app comes by: each window, and each answer to a question.
    const allowed = () => {
      if (DOWNLOADED.test(source) && this.refused()) throw new Unverified(words.browse.unverified);
    };
    allowed();
    if (DOWNLOADED.test(source) && !digest) throw new Error(words.app.notAFile);
    if (digest && !(await this.checksDigests())) throw new Unavailable(words.states.oldCommand);
    // First, where a command that does not know it takes the digest for a file, and fails. It has a folder
    // of its own, as there can't be such a file in it.
    const only = digest ? ['--expect-digest', digest] : [];
    const from = digest && !DOWNLOADED.test(source) ? resolve(source) : source;
    const cwd = digest ? await mkdtemp(join(tmpdir(), 'appliance-install-')) : undefined;
    const agreed = [
      ...(unknown ? ['--accept-unknown-publisher'] : []),
      ...(unknown && replaced ? ['--expect-replaced', replaced] : []),
      ...(needs ? ['--grant-selection', ...needs.flatMap((id) => ['--grant-id', id])] : []),
    ];
    try {
      // Another window may have been told since.
      allowed();
      await this.tell('', ['install', ...only, from, '--json', '--desktop', ...agreed], cwd);
      return null;
    } catch (error) {
      if (error instanceof CommandError && error.code === 'changed') throw new Changed(words.page.changed);
      const question = questionIn((error as Error).message);
      if (!question) throw error;
      // It may have been refused while this was being read.
      allowed();
      if (!question.digest || (await this.checksDigests())) return question;
      // This command can't be told which file the answer is about.
      return { ...question, digest: undefined };
    } finally {
      if (cwd) await rm(cwd, { recursive: true, force: true }).catch(() => undefined);
    }
  }

  async open(id: string, accepted?: Accepted): Promise<Shown | Unvouched | Lacking> {
    let said: string;
    try {
      // Read only if it is written like this, with the subject as it came.
      const answer = accepted ? JSON.stringify({ subject: accepted.subject, remember: accepted.remember }) : '';
      const reads = accepted ? ['--answer-stdin'] : [];
      said = await this.tell(answer, ['open', id, '--print', '--json', '--json-question', ...reads]);
    } catch (error) {
      const instead = error instanceof CommandError ? (unvouchedIn(error.out) ?? lackingIn(error.out)) : null;
      if (instead) return instead;
      throw error;
    }
    const opened = openedIn(said);
    if (!/^http:\/\/127\.0\.0\.1:\d+\//.test(opened.url)) throw new Error(words.app.noPage);
    return { url: opened.url, store: (await this.pages?.storeOf(opened)) ?? null };
  }
  async stop(id: string): Promise<void> {
    await this.run('stop', id);
  }
  async permissions(id: string): Promise<Permissions> {
    const read = async (...args: string[]) => JSON.parse(await this.run('entitlements', ...args, '--json'));
    const [known, suggested] = (await Promise.all([read('list'), read('--suggest-revoke')])) as [
      Entitlements[],
      { appId: string; grant: Grant; lastUsedAt?: string }[],
    ];
    // It fails for one that nothing is known of.
    const history = known.some((r) => r.appId === id) ? ((await read('show', id)) as Entitlements[]) : [];
    const now = history.at(-1);
    if (now?.state !== 'installed') return { can: [], less: false };
    const can = now.grants.map((grant): Permission => {
      const unused = suggested.find((s) => s.appId === id && s.grant.id === grant.id);
      return {
        id: grant.id,
        text: needText(grant),
        // It starts only with all it asks for but its mounts.
        without: grant.control !== 'mount' ? 'closed' : isFolder(grant) ? 'works' : 'forgets',
        // Nothing keeps when it last used memory, so that always looks unused.
        ...(unused && grant.control !== 'resources'
          ? { unused: unused.lastUsedAt ? { since: new Date(unused.lastUsedAt) } : {} }
          : {}),
        ...(isFolder(grant) ? { notYet: true } : {}),
      };
    });
    // Each time it is installed has an id of its own, which stays when something is taken back.
    const had = history.filter((r) => r.installerId === now.installerId).flatMap((r) => r.grants);
    return { can, less: had.some(({ id }) => !now.grants.some((grant) => grant.id === id)) };
  }
  /**
   * Which installation of it this is: an update is the same one, if `appliance` lets it keep what the person
   * allowed, because it is known to be from the same publisher. Null if it is not installed.
   */
  async installation(id: string): Promise<string | null> {
    const all = JSON.parse(await this.run('entitlements', 'list', '--json')) as Entitlements[];
    const now = all.find((each) => each.appId === id);
    return now?.state === 'installed' ? now.installerId.split(':').at(-1)! : null;
  }
  async takeBack(id: string, permission: string): Promise<void> {
    await this.run('entitlements', 'revoke', id, permission, '--yes', '--json');
  }
  async uninstall(id: string): Promise<void> {
    await this.run('uninstall', id);
    // It is uninstalled, whatever becomes of this. What is left is removed as Appliance starts.
    await this.pages?.uninstalled(id).catch(() => undefined);
  }
}
