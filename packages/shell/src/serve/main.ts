/**
 * The server for browsers, in a process of its own: bin/serve.mjs. It has no window. Whoever started it has, and
 * decides all that is for a person to decide. The two talk over a pipe that no other program has.
 */

import type { Store } from '../shelf.ts';
import { Talk, type Message } from '../talk.ts';
import { openDoor, PortTaken, type Door, type Seen } from './door.ts';
import type { Files } from './files.ts';
import type { Browser } from './key.ts';
import { lineOf } from './log.ts';
import { Sessions, type FailedCall, type SignIn } from './sessions.ts';
import type { Way } from './ways.ts';
import type { Question } from './yes.ts';

/** What Appliance can ask of it. */
export type Server = {
  /** Let browsers in, or only hold the port. */
  turn(on: boolean): void;
  /** For the address of the page. Null if another program can be at that address. */
  ticket(): string | null;
  /** Nothing was opened with it. */
  takeBack(ticket: string): void;
  /** See `Door`: whether it is this that answers there. */
  expect(number: string): void;
  seen(number: string): Seen[];
  guests(): { browser: Browser; code: string; since: string }[];
  /** Send one browser away, or all of them without a code. */
  end(code: string | null): void;
  /** This computer is nobody's by now. */
  signedOut(): void;
};

/** What it asks of Appliance. */
export type Keeper = {
  /** It has these addresses, and no other program does. */
  opened(has: readonly string[]): void;
  /** It ends. `taken`: another program has the port. Otherwise `why` is for the person at the computer only. */
  closed(its: { taken: true } | { why: string }): void;
  /** An address of it is not safe any more. No ticket from before is good. */
  lost(): void;
  yes(question: Question, over?: AbortSignal): boolean | Promise<boolean>;
  /** Another program was in this browser. It is done once the person has seen that. */
  tell(browser: Browser): void | Promise<void>;
  /** For the person at the computer only. */
  broke(its: { why: string; call?: FailedCall }): void;
};

export interface MainOptions {
  way: Way;
  files: () => Files;
  store: Store;
  signIn: SignIn;
  /** Whether browsers are let in from the start. */
  on: boolean;
  send: (message: Message) => void;
  write: (line: string) => void;
}

export interface Main {
  /** Whether it could start. By then the other side was told. */
  opened: Promise<boolean>;
  hear(message: Message): void;
  close(): Promise<void>;
}

export function main({ way, files, store, signIn, on, send, write }: MainOptions): Main {
  const whyOf = (error: unknown) => (error instanceof Error ? error.message : String(error));
  const broke = (error: unknown, call?: FailedCall) =>
    void talk.ask('broke', { why: whyOf(error), ...(call && { call }) }).catch(() => undefined);
  const sessions = new Sessions({
    ...{ way, store, signIn, broke },
    ask: (question, over) => talk.ask('yes', question, over),
    tell: (browser) => talk.ask('tell', browser),
    log: (entry) => write(lineOf(entry, new Date())),
  });
  let door: Door | null = null;
  let isOn = on;
  let all = 0;
  const talk: Talk<Server, Keeper> = new Talk<Server, Keeper>(send, {
    turn(is) {
      isOn = is;
      door?.turn(is);
      if (!is) sessions.endAll('off');
    },
    ticket: () => (door && door.has.length === all ? sessions.ticket() : null),
    takeBack: (ticket) => sessions.takeBack(ticket),
    expect: (number) => door?.expect(number),
    seen: (number) => door?.seen(number) ?? [],
    guests: () => sessions.guests().map((one) => ({ ...one, since: one.since.toISOString() })),
    end: (code) => (code === null ? sessions.endAll('ended') : sessions.end(code)),
    signedOut: () => sessions.endAll('signed-out'),
  });

  const open = async () => {
    const { welcome, planted, delivered } = sessions;
    const lost = () => {
      sessions.takeBack();
      void talk.ask('lost').catch(() => undefined);
    };
    try {
      door = await openDoor({ way, files: files(), welcome, planted, delivered, broke, lost, on });
      // It can have been turned while this opened.
      door.turn(isOn);
    } catch (error) {
      const why = error instanceof PortTaken ? { taken: true as const } : { why: whyOf(error) };
      await talk.ask('closed', why).catch(() => undefined);
      return false;
    }
    all = door.has.length;
    await talk.ask('opened', [...door.has]).catch(() => undefined);
    return true;
  };
  const opened = open();
  return {
    opened,
    hear: (message) => talk.hear(message),
    async close() {
      talk.end();
      await opened;
      await door?.close();
    },
  };
}
