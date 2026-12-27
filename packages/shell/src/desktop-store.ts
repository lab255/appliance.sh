/** Appliances installed on this computer, through `appliance runtime`. */

import { execFile } from 'node:child_process';
import { spawnProblem } from './session.ts';
import type { Accepted, Consent, Listing, Need, Owned, Question, Store, Tier, Unvouched } from './shelf.ts';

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
      return `Connect to ${grant.value.host}`;
    case 'mount': {
      const { name, source, access } = grant.value;
      if (source !== 'host') return `Keep files of its own (${name})`;
      return `${access === 'read-only' ? 'Read' : 'Read and change'} a folder on this computer (${name})`;
    }
    case 'published-port':
      return `Be reached from this computer (${grant.value.name})`;
    case 'resources': {
      const { cpus, memoryMib, diskGib } = grant.value;
      const parts = [
        cpus && `${cpus} ${cpus === 1 ? 'processor' : 'processors'}`,
        memoryMib && `${memoryMib} MB of memory`,
        diskGib && `${diskGib} GB of disk`,
      ];
      return `Use up to ${parts.filter(Boolean).join(', ')}`;
    }
    default:
      // A newer `appliance` than this. Say what it is called, not that it is nothing.
      return `Something this version can’t explain: ${(grant as Grant).id}`;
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
          return reject(new Error(spawnProblem(error as NodeJS.ErrnoException)));
        reject(new CommandError(err.trim() || out.trim() || 'it did not say why', out));
      });
      child.stdin?.on('error', () => undefined).end(input);
    });
  }

  async browse(): Promise<{ listings: Listing[]; stale: boolean }> {
    const { entries, stale } = JSON.parse(await this.run('search', '--json')) as { entries: Entry[]; stale: boolean };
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
    return { listings, stale };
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
        ? { trouble: `It stopped by itself${exitCode ? ` · exit ${exitCode}` : ''}` }
        : {}),
      opens: ui.type === 'web',
    }));
  }

  async install(source: string, { unknown, needs }: Consent): Promise<Question | null> {
    if (source.startsWith('-')) throw new Error('that is not a file');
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
    if (!/^http:\/\/127\.0\.0\.1:\d+\//.test(url)) throw new Error('It has no page to show.');
    return url;
  }
  async stop(id: string): Promise<void> {
    await this.run('stop', id);
  }
  async uninstall(id: string): Promise<void> {
    await this.run('uninstall', id);
  }
}
