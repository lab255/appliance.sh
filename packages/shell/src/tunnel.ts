/** Connections to servers inside a machine, over one shell in it. */

import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import type * as net from 'node:net';
import type * as readline from 'node:readline';
import { Duplex } from 'node:stream';
import { spawnProblem } from './problem.ts';
import { endGroup, spawnCli } from './session.ts';

/**
 * The other end, run by Node inside the machine. Each line is a connection's
 * number, what happens to it and any bytes: `o` open (with a port), `d` data,
 * `e` no more is coming, `x` gone; `q` ends it all. It is sent as text, so it uses nothing
 * from outside itself.
 */
function relay(ready: string, { connect }: typeof net, { createInterface }: typeof readline): void {
  const sockets = new Map<string, net.Socket>();
  const say = (id: string, what: string, more = '') => process.stdout.write(`${id} ${what} ${more}\n`);
  const lines = createInterface({ input: process.stdin, terminal: false });
  lines.on('line', (line) => {
    const [id, what, more] = line.split(' ');
    const socket = sockets.get(id);
    if (what === 'o') {
      // Whichever of 127.0.0.1 and ::1 the server listens on.
      const made = connect({ host: 'localhost', port: Number(more), autoSelectFamily: true, allowHalfOpen: true });
      sockets.set(id, made);
      made.on('data', (data) => say(id, 'd', data.toString('base64')));
      made.on('end', () => say(id, 'e'));
      made.on('error', () => undefined);
      made.on('close', () => {
        sockets.delete(id);
        say(id, 'x');
      });
    } else if (what === 'd') socket?.write(Buffer.from(more, 'base64'));
    else if (what === 'e') socket?.end();
    else if (what === 'x') socket?.destroy();
    else if (what === 'q') process.exit();
  });
  lines.on('close', () => process.exit());
  process.stdin.on('error', () => process.exit());
  process.stdout.write(`${ready}:ready\n`);
}

/**
 * Reads the relay from its first line and becomes it. Typed in one go, the
 * relay would be more than a terminal holds before its shell is reading.
 */
const loader = (token: string) =>
  `let b="";const i=process.stdin,f=d=>{b+=d;const n=b.indexOf("\\n");if(n<0)return;i.off("data",f);i.pause();` +
  `(0,eval)(Buffer.from(b.slice(0,n),"base64").toString())("${token}",require("net"),require("readline"))};` +
  `i.setEncoding("utf8").on("data",f);console.log("${token}"+":loader")`;

class Line extends Duplex {
  private readonly say: (what: string, more?: string) => void;
  constructor(say: (what: string, more?: string) => void) {
    super();
    this.say = say;
  }
  override _read(): void {}
  override _write(chunk: Buffer, _encoding: string, done: () => void): void {
    this.say('d', chunk.toString('base64'));
    done();
  }
  override _final(done: () => void): void {
    this.say('e');
    done();
  }
  override _destroy(error: Error | null, done: (error: Error | null) => void): void {
    this.say('x');
    done(error);
  }
}

export class Tunnel {
  private readonly child: ChildProcessWithoutNullStreams;
  private readonly lines = new Map<string, Line>();
  private readonly ready: Promise<void>;
  private next = 1;
  ended = false;

  constructor(cli: string[], machine: string, patience = 20_000) {
    this.child = spawnCli(cli, ['vm', 'dev', 'shell', '--name', machine]);
    const token = randomBytes(9).toString('hex');
    this.ready = new Promise((resolve, reject) => {
      const timer = setTimeout(() => fail('it did not answer in time'), patience);
      const fail = (why: string) => {
        clearTimeout(timer);
        reject(new Error(`The project can’t be reached: ${why}`));
        this.close();
      };
      let rest = '';
      let up = false;
      this.child.stdout.setEncoding('utf8').on('data', (text: string) => {
        const all = (rest + text).split('\n');
        rest = all.pop()!;
        for (const line of all) {
          if (up) this.heard(line);
          else if (line.includes(`${token}:loader`)) {
            this.child.stdin.write(`${Buffer.from(`(${relay})`).toString('base64')}\n`);
          } else if (line.includes(`${token}:ready`)) {
            up = true;
            clearTimeout(timer);
            resolve();
          } else if (/node: (command )?not found/.test(line))
            fail('it has no Node yet. Its tools may still be installing');
        }
      });
      let said = '';
      this.child.stderr.setEncoding('utf8').on('data', (text: string) => (said = (said + text).slice(-400)));
      this.child.stdin.on('error', () => undefined);
      this.child.on('error', (error) => fail(spawnProblem(error)));
      this.child.on('close', () => fail(said.trim() || 'the connection to it ended'));
    });
    // Everyone who opens a line hears of it. Nobody may have yet.
    this.ready.catch(() => undefined);
    // Raw, so the terminal passes on every byte and has no longest line.
    this.child.stdin.write(`stty raw -echo; exec node -e '${loader(token)}'\n`);
  }

  /** Connect to a port of the machine's own localhost. */
  async connect(port: number): Promise<Duplex> {
    await this.ready;
    const id = String(this.next++);
    const line = new Line((what, more = '') => {
      if (!this.ended) this.child.stdin.write(`${id} ${what} ${more}\n`);
      if (what === 'x') this.lines.delete(id);
    });
    this.lines.set(id, line);
    this.child.stdin.write(`${id} o ${port}\n`);
    return line;
  }

  private heard(text: string): void {
    const [id, what, more] = text.trimEnd().split(' ');
    const line = this.lines.get(id);
    if (!line) return;
    if (what === 'd') line.push(Buffer.from(more, 'base64'));
    else if (what === 'e') line.push(null);
    else if (what === 'x') line.destroy();
  }

  close(): void {
    if (this.ended) return;
    this.ended = true;
    for (const line of this.lines.values()) line.destroy();
    // Told to leave, as a raw terminal has no end of input. What does not is ended.
    this.child.stdin.end('0 q\n');
    setTimeout(() => endGroup(this.child), 1000).unref();
  }
}
