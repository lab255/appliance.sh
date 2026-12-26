/** Appliances installed on this computer, through `appliance runtime`. */

import { execFile } from 'node:child_process';
import { spawnProblem } from './session.ts';
import type { Consent, Listing, Need, Owned, Question, Store, Tier, Unknown } from './shelf.ts';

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

/** How `appliance runtime open` says that one of `ACCEPT` is needed. */
const UNVOUCHED = 'Unknown Publisher acknowledgement required';
const ACCEPT: Record<Unknown, string> = {
  once: '--accept-unknown-publisher',
  remember: '--remember-unknown-publisher',
};

export class DesktopStore implements Store {
  private readonly cli: string[];
  constructor(cli: string[]) {
    this.cli = cli;
  }

  private run(...args: string[]): Promise<string> {
    const [command, ...rest] = this.cli;
    const options = { maxBuffer: 32 << 20, timeout: 600_000, env: { ...process.env, NO_COLOR: '1' } };
    return new Promise((resolve, reject) => {
      const child = execFile(command, [...rest, 'runtime', ...args], options, (error, out, err) => {
        if (!error) return resolve(out);
        if ((error as NodeJS.ErrnoException).code === 'ENOENT')
          return reject(new Error(spawnProblem(error as NodeJS.ErrnoException)));
        reject(new Error(err.trim() || out.trim() || 'it did not say why'));
      });
      child.stdin?.on('error', () => undefined).end();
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

  async open(id: string, unknown?: Unknown): Promise<string | null> {
    let said: string;
    try {
      said = await this.run('open', id, '--print', ...(unknown ? [ACCEPT[unknown]] : []));
    } catch (error) {
      if (!unknown && (error as Error).message.includes(UNVOUCHED)) return null;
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
