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

  private exec([command, ...args]: string[], input = '', timeout = 20_000, more = {}): Promise<string> {
    return new Promise((resolve, reject) => {
      const options = { timeout, maxBuffer: 16 << 20, env: { ...process.env, NO_COLOR: '1', ...more } };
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

  /** Run `bb`. `at` is where its server is, if it has to be told. */
  private readonly bb = (at: string | null, args: string[], input = '', timeout?: number): Promise<string> =>
    this.exec([process.env.BB_CLI || 'bb', ...args], input, timeout, at ? { BB_SERVER_URL: at } : {});

  /** The folders that bb may have here: of its own server, and of each server that this computer works for. */
  private async bbFolders(): Promise<string[]> {
    const all = join(this.home, '.bb-machines');
    const folders = [join(this.home, '.bb'), ...(await readdir(all).catch(() => [])).map((name) => join(all, name))];
    if (process.env.BB_DATA_DIR) folders.unshift(process.env.BB_DATA_DIR);
    return folders;
  }

  /**
   * Where bb's worker on this computer passes commands on to a server that is
   * elsewhere. bb tells only what it starts itself, and the port is another one
   * each time. So: what else the worker listens on here, and answers as bb.
   */
  private async bbDoor(): Promise<string | null> {
    for (const folder of await this.bbFolders()) {
      const own = Number(await readFile(join(folder, 'host-daemon-port'), 'utf8').catch(() => ''));
      const id = (await readFile(join(folder, 'host-id'), 'utf8').catch(() => '')).trim();
      if (!own || !id) continue;
      const ports = await this.besides(own).catch(() => []);
      for (const port of ports) {
        const at = `http://127.0.0.1:${port}`;
        const machines = await fetch(`${at}/api/v1/hosts`, { signal: AbortSignal.timeout(5000), redirect: 'error' })
          .then((answer) => answer.json() as Promise<unknown>)
          .catch(() => null);
        if (Array.isArray(machines) && machines.some((machine) => machine?.id === id)) return at;
      }
    }
    return null;
  }

  /** The other ports of this computer that the program which listens on `port` has. */
  private async besides(port: number): Promise<number[]> {
    if (process.platform === 'win32') {
      const all = (await this.exec(['netstat', '-ano', '-p', 'TCP']))
        .split('\n')
        .map((line) => /^\s*TCP\s+127\.0\.0\.1:(\d+)\s+0\.0\.0\.0:0\s.*?(\d+)\s*$/.exec(line))
        .flatMap((found) => (found ? [{ port: Number(found[1]), program: found[2] }] : []));
      const program = all.find((one) => one.port === port)?.program;
      return all.filter((one) => one.program === program && one.port !== port).map((one) => one.port);
    }
    // On a Mac it is where a terminal's path may not lead.
    const lsof = process.platform === 'darwin' ? '/usr/sbin/lsof' : 'lsof';
    const listens = [lsof, '-nP', '-a', '-sTCP:LISTEN'];
    const program = (await this.exec([...listens, `-iTCP@127.0.0.1:${port}`, '-t'])).trim().split('\n')[0];
    const names = await this.exec([...listens, '-iTCP@127.0.0.1', '-p', program, '-Fn']);
    return [...names.matchAll(/^n127\.0\.0\.1:(\d+)$/gm)].map((found) => Number(found[1])).filter((n) => n !== port);
  }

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
   * bb's server, and this computer as it knows it. bb may run agents on
   * several, and only one here can reach the appliance. The server that `bb`
   * finds by itself comes first; where it finds none, the one this computer works for.
   */
  private async bbHere(): Promise<{ at: string | null; machine: string }> {
    const list = (at: string | null) => this.bb(at, ['machine', 'list', '--json']);
    let at: string | null = null;
    const said = await list(null).catch(async (error) => {
      if (!(error instanceof Missing) && !process.env.BB_SERVER_URL) at = await this.bbDoor();
      if (!at) throw error;
      return list(at);
    });
    const known = JSON.parse(said) as { id: string }[];
    for (const folder of await this.bbFolders()) {
      const id = (await readFile(join(folder, 'host-id'), 'utf8').catch(() => '')).trim();
      if (known.some((machine) => machine.id === id)) return { at, machine: id };
    }
    throw new Error('this computer is not one of its machines');
  }

  private async bbState(): Promise<AgentState> {
    try {
      const { at } = await this.bbHere();
      const all = JSON.parse(await this.bb(at, ['project', 'list', '--json'])) as { id: string; name: string }[];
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
      const { at, machine } = await this.bbHere();
      const where = ['--project', pick, '--machine', machine, '--environment', folder];
      const spawn = ['thread', 'spawn', ...where, '--title', title];
      const out = await this.bb(at, [...spawn, '--prompt-file', '-', '--json'], prompt, 60_000);
      const thread = (JSON.parse(out) as { id: string }).id;
      return { done: this.bb(at, ['thread', 'wait', thread, '--timeout', '1h'], '', HOUR).then(() => undefined) };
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
