/** Appliances installed on this computer, through `appliance runtime`. */

import { execFile } from 'node:child_process';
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

export class DesktopStore implements Store {
  private readonly cli: string[];
  constructor(cli: string[]) {
    this.cli = cli;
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
    const said = await this.run('search', '--json').catch((error) => {
      throw noCatalogue(error);
    });
    const { entries, stale, verifiedAt, problem } = JSON.parse(said) as {
      entries: Entry[];
      stale: boolean;
      verifiedAt?: string;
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
    const checked = Date.parse(verifiedAt ?? '');
    return {
      listings,
      stale,
      refused: problem === 'unverified',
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
    const agreed = [
      ...(unknown ? ['--accept-unknown-publisher'] : []),
      ...(needs ? ['--grant-selection', ...needs.flatMap((id) => ['--grant-id', id])] : []),
    ];
    try {
      await this.run('install', source, '--json', '--desktop', ...agreed);
      return null;
    } catch (error) {
      const question = questionIn((error as Error).message);
      if (question) return question;
      throw error;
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
