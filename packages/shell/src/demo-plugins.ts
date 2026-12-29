import type { Start } from './extend.ts';
import type { Plugins } from './host.ts';
import { CODE_OFF, type Installed, type Picks, type Plugin } from './plugins.ts';
import { starter } from './sample-plugin.ts';

const POSTGRES: Plugin = {
  id: 'postgres',
  name: 'Postgres',
  about: 'A database for what you are building.',
  buttons: [
    { title: 'List Tables', run: 'psql -h localhost -c "\\dt" app', hint: 'See what is in it' },
    { title: 'Reset Database', run: 'dropdb app && createdb app', confirm: true },
  ],
  blocks: [
    { title: 'Database', kind: 'service', source: 'postgres -D .data', hint: 'Keep it running' },
    { title: 'Is it up?', kind: 'command', source: 'pg_isready -h localhost' },
  ],
  agents: [],
};
const OVERVIEW: Plugin = {
  id: 'overview',
  name: 'Overview',
  about: 'A page that lists what you are building, and a line that counts what is running.',
  buttons: [],
  blocks: [],
  agents: [],
  code: starter('Overview'),
};

/** Two samples: one that changes the window, and one that only adds commands. */
export class DemoPlugins implements Plugins {
  readonly plain = false;
  readonly code: boolean;
  private readonly all: Map<string, Installed>;
  private readonly kept = new Map<string, string>();
  private picked: Picks = {};
  /** `asked`: one with code is there, and waits for people to allow it. */
  constructor(code = true, asked = false) {
    this.code = code;
    const samples = code ? [OVERVIEW, POSTGRES] : [POSTGRES];
    this.all = new Map(samples.map((plugin) => [plugin.id, { id: plugin.id, on: true, plugin }]));
    if (asked && !code) this.all.set(OVERVIEW.id, { id: OVERVIEW.id, on: true, plugin: null, problem: CODE_OFF });
  }
  list = async (): Promise<Installed[]> => [...this.all.values()];
  async save(plugin: Plugin): Promise<void> {
    this.all.set(plugin.id, { id: plugin.id, on: this.all.get(plugin.id)?.on ?? true, plugin });
  }
  async turn(id: string, on: boolean): Promise<void> {
    const each = this.all.get(id);
    if (each) this.all.set(id, { ...each, on });
  }
  async remove(id: string): Promise<void> {
    this.all.delete(id);
  }
  picks = async (): Promise<Picks> => this.picked;
  async savePicks(picks: Picks): Promise<void> {
    this.picked = picks;
  }
  suspects = async (): Promise<string[]> => [];
  async load({ code }: Plugin): Promise<Start> {
    const url = `data:text/javascript,${encodeURIComponent(code!)}`;
    return ((await import(/* @vite-ignore */ url)) as { default: Start }).default;
  }
  readKept = async (id: string): Promise<string | null> => this.kept.get(id) ?? null;
  async writeKept(id: string, text: string): Promise<void> {
    this.kept.set(id, text);
  }
}
