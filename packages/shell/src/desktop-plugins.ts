/** The plugins of this computer: a folder each, in `~/.appliance/shell-plugins`. */

import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { mkdir, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import type { Start } from './extend.ts';
import {
  HAS_CODE,
  PARTS,
  type Part,
  type Picks,
  isPluginId,
  parsePlugin,
  pluginJson,
  type Installed,
  type Plugin,
} from './plugins.ts';

/** As a dot is in no id, these are no plugins. */
const STATE = 'state.json';
const STARTING = 'starting.';
/** A plugin whose start ends Appliance does so within this. */
const SETTLED = 3000;

interface State {
  off: string[];
  /** Those of them that ended Appliance, until someone turns them on or off. */
  ended: string[];
  picks: Picks;
}

const absent = (error: unknown) => (error as NodeJS.ErrnoException).code === 'ENOENT';
async function maybe(path: string): Promise<string | undefined> {
  try {
    return await readFile(path, 'utf8');
  } catch (error) {
    if (absent(error)) return undefined;
    throw error;
  }
}
const alive = (pid: number) => {
  try {
    return process.kill(pid, 0);
  } catch {
    return false;
  }
};

export class DesktopPlugins {
  readonly plain = !!process.env.APPLIANCE_SHELL_PLAIN;
  private readonly folder: string;
  private readonly marks = new Set<string>();
  private closed = false;
  readonly code: boolean;
  /** Said of a plugin with code where it may have none. */
  private readonly why: string;
  constructor(home: string, code = true, why = HAS_CODE) {
    this.code = code;
    this.why = why;
    this.folder = join(home, '.appliance', 'shell-plugins');
  }

  where(id: string): string {
    if (!isPluginId(id)) throw new Error(`“${id}” is not a plugin’s id`);
    return join(this.folder, id);
  }

  private async state(): Promise<State> {
    const from = JSON.parse((await maybe(join(this.folder, STATE))) ?? '{}') as Partial<State>;
    const picks: Picks = {};
    for (const part of Object.keys(PARTS) as Part[]) {
      const pick = from.picks?.[part];
      if (typeof pick === 'string') picks[part] = pick;
    }
    const ids = (all: unknown): string[] => (Array.isArray(all) ? all.filter((id) => typeof id === 'string') : []);
    return { off: ids(from.off), ended: ids(from.ended), picks };
  }
  private async keep(change: Partial<State>): Promise<void> {
    await mkdir(this.folder, { recursive: true });
    const next = { ...(await this.state()), ...change };
    await this.put(join(this.folder, STATE), `${JSON.stringify(next, null, 2)}\n`);
  }

  /** One that can't be read is listed with the reason, and the others work. */
  async list(): Promise<Installed[]> {
    const found = await readdir(this.folder, { withFileTypes: true }).catch((error) => {
      if (absent(error)) return [];
      throw error;
    });
    const { off, ended } = await this.state();
    const ids = found.filter((each) => each.isDirectory() && isPluginId(each.name)).map((each) => each.name);
    return Promise.all(
      ids.sort().map(async (id) => {
        const on = !off.includes(id);
        try {
          const plugin = await this.open(this.where(id));
          if (plugin.id !== id) throw new Error(`its folder has to be called ${plugin.id}`);
          return { id, on, plugin, ...(!on && ended.includes(id) && { ended: true }) };
        } catch (error) {
          return { id, on, plugin: null, problem: (error as Error).message };
        }
      })
    );
  }

  /** Read the plugin in any folder. */
  async open(folder: string): Promise<Plugin> {
    const json = await maybe(join(folder, 'plugin.json'));
    if (json === undefined) throw new Error('there is no plugin.json in it');
    return this.allowed(parsePlugin(json, await maybe(join(folder, 'main.ts'))));
  }

  private allowed(plugin: Plugin): Plugin {
    if (!this.code && plugin.code !== undefined) throw new Error(this.why);
    return plugin;
  }

  private async put(path: string, text: string): Promise<void> {
    const temporary = `${path}.${process.pid}.tmp`;
    try {
      await writeFile(temporary, text);
      await rename(temporary, path);
    } catch (error) {
      await rm(temporary, { force: true });
      throw error;
    }
  }

  async save(plugin: Plugin): Promise<void> {
    const folder = this.where(this.allowed(plugin).id);
    await mkdir(folder, { recursive: true });
    // Without its manifest it is no plugin, so a crash in between leaves none that was not read.
    await rm(join(folder, 'plugin.json'), { force: true });
    if (plugin.code === undefined) await rm(join(folder, 'main.ts'), { force: true });
    else await this.put(join(folder, 'main.ts'), plugin.code);
    await this.put(join(folder, 'plugin.json'), pluginJson(plugin));
  }

  turn = (id: string, on: boolean): Promise<void> => this.set(id, on);
  private async set(id: string, on: boolean, ends = false): Promise<void> {
    const { off, ended } = await this.state();
    const but = (all: string[]) => all.filter((other) => other !== id);
    await this.keep({ off: on ? but(off) : [...but(off), id], ended: ends ? [...but(ended), id] : but(ended) });
  }

  /** What it keeps goes with it. */
  async remove(id: string): Promise<void> {
    await rm(this.where(id), { recursive: true, force: true });
    if ((await this.state()).off.includes(id)) await this.turn(id, true);
  }

  picks = async (): Promise<Picks> => (await this.state()).picks;
  savePicks = (picks: Picks): Promise<void> => this.keep({ picks });

  readKept = async (id: string): Promise<string | null> => (await maybe(join(this.where(id), 'kept'))) ?? null;
  writeKept = (id: string, text: string): Promise<void> => this.put(join(this.where(id), 'kept'), text);

  // -------------------------------------------------------------------------
  // Running code. A mark is left while a plugin starts. One left by an
  // Appliance that is gone means that it went while the plugin was starting.

  /** Turn off what ended Appliance last time, and return which. */
  async suspects(): Promise<string[]> {
    // Another Appliance's, which shares this folder and does run their code.
    if (!this.code) return [];
    const names = await readdir(this.folder).catch(() => []);
    const found: string[] = [];
    for (const name of names.filter((name) => name.startsWith(STARTING))) {
      const [, id, pid] = name.split('.');
      if (alive(Number(pid))) continue;
      rmSync(join(this.folder, name), { force: true });
      if (!isPluginId(id)) continue;
      await this.set(id, false, true);
      found.push(id);
    }
    return found;
  }

  async load(plugin: Plugin): Promise<Start> {
    // A mark that is left from now on would say that the plugin ended Appliance.
    if (this.closed) throw new Error('Appliance is closing');
    const file = join(this.where(this.allowed(plugin).id), 'main.ts');
    // What runs is what was read.
    if (readFileSync(file, 'utf8') !== plugin.code) throw new Error('main.ts was changed just now. Reload it');
    const mark = join(this.folder, `${STARTING}${plugin.id}.${process.pid}`);
    mkdirSync(this.folder, { recursive: true });
    writeFileSync(mark, '');
    this.marks.add(mark);
    setTimeout(() => this.settle(mark), SETTLED).unref();
    const version = createHash('sha256').update(plugin.code).digest('hex').slice(0, 16);
    return ((await import(`${pathToFileURL(file).href}?v=${version}`)) as { default: Start }).default;
  }
  private settle(mark: string): void {
    this.marks.delete(mark);
    rmSync(mark, { force: true });
  }
  close(): void {
    this.closed = true;
    for (const mark of [...this.marks]) this.settle(mark);
  }
}
