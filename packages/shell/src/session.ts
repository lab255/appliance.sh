import { spawn, spawnSync, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import type { Sink } from './host.ts';
import { Framer, Plain } from './output.ts';

/** A terminal takes at most 4096 bytes a line, and drops the rest unasked. */
const LINE_LIMIT = 4000;

export const quoted = (text: string) => `'${text.replaceAll("'", "'\\''")}'`;

/** Run `appliance` in a process group of its own, so ending it ends its children. */
export function spawnCli(cli: string[], args: string[]): ChildProcessWithoutNullStreams {
  const [command, ...rest] = cli;
  return spawn(command, [...rest, ...args], {
    // On Windows, detached is without a console, and each child would open one.
    detached: process.platform !== 'win32',
    windowsHide: true,
    env: { ...process.env, NO_COLOR: '1', TERM: 'dumb' },
  });
}

export function endGroup(child: { pid?: number; exitCode: number | null; signalCode: string | null }): void {
  // Once the leader is reaped, the number may belong to someone else.
  if (child.pid === undefined || child.exitCode !== null || child.signalCode !== null) return;
  if (process.platform === 'win32') {
    spawnSync('taskkill', ['/pid', String(child.pid), '/t', '/f'], { stdio: 'ignore', windowsHide: true });
    return;
  }
  try {
    process.kill(-child.pid, 'SIGKILL');
  } catch {
    // It ended by itself just now.
  }
}

/** What a spawn failure means to someone who has not read the code. */
export function spawnProblem(error: NodeJS.ErrnoException): string {
  return error.code === 'ENOENT' ? 'The appliance command was not found on this computer.' : error.message;
}

/**
 * A shell inside an appliance, over `appliance vm dev shell`: a terminal
 * whose bytes come through our pipes. Its prompt is replaced by a marker,
 * so each command's end, exit code and folder can be told apart from what
 * the command prints.
 */
export class Session {
  private readonly child: ChildProcessWithoutNullStreams;
  private ready = false;
  private asked = false;
  /** What it printed before it was ready: shown only if it never is. */
  private early = '';
  private waiting: string | null = null;
  private sink: Sink | null = null;
  private readonly onIdle: (session: Session) => void;
  private leaving = false;
  ended = false;

  constructor(
    cli: string[],
    machine: string,
    /** Where in the machine's workspace to start; made if it is not there. */
    folder: string | null,
    /** Called after each command, with nothing running. */
    onIdle: (session: Session) => void = () => undefined
  ) {
    this.onIdle = onIdle;
    const token = randomBytes(9).toString('hex');
    const framer = new Framer(token);
    const plain = new Plain();
    this.child = spawnCli(cli, ['vm', 'dev', 'shell', '--name', machine]);
    const heard = (text: string) => {
      for (const piece of framer.push(text)) {
        if ('text' in piece) {
          const text = plain.push(piece.text);
          if (this.ready) this.sink?.write(text);
          else this.early += text;
        } else this.prompted(piece.code, piece.folder);
      }
    };
    this.child.stdout.setEncoding('utf8').on('data', heard);
    this.child.stderr.setEncoding('utf8').on('data', (text: string) => {
      if (this.ready) this.sink?.write(plain.push(text));
      else this.early += plain.push(text);
    });
    // The other side may go away while we write; its end says so.
    this.child.stdin.on('error', () => undefined);
    this.child.on('error', (error) => this.end(spawnProblem(error)));
    this.child.on('close', () => this.end());
    // Line editing would redraw what we type: off, in bash and in the
    // guest's own small shell. The prompt comes last, so it is seen once.
    this.child.stdin.write(
      [
        'stty -echo',
        'set +o emacs +o vi 2>/dev/null',
        'set +H 2>/dev/null',
        'export TERM=dumb NO_COLOR=1 PAGER=cat GIT_PAGER=cat GIT_TERMINAL_PROMPT=0',
        'unset PROMPT_COMMAND; PS2=',
        // Never carry on in another appliance's folder.
        ...(folder ? [`mkdir -p ${quoted(folder)} && cd ${quoted(folder)} || exit 1`] : []),
        `PS1="$(printf '\\036')${token}:\\$?:\\$PWD$(printf '\\036')"`,
        '',
      ].join('\n')
    );
  }

  /**
   * Run one command. Only one runs at a time: the caller waits for its
   * status. `alone` keeps an `exit` in it from ending this shell first, and
   * its code with it.
   */
  run(command: string, sink: Sink, alone = false): void {
    // Quoted, so an unfinished quote is the command's error and never
    // swallows what follows; with no input, so a command that asks gets an
    // end of file rather than our next line.
    const evaluated = `eval ${quoted(command)} </dev/null`;
    const line = alone ? `(${evaluated})\n` : `${evaluated}\n`;
    if (line.split('\n').some((part) => Buffer.byteLength(part) > LINE_LIMIT)) {
      sink.status({ is: 'failed', why: 'That command is too long. Put it in a file and run the file.' });
      return;
    }
    this.sink = sink;
    this.asked = false;
    sink.status({ is: 'running' });
    if (this.ready) this.child.stdin.write(line);
    else this.waiting = line;
  }

  /** Press Control-C in the terminal; the second time, end the session. */
  interrupt(): void {
    if (this.asked || !this.ready) return this.kill();
    this.asked = true;
    this.child.stdin.write('\x03');
  }

  /**
   * End the session and what it runs. Only going away is not enough: the
   * machine lets a command run on for 30 seconds after its terminal closes.
   */
  kill(): void {
    if (this.ended || this.leaving) return;
    this.leaving = true;
    if (!this.ready) return endGroup(this.child);
    this.leave();
    setTimeout(() => endGroup(this.child), 1000).unref();
  }

  /** Control-C, Control-\\ for what ignores that, then leave the shell. */
  private leave(): void {
    this.child.stdin.end('\x03\x1c\nexit\n');
  }

  private prompted(code: number, folder: string): void {
    if (!this.ready) {
      this.ready = true;
      this.early = '';
      if (this.waiting !== null) this.child.stdin.write(this.waiting);
      this.waiting = null;
      return;
    }
    if (this.leaving) return;
    const sink = this.sink;
    this.sink = null;
    sink?.folder?.(folder);
    sink?.status({ is: 'done', code: this.asked ? -1 : code });
    this.asked = false;
    this.onIdle(this);
  }

  private end(why?: string): void {
    if (this.ended) return;
    this.ended = true;
    const sink = this.sink;
    this.sink = null;
    if (!sink) return;
    if (!this.ready) {
      sink.write(this.early);
      sink.status({ is: 'failed', why: why ?? 'The shell did not start.' });
    } else {
      sink.write('\nThe shell ended. The next command starts a new one.\n');
      sink.status({ is: 'done', code: -1 });
    }
  }
}
