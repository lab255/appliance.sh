/** Appliances installed on this computer, through `appliance runtime`. */

import { execFile } from 'node:child_process';
import { lstatSync } from 'node:fs';
import { lutimes, mkdir, rm, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { Unavailable, Unreachable, Unverified } from './host.ts';
import { spawnProblem } from './session.ts';
import type { Accepted, Browsed, Consent, Listing, Need, Owned, Question, Store, Tier, Unvouched } from './shelf.ts';
import { words } from './words.ts';

interface Entry {
  appId: string;
  name: string;
  version: string;
  description: string;
  license: string;
  categories: string[];
  publisher: { name: string; tier: Tier };
  bundle: { url: string };
}
interface Row {
  app: { appId: string; name: string; version: string; publisher: { name: string; tier: string } };
  descriptor: { ui: { type: string }; state: string; exitCode?: number };
}
type Grant = { id: string } & (
  | { control: 'egress-host'; value: { host: string } }
  | { control: 'mount'; value: { name: string; source: string; access: string } }
  | { control: 'published-port'; value: { name: string } }
  | { control: 'resources'; value: { cpus?: number; memoryMib?: number; diskGib?: number } }
);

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
    const { name, publisher, signature } = JSON.parse(json) as Record<string, string>;
    return { about: 'publisher', name, publisher, signed: signature === 'valid' };
  }
  const { appId, grants, requiredGrantIds } = JSON.parse(json) as {
    appId: string;
    grants: Grant[];
    requiredGrantIds: string[];
  };
  const needs = grants.map(
    (grant): Need => ({ id: grant.id, text: needText(grant), required: requiredGrantIds.includes(grant.id) })
  );
  return { about: 'needs', name: appId, needs };
}

/** `out`: what it wrote besides its error, to standard output. */
class CommandError extends Error {
  readonly out: string;
  constructor(message: string, out: string) {
    super(message);
    this.out = out;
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

export class DesktopStore implements Store {
  private readonly cli: string[];
  /**
   * This file is there from when a list could not be verified until a later
   * check worked, for every window and after a restart. It only turns getting
   * apps off: what is trusted does not depend on it.
   */
  private readonly refusal: string;
  /** It could not be kept, so only this window knows. */
  private unkept = false;
  private browsing = 0;
  constructor(cli: string[], refusal: string) {
    this.cli = cli;
    this.refusal = refusal;
  }

  /** Read each time, as another window may have been told. */
  refused(): boolean {
    return this.unkept || this.refusedAt() !== null;
  }
  /** In milliseconds. If that can't be read, it counts as refused. */
  private refusedAt(): number | null {
    try {
      return Math.floor(lstatSync(this.refusal).mtimeMs);
    } catch (error) {
      return ['ENOENT', 'ENOTDIR'].includes((error as NodeJS.ErrnoException).code ?? '') ? null : Infinity;
    }
  }

  private async refuse(): Promise<void> {
    const now = new Date();
    try {
      await mkdir(dirname(this.refusal), { recursive: true, mode: 0o700 });
      // Never through a link. If it is there, it is as of now.
      await writeFile(this.refusal, '', { flag: 'wx' }).catch((error) => {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
        return lutimes(this.refusal, now, now);
      });
    } catch {
      this.unkept = true;
    }
  }

  /** A check that was `started` then has worked. What was refused since is still refused. */
  private async accept(started: number): Promise<void> {
    this.unkept = false;
    const at = this.refusedAt();
    // One from the future is from a clock that was wrong, and would never end.
    if (at === null || (at > started && at <= Date.now())) return;
    // If it can't be removed, it stays refused.
    await rm(this.refusal, { force: true }).catch(() => undefined);
  }

  private run(...args: string[]): Promise<string> {
    return this.tell('', ...args);
  }
  /** `input`: what it reads. */
  private tell(input: string, ...args: string[]): Promise<string> {
    const [command, ...rest] = this.cli;
    // A stop waits up to 20 minutes for a start.
    const timeout = args[0] === 'stop' ? 1_260_000 : 600_000;
    const options = { maxBuffer: 32 << 20, timeout, env: { ...process.env, NO_COLOR: '1' } };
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
    const [turn, started] = [++this.browsing, Date.now()];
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
      })
    );
    // An answer that was overtaken by a later one is not shown, and does not count here either.
    if (turn === this.browsing) {
      if (!problem) await this.accept(started);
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
      publisher: app.publisher.name,
      tier: tier(app.publisher.tier),
      running: ['starting', 'running', 'degraded'].includes(state),
      ...(state === 'failed' || (state === 'exited' && exitCode)
        ? { trouble: exitCode ? { exit: exitCode } : {} }
        : {}),
      opens: ui.type === 'web',
    }));
  }

  async install(source: string, { unknown, needs }: Consent): Promise<Question | null> {
    if (source.startsWith('-')) throw new Error(words.app.notAFile);
    // Here, as everything that gets an app comes by: each window, and each answer to a question.
    const allowed = () => {
      if (DOWNLOADED.test(source) && this.refused()) throw new Unverified(words.browse.unverified);
    };
    allowed();
    const agreed = [
      ...(unknown ? ['--accept-unknown-publisher'] : []),
      ...(needs ? ['--grant-selection', ...needs.flatMap((id) => ['--grant-id', id])] : []),
    ];
    try {
      await this.run('install', source, '--json', '--desktop', ...agreed);
      return null;
    } catch (error) {
      const question = questionIn((error as Error).message);
      if (!question) throw error;
      // It may have been refused while this was being read.
      allowed();
      return question;
    }
  }

  async open(id: string, accepted?: Accepted): Promise<string | Unvouched> {
    let said: string;
    try {
      // Read only if it is written like this, with the subject as it came.
      const answer = accepted ? JSON.stringify({ subject: accepted.subject, remember: accepted.remember }) : '';
      const reads = accepted ? ['--answer-stdin'] : [];
      said = await this.tell(answer, 'open', id, '--print', '--json-question', ...reads);
    } catch (error) {
      const unvouched = error instanceof CommandError ? unvouchedIn(error.out) : null;
      if (unvouched) return unvouched;
      throw error;
    }
    const url = said.trim().split('\n').pop() ?? '';
    if (!/^http:\/\/127\.0\.0\.1:\d+\//.test(url)) throw new Error(words.app.noPage);
    return url;
  }
  async stop(id: string): Promise<void> {
    await this.run('stop', id);
  }
  async uninstall(id: string): Promise<void> {
    await this.run('uninstall', id);
  }
}
