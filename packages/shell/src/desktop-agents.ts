/** The agents of this computer: the `appliance` command's own, bb and herdr. */

import { execFile, type ChildProcess } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { AgentId, AgentState } from './agents.ts';

const HERDR_AGENTS = [
  { id: 'claude', title: 'Claude Code' },
  { id: 'codex', title: 'Codex' },
];
const KINDS: Record<string, string> = {
  'api-key': 'Connected with an API key',
  oauth: 'Connected with your Claude account',
};

class Missing extends Error {}

export class DesktopAgents {
  private readonly running = new Set<ChildProcess>();
  private readonly cli: string[];
  /** Where bb's and herdr's agents get a folder of their own. */
  private readonly folder: string;

  private readonly home: string;

  constructor(cli: string[], home: string) {
    this.cli = cli;
    this.home = home;
    this.folder = join(home, '.appliance', 'shell-agents');
  }

  private exec([command, ...args]: string[], input = '', timeout = 20_000): Promise<string> {
    return new Promise((resolve, reject) => {
      const options = { timeout, maxBuffer: 16 << 20, env: { ...process.env, NO_COLOR: '1' } };
      const child = execFile(command, args, options, (error, out, err) => {
        this.running.delete(child);
        if (!error) return resolve(out);
        if ((error as NodeJS.ErrnoException).code === 'ENOENT')
          return reject(new Missing(`${command} is not installed`));
        if (error.killed) return reject(new Error('it did not answer in time'));
        // The error alone would repeat the whole command line.
        const said = err.trim() || out.trim();
        reject(new Error(said.split('\n').slice(-3).join('\n').slice(-400) || `it ended with code ${error.code}`));
      });
      this.running.add(child);
      child.stdin?.on('error', () => undefined).end(input);
    });
  }

  private readonly bb = (...args: string[]) => [process.env.BB_CLI || 'bb', ...args];

  async states(): Promise<AgentState[]> {
    return (await Promise.all([this.own(), this.bbState(), this.herdrState()])).flat();
  }

  private async own(): Promise<AgentState[]> {
    const ids: AgentId[] = ['claude-code', 'codex'];
    try {
      const found = JSON.parse(await this.exec([...this.cli, 'agent', 'status', '--json'])) as {
        type: string;
        connected: string | null;
      }[];
      return ids.map((id) => {
        const kind = found.find((a) => a.type === id)?.connected;
        return { id, ready: !!kind, detail: kind ? (KINDS[kind] ?? 'Connected') : 'Not connected' };
      });
    } catch (error) {
      return ids.map((id) => ({ id, ready: false, detail: `Can’t tell: ${(error as Error).message}` }));
    }
  }

  /**
   * This computer, as bb knows it. bb may run agents on several, and only
   * one here can reach the appliance.
   */
  private async bbMachine(): Promise<string> {
    const known = JSON.parse(await this.exec(this.bb('machine', 'list', '--json'))) as { id: string }[];
    const all = join(this.home, '.bb-machines');
    const folders = [join(this.home, '.bb'), ...(await readdir(all).catch(() => [])).map((name) => join(all, name))];
    if (process.env.BB_DATA_DIR) folders.unshift(process.env.BB_DATA_DIR);
    for (const folder of folders) {
      const id = (await readFile(join(folder, 'host-id'), 'utf8').catch(() => '')).trim();
      if (known.some((machine) => machine.id === id)) return id;
    }
    throw new Error('this computer is not one of its machines');
  }

  private async bbState(): Promise<AgentState> {
    try {
      await this.bbMachine();
      const all = JSON.parse(await this.exec(this.bb('project', 'list', '--json'))) as { id: string; name: string }[];
      return {
        id: 'bb',
        ready: true,
        detail: 'Connected',
        choices: all.map(({ id, name }) => ({ id, title: name })),
      };
    } catch (error) {
      return { id: 'bb', ready: false, detail: absent(error) };
    }
  }

  private async herdrState(): Promise<AgentState> {
    try {
      await this.exec(['herdr', 'status', 'server']);
      return { id: 'herdr', ready: true, detail: 'Connected', choices: HERDR_AGENTS };
    } catch (error) {
      return { id: 'herdr', ready: false, detail: absent(error) };
    }
  }

  /** Keep a key on this computer. It goes in through a pipe, never on a command line of ours. */
  async connect(id: AgentId, key: string): Promise<void> {
    await this.exec([...this.cli, 'agent', 'login', '--type', id], key);
  }
  async disconnect(id: AgentId): Promise<void> {
    await this.exec([...this.cli, 'agent', 'logout', '--type', id]);
  }

  /** Have the machine let the agent use its key. Returns the command that starts it there. */
  async prepare(machine: string, id: AgentId, task: string): Promise<string> {
    const out = await this.exec([...this.cli, 'agent', 'prepare', '--type', id, '--vm', machine, '--task', task]);
    const { run } = JSON.parse(out.trim().split('\n').pop() ?? '') as { run: string };
    return run;
  }

  /** Give it to bb or herdr. Resolves once they have it; `done` when their agent has finished. */
  async handOff(
    name: string,
    id: AgentId,
    pick: string,
    title: string,
    prompt: string
  ): Promise<{ done: Promise<void> }> {
    const HOUR = 3_600_000;
    // A folder with none of the project in it: its files are inside the appliance.
    const folder = join(this.folder, name);
    await mkdir(folder, { recursive: true });
    if (id === 'bb') {
      const where = ['--project', pick, '--machine', await this.bbMachine(), '--environment', folder];
      const spawn = ['thread', 'spawn', ...where, '--title', title];
      const out = await this.exec(this.bb(...spawn, '--prompt-file', '-', '--json'), prompt, 60_000);
      const thread = (JSON.parse(out) as { id: string }).id;
      return { done: this.exec(this.bb('thread', 'wait', thread, '--timeout', '1h'), '', HOUR).then(() => undefined) };
    }
    // In a file, as what is typed into an agent's terminal is best one line.
    await writeFile(join(folder, 'comments.md'), prompt);
    const made = await this.exec(['herdr', 'workspace', 'create', '--cwd', folder, '--label', title, '--no-focus']);
    const pane = (JSON.parse(made) as { result: { root_pane: { pane_id: string } } }).result.root_pane.pane_id;
    const agent = `a-${name.slice(0, 20)}-${randomBytes(3).toString('hex')}`;
    await this.exec(['herdr', 'agent', 'start', agent, '--kind', pick, '--pane', pane], '', 45_000);
    const ask = 'Read comments.md in this folder and do what it asks.';
    return { done: this.exec(['herdr', 'agent', 'prompt', agent, ask, '--wait'], '', HOUR).then(() => undefined) };
  }

  /** Stop waiting for them. Their agents carry on. */
  close(): void {
    for (const child of this.running) child.kill();
  }
}

const absent = (error: unknown) =>
  error instanceof Missing ? 'Not installed' : `Can’t be reached: ${(error as Error).message}`;
