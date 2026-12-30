/**
 * Two programs of Appliance that ask each other things, over a pipe that only they have: the one that opens the
 * windows with its server for browsers, and with each window.
 */

import type { Duplex } from 'node:stream';

type Does = Record<string, (its: never, over: AbortSignal) => unknown>;
type Its<D extends Does, N extends keyof D> = Parameters<D[N]>[0];
type Value<D extends Does, N extends keyof D> = Awaited<ReturnType<D[N]>>;

export type Message =
  | { ask: string; id: number; its?: unknown }
  | { said: number; value?: unknown }
  /** It could not be done. */
  | { not: number; why: string }
  /** Whoever asked does not wait any more. */
  | { over: number };

/** Talk over a pipe, with a line for each message. */
export function talkOver<Mine extends Does, Theirs extends Does>(pipe: Duplex, does: Mine): Talk<Mine, Theirs> {
  const send = (message: Message) => void (pipe.writable && pipe.write(`${JSON.stringify(message)}\n`));
  const talk = new Talk<Mine, Theirs>(send, does);
  let rest = '';
  pipe.setEncoding('utf8');
  pipe.on('data', (some: string) => {
    const lines = (rest + some).split('\n');
    rest = lines.pop()!;
    try {
      for (const line of lines) talk.hear(JSON.parse(line) as Message);
    } catch {
      // It is no talk. Whoever waits is told that nobody is there.
      pipe.destroy();
    }
  });
  // The other side can be gone at any time.
  pipe.on('error', () => pipe.destroy());
  pipe.on('end', () => talk.end());
  pipe.on('close', () => talk.end());
  return talk;
}

/** `Mine` is what the other side can ask for, `Theirs` what it does. */
export class Talk<Mine extends Does, Theirs extends Does> {
  private readonly send: (message: Message) => void;
  private readonly does: Mine;
  private id = 0;
  private readonly waiting = new Map<number, { done(value: unknown): void; failed(error: Error): void }>();
  private readonly asked = new Map<number, AbortController>();
  private isOver = false;

  constructor(send: (message: Message) => void, does: Mine) {
    this.send = send;
    this.does = does;
  }

  /** `over`: the answer counts no more. */
  ask<N extends keyof Theirs & string>(name: N, its?: Its<Theirs, N>, over?: AbortSignal): Promise<Value<Theirs, N>> {
    return new Promise((done, failed) => {
      if (this.isOver || over?.aborted) return failed(new Error('nobody is there'));
      const id = ++this.id;
      const ends = () => {
        this.waiting.delete(id);
        this.send({ over: id });
        failed(new Error('it is over'));
      };
      const end =
        <T>(what: (its: T) => void) =>
        (its: T) => {
          this.waiting.delete(id);
          over?.removeEventListener('abort', ends);
          what(its);
        };
      this.waiting.set(id, { done: end(done as (value: unknown) => void), failed: end(failed) });
      over?.addEventListener('abort', ends);
      this.send({ ask: name, id, its });
    });
  }

  /** What the other side sent. */
  hear(message: Message): void {
    if ('ask' in message) void this.answer(message.ask, message.id, message.its);
    else if ('said' in message) this.waiting.get(message.said)?.done(message.value);
    else if ('not' in message) this.waiting.get(message.not)?.failed(new Error(message.why));
    else this.asked.get(message.over)?.abort();
  }
  private async answer(name: string, id: number, its: unknown): Promise<void> {
    const gone = new AbortController();
    this.asked.set(id, gone);
    let answer: Message;
    try {
      // It can be of another version, and ask for what this one does not know.
      if (!Object.hasOwn(this.does, name)) throw new Error(`there is no ${name}`);
      answer = { said: id, value: await this.does[name](its as never, gone.signal) };
    } catch (error) {
      answer = { not: id, why: (error as Error).message };
    }
    this.asked.delete(id);
    if (!gone.signal.aborted && !this.isOver) this.send(answer);
  }

  /** The other side is gone. */
  end(): void {
    this.isOver = true;
    for (const { failed } of [...this.waiting.values()]) failed(new Error('nobody is there'));
    for (const gone of this.asked.values()) gone.abort();
  }
}
