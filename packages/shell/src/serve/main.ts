/**
 * The server for browsers, in a process of its own: bin/serve.mjs. It has no window. Whoever started it has, and
 * decides all that is for a person to decide. The two talk over a pipe that no other program has.
 */

import type { Store } from '../shelf.ts';
import { Talk, type Message } from '../talk.ts';
import { openDoor, PortTaken, type Door, type Seen } from './door.ts';
import type { Account } from './account.ts';
import type { Files } from './files.ts';
import type { Browser } from './key.ts';
import { lineOf } from './log.ts';
import { Sessions, type FailedCall, type SignIn } from './sessions.ts';
import type { Way } from './ways.ts';
import type { Ask, Question } from './yes.ts';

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
  /** Send one browser away, or all of them without a code. */
  end(code: string | null): void;
};

/** A browser that is let in. */
export interface Its {
  browser: Browser;
  code: string;
  since: string;
}

/** What it asks of Appliance. */
export type Keeper = {
  /** It has these addresses, and no other program does. */
  opened(has: readonly string[]): void;
  /** It ends. `taken`: another program has the port. Otherwise `why` is for the person at the computer only. */
  closed(its: { taken: true } | { why: string }): void;
  /** An address of it is not safe any more. No ticket from before is good. */
  lost(): void;
  yes(question: Question, over?: AbortSignal): ReturnType<Ask> | Awaited<ReturnType<Ask>>;
  /** Another program was in this browser. It is done once the person has seen that. */
  tell(browser: Browser): void | Promise<void>;
  /** It turned itself off, as the `appliance` command is too old to say which sign-in this computer has. */
  tooOld(): void;
  /** Those that are let in now, each time that others are. */
  guests(all: Its[]): void;
  /** For the person at the computer only. */
  broke(its: { why: string; call?: FailedCall }): void;
};

export interface MainOptions {
  way: Way;
  files: () => Files;
  store: Store;
  signIn: SignIn;
  account: Account;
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

export function main({ way, files, store, signIn, account, on, send, write }: MainOptions): Main {
  const whyOf = (error: unknown) => (error instanceof Error ? error.message : String(error));
  const broke = (error: unknown, call?: FailedCall) =>
    void talk.ask('broke', { why: whyOf(error), ...(call && { call }) }).catch(() => undefined);
  const sessions = new Sessions({
    ...{ way, store, signIn, account, broke },
    ask: (question, over) => talk.ask('yes', question, over),
    tell: (browser) => talk.ask('tell', browser),
    changed: () => void talk.ask('guests', guests()).catch(() => undefined),
    log: (entry) => write(lineOf(entry, new Date())),
  });
  const guests = (): Its[] => sessions.guests().map((one) => ({ ...one, since: one.since.toISOString() }));
  let door: Door | null = null;
  let isOn = on;
  let all = 0;
  const turn = (is: boolean) => {
    isOn = is;
    door?.turn(is);
    if (!is) sessions.endAll('off');
  };
  account.unsure = () => {
    turn(false);
    void talk.ask('tooOld').catch(() => undefined);
  };
  const talk: Talk<Server, Keeper> = new Talk<Server, Keeper>(send, {
    turn,
    ticket: () => (door && door.has.length === all ? sessions.ticket() : null),
    takeBack: (ticket) => sessions.takeBack(ticket),
    expect: (number) => door?.expect(number),
    seen: (number) => door?.seen(number) ?? [],
    end: (code) => (code === null ? sessions.endAll('ended') : sessions.end(code)),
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
