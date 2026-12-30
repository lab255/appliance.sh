/**
 * Who a page is, and whether it may ask for anything: it has a key, somebody signed
 * in with it as the account of this computer, and the person here said yes to it.
 *
 * All of it is in memory only. When Appliance closes, every browser starts again.
 */

import { createHash, randomBytes } from 'node:crypto';
import { Unavailable } from '../host.ts';
import type { Store } from '../shelf.ts';
import type { Account } from './account.ts';
import type { Asked, CallError, CallName, EndWhy, FromServer, Hello, NotAsked } from './api.ts';
import { Calls } from './calls.ts';
import { fingerprintOf, provenKey, type Browser } from './key.ts';
import type { Log } from './log.ts';
import { safely, type Line, type Visit } from './socket.ts';
import { Tickets } from './tickets.ts';
import type { Way } from './ways.ts';
import { SENT_AWAY, Yes, type Ask } from './yes.ts';

export const LASTS = 12 * 60 * 60_000;
export const IDLE = 30 * 60_000;
/** How long before its end a page is told. */
export const WARN = 5 * 60_000;
/** How long a connection can be open without a session. A sign-in takes no longer, and its code comes over another. */
export const WAITS = 5 * 60_000;
/** How many browsers can have a session at once. */
export const MOST = 4;
/** After so many connections more, in this time, one session is at more than one place. */
export const REPLACED = 5;
export const REPLACED_IN = 60_000;
/** After so many calls that are not there, whoever asks is not our page. */
export const WRONG = 3;

/** Signing in to the account of this computer. */
export interface SignIn {
  /**
   * Where a browser with this key signs in, and what comes back with it, or null if it can’t now.
   * `ticket` is what its page was opened with. It is not in the address. `fresh`: whoever is signed in
   * to the site already has to show again who they are, and so can be somebody else.
   */
  begin(key: string, ticket?: string, fresh?: boolean): Promise<{ url: string; state: string } | null>;
  /** What came of it, after a `begin` with this key and ticket. Only `good` is the account of this computer. */
  finish(key: string, its: { code: string; state: string }, ticket?: string): Promise<SignedIn>;
  /** Whoever is at it has to begin again. Returns their keys. */
  forget(): string[];
}
export type SignedIn = 'good' | 'another account' | 'not good';

/** A call that went wrong, and whose it was. */
export interface FailedCall {
  browser: Browser;
  /** The browser's, as the person sees it. */
  code: string;
  name: CallName;
  /** What the page was told. */
  told: CallError['code'];
}

export interface SessionsOptions {
  way: Way;
  store: Store;
  signIn: SignIn;
  /** Of this computer. */
  account: Account;
  ask: Ask;
  /**
   * Tell the person that another program was in this browser, in our own words only. It is done once they have seen it.
   * Until then nobody is let in.
   */
  tell(browser: Browser): Promise<void>;
  /** Others are let in now than before. */
  changed(): void;
  log: Log;
  /**
   * Something went wrong. The error is for the person at the computer, and not to be written down:
   * it can name a folder, or an address that is good for a while.
   */
  broke(error: unknown, call?: FailedCall): void;
}

/** One browser that is let in, as the person sees it. */
export interface Guest {
  browser: Browser;
  code: string;
  since: Date;
}

interface Session {
  /** The hash of its token. The token itself is not kept. */
  readonly id: string;
  readonly key: string;
  readonly browser: Browser;
  readonly since: number;
  /** When it was last used: a call, or the answer to one. */
  used: number;
  line: Line | null;
  /** When a connection took the place of one that was still there. */
  replaced: number[];
  wrong: number;
  timer?: NodeJS.Timeout;
}
/** One connection. */
interface Visitor {
  readonly line: Line;
  readonly key: string;
  readonly browser: Browser;
  /** What its page was opened with, if that was good. */
  ticket?: string;
  /** Somebody signed in with it, as the account of this computer. */
  isKnown?: boolean;
  /** It is closed, or about to be. */
  readonly gone: AbortController;
  session: Session | null;
  wrong: number;
  timer?: NodeJS.Timeout;
}

const NOT_LET_IN = { no: 'refused', 'no answer': 'no-answer', later: 'try-later', failed: 'try-later' } as const;
const CALLED = {
  yes: 'yes',
  no: 'no',
  'no answer': 'no answer',
  later: 'nothing asked for a while',
  failed: 'could not ask',
} as const;

const hash = (token: string) => createHash('sha256').update(token).digest('base64url');

export class Sessions {
  private readonly way: Way;
  private readonly signIn: SignIn;
  private readonly account: Account;
  private readonly changed: () => void;
  private readonly log: Log;
  private readonly broke: SessionsOptions['broke'];
  private readonly yes: Yes;
  private readonly calls: Calls;
  private readonly tickets = new Tickets();
  private readonly visitors = new Set<Visitor>();
  private readonly byId = new Map<string, Session>();
  /** A key has one at most. */
  private readonly byKey = new Map<string, Session>();
  /** Keys that another program may have used. They stay over for as long as Appliance runs. */
  private readonly over = new Set<string>();
  private readonly tell: SessionsOptions['tell'];
  /** Another program was seen in a browser, and the person has not been told. */
  private isSighted = false;
  private isTelling = false;

  constructor({ way, store, signIn, account, ask, tell, changed, log, broke }: SessionsOptions) {
    this.way = way;
    this.signIn = signIn;
    this.account = account;
    account.over = () => this.signedOut();
    this.changed = changed;
    this.tell = tell;
    this.broke = safely(broke);
    // What has to end ends, also if it can't be written down.
    this.log = (entry) => {
      try {
        log(entry);
      } catch (error) {
        this.broke(error);
      }
    };
    this.yes = new Yes(ask, this.broke);
    this.calls = new Calls({
      store,
      port: way.port,
      sure: (id) => this.sure(id),
      tell: (id, name, data) => {
        for (const session of id === null ? [...this.byId.values()] : [this.byId.get(id)])
          if (session && this.lasts(session))
            session.line?.send({ is: 'event', name, data } as Extract<FromServer, { is: 'event' }>);
      },
    });
  }

  /** For the address, when the person here opens it in a browser. No browser can ask for one. */
  ticket(): string {
    return this.tickets.make(new Set([...this.visitors].flatMap(({ ticket }) => ticket ?? [])));
  }

  /** Nothing was opened with this one, or with any of them. */
  takeBack(ticket?: string): void {
    if (ticket === undefined) this.tickets.clear();
    else this.tickets.drop(ticket);
  }

  /** Those that are let in now. */
  guests(): Guest[] {
    const all = [...this.byKey.values()].filter((session) => this.lasts(session));
    return all.map(({ key, browser, since }) => ({
      ...{ browser, code: fingerprintOf(key), since: new Date(since) },
    }));
  }

  /** The person sends a browser away. It needs a new yes to come back. */
  end(code: string): void {
    for (const key of this.keys()) if (fingerprintOf(key) === code) this.sendAway(key, 'ended');
  }
  /** Send all of them away: the person does, or this is turned off. */
  endAll(why: 'ended' | 'off' | 'new-key'): void {
    this.sendAll(this.keys(), why);
  }
  /**
   * This computer is signed in as somebody else by now, or as nobody, or again. All that came of the sign-in before is
   * over with it. Who is at a sign-in with the browser is not known yet, and begins again.
   */
  private signedOut(): void {
    this.signIn.forget();
    const known = [...this.visitors].filter(({ isKnown }) => isKnown);
    this.sendAll(new Set([...this.yes.keys(), ...this.byKey.keys(), ...known.map(({ key }) => key)]), 'signed-out');
  }
  /** Nothing is changed for a browser before it is certain that this computer is still signed in as it was. */
  private async sure(id: string): Promise<void> {
    try {
      await this.account.read();
    } catch (error) {
      throw new Unavailable((error as Error).message);
    }
    if (!this.byId.has(id)) throw new Unavailable('its session is over');
  }
  private sendAll(keys: Iterable<string>, why: EndWhy): void {
    for (const key of keys)
      try {
        this.sendAway(key, why);
      } catch (error) {
        // The others go all the same.
        this.broke(error);
      }
  }
  /**
   * Another program left a worker in a browser. It could use the key there, which nobody can read out, and nobody
   * can tell which one that is. So every key that is known now is over for good.
   */
  readonly planted = (browser: Browser): void => {
    const keys = [...this.keys(), ...this.yes.known(), ...this.tickets.keys(), ...this.signIn.forget()];
    for (const key of keys) this.over.add(key);
    // Its page has the one that it was opened with.
    this.tickets.clear();
    this.endAll('new-key');
    // The browser asks again and again, and that is one thing for a person.
    if (!this.isSighted) this.log({ what: 'worker of another program', browser, way: this.way.name });
    this.isSighted = true;
    void this.inform(browser);
  };
  private async inform(browser: Browser): Promise<void> {
    if (this.isTelling) return;
    this.isTelling = true;
    try {
      await this.tell(browser);
      this.isSighted = false;
    } catch (error) {
      // Nobody saw it, so it is told again the next time.
      this.broke(error);
    }
    this.isTelling = false;
  }
  /** The page was given to a browser that was opened with this ticket. */
  readonly delivered = (ticket: string): void => this.tickets.deliver(ticket);
  private keys(): Set<string> {
    return new Set([...this.yes.keys(), ...this.byKey.keys(), ...[...this.visitors].map(({ key }) => key)]);
  }
  private sendAway(key: string, why: EndWhy): void {
    this.yes.takeBack(key);
    const session = this.byKey.get(key);
    if (session) this.close(session, why);
    // Those that wait for something, too.
    for (const one of this.visitors) if (one.key === key && (why !== 'signed-out' || one.isKnown)) this.leave(one, why);
  }

  /** A page said hello. */
  readonly welcome = (hello: Hello, nonce: string, line: Line, browser: Browser): Visit => {
    const key = provenKey(hello, this.way.origin, nonce);
    if (!key) {
      this.log({ what: 'bad proof', browser });
      line.drop();
      return { call() {}, gone() {} };
    }
    const visitor: Visitor = { line, key, browser, gone: new AbortController(), session: null, wrong: 0 };
    this.visitors.add(visitor);
    const failed = (error: unknown) => {
      this.broke(error);
      visitor.gone.abort();
      line.drop();
    };
    visitor.timer = setTimeout(() => this.leave(visitor, 'idle'), WAITS).unref();
    if (this.isSighted) void this.inform(browser);
    if (this.isSighted || this.over.has(key)) {
      this.note('key that is over', visitor);
      this.leave(visitor, 'new-key');
    } else {
      const { needsTicket } = this.way;
      const ticket = needsTicket ? this.tickets.take(hello.open, key) : 'good';
      if (ticket === 'good') {
        if (needsTicket) visitor.ticket = hello.open;
        void this.enter(visitor, hello).catch(failed);
      } else if (ticket === 'unseen') {
        // A worker gave the browser a page of its own in place of ours.
        this.planted(browser);
      } else {
        this.note('not opened from Appliance', visitor);
        this.leave(visitor, 'open-from-app');
      }
    }
    return {
      call: (id, asked) => void this.call(visitor, id, asked).catch(failed),
      gone: () => {
        this.visitors.delete(visitor);
        clearTimeout(visitor.timer);
        visitor.gone.abort();
        if (visitor.session?.line === line) visitor.session.line = null;
      },
    };
  };

  private note(what: Parameters<Log>[0]['what'], { browser, key }: Pick<Visitor, 'browser' | 'key'>, why?: EndWhy) {
    this.log({ what, browser, code: fingerprintOf(key), ...(why && { why }) });
  }

  /** Say why, and close. */
  private leave(visitor: Visitor, why: EndWhy): void {
    clearTimeout(visitor.timer);
    visitor.gone.abort(SENT_AWAY);
    visitor.line.end(why);
  }

  private async enter(visitor: Visitor, { with: its, fresh }: Hello): Promise<void> {
    const { key, line, ticket } = visitor;
    if (!its) {
      const begun = await this.signIn.begin(key, ticket, fresh).catch((error) => this.failed(visitor, error));
      if (!begun) return this.leave(visitor, 'try-later');
      this.note('sent to sign in', visitor);
      const { url, state } = begun;
      return line.send({ is: 'signin', url, state });
    }
    if ('session' in its) {
      const session = this.byId.get(hash(its.session));
      // Whatever is wrong with it, the answer is the same.
      if (session?.key !== key || !this.lasts(session)) return this.leave(visitor, 'expired');
      return this.attach(visitor, session, its.session);
    }

    const signedIn = await this.signIn.finish(key, its, ticket).catch((error) => this.failed(visitor, error));
    if (visitor.gone.signal.aborted) return;
    if (!signedIn) return this.leave(visitor, 'try-later');
    if (signedIn === 'another account') {
      // Somebody else has this key, too, and nobody can tell which page is whose.
      this.sendAway(key, 'other-account');
      return this.note('another account', visitor);
    }
    if (signedIn !== 'good') {
      this.note('sign-in not good', visitor);
      return this.leave(visitor, 'try-later');
    }
    visitor.isKnown = true;
    if (!this.hasRoom(visitor)) return;
    if (!this.yes.has(key) && !(await this.asked(visitor))) return;
    // Others came in while the person was thinking, or it was sent away.
    if (visitor.gone.signal.aborted || !this.hasRoom(visitor)) return;

    // Two tabs of a browser have one key. The page of the other says so, and does not take this one's place by itself.
    const before = this.byKey.get(key);
    if (before) this.close(before, 'elsewhere');
    const token = randomBytes(32).toString('base64url');
    const now = Date.now();
    const session: Session = {
      ...{ id: hash(token), key, browser: visitor.browser, since: now, used: now, line: null, replaced: [], wrong: 0 },
    };
    this.byId.set(session.id, session);
    this.byKey.set(key, session);
    this.note('session', visitor);
    this.watch(session);
    this.account.watch(() => this.byKey.size > 0);
    this.attach(visitor, session, token);
    this.changed();
  }

  /** The sign-in went wrong, which says nothing of who it is. */
  private failed(visitor: Visitor, error: unknown): null {
    this.broke(error);
    this.note('sign-in failed', visitor);
    return null;
  }

  private hasRoom(visitor: Visitor): boolean {
    if (this.byKey.has(visitor.key) || this.byKey.size < MOST) return true;
    this.note('too many browsers', visitor);
    this.leave(visitor, 'try-later');
    return false;
  }

  /** Have the person asked, and return whether it was a yes. */
  private async asked(visitor: Visitor): Promise<boolean> {
    const { key, browser, line, gone } = visitor;
    if (!this.yes.isQuiet(key)) {
      line.send({ is: 'wait', fingerprint: fingerprintOf(key) });
      this.note('asked for a yes', visitor);
    }
    const answer = await this.yes.ask(key, browser, gone.signal);
    this.note(CALLED[answer], visitor);
    if (answer === 'yes') return true;
    this.leave(visitor, NOT_LET_IN[answer]);
    return false;
  }

  private attach(visitor: Visitor, session: Session, token: string): void {
    // The page connects again when it thinks that the last connection is gone.
    if (session.line) {
      const now = Date.now();
      session.replaced = [...session.replaced.filter((at) => now - at < REPLACED_IN), now];
      if (session.replaced.length > REPLACED) {
        this.close(session, 'elsewhere');
        return this.leave(visitor, 'elsewhere');
      }
      session.line.drop();
    }
    session.line = visitor.line;
    clearTimeout(visitor.timer);
    visitor.session = session;
    visitor.line.send({ is: 'ready', session: token, endsAt: new Date(session.since + LASTS).toISOString() });
  }

  private close(session: Session, why: EndWhy): void {
    clearTimeout(session.timer);
    this.byId.delete(session.id);
    this.byKey.delete(session.key);
    this.calls.forget(session.id);
    session.line?.end(why);
    session.line = null;
    this.note('session over', session, why);
    this.changed();
  }

  /** When it ends, unless it is used before, and why. */
  private endOf({ since, used }: Session): [number, EndWhy] {
    const last = since + LASTS;
    return used + IDLE < last ? [used + IDLE, 'idle'] : [last, 'expired'];
  }
  /** Returns whether it is still one. A timer can be late: it does not run while a computer sleeps. */
  private lasts(session: Session): boolean {
    if (this.byId.get(session.id) !== session) return false;
    const [end, why] = this.endOf(session);
    if (Date.now() < end) return true;
    this.close(session, why);
    return false;
  }
  /** Tell the page some time before the end, and then end it. */
  private watch(session: Session): void {
    clearTimeout(session.timer);
    const left = this.endOf(session)[0] - Date.now();
    const after = (time: number, what: () => void) => (session.timer = setTimeout(what, time).unref());
    const end = () => {
      if (this.lasts(session)) this.watch(session);
    };
    if (left <= WARN) return void after(left, end);
    after(left - WARN, () => {
      if (!this.lasts(session)) return;
      session.line?.send({ is: 'event', name: 'session.ending', data: { minutes: WARN / 60_000 } });
      after(WARN, end);
    });
  }
  private use(session: Session): void {
    session.used = Date.now();
    this.watch(session);
  }

  private async call(visitor: Visitor, id: number, asked: Asked | NotAsked): Promise<void> {
    const { session, line } = visitor;
    if (!session) {
      // The page waits until it is let in. This one does not.
      if (++visitor.wrong >= WRONG) return line.drop();
      return line.send({ is: 'result', id, error: { code: 'not-allowed' } });
    }
    if (!this.lasts(session)) return;
    this.use(session);
    const outcome = await this.calls.answer(session.id, asked, (told, error) => {
      const { browser, key } = session;
      this.broke(error, { browser, code: fingerprintOf(key), name: (asked as Asked).name, told });
    });
    line.send({ is: 'result', id, ...outcome });
    if (!this.lasts(session)) return;
    this.use(session);
    if ('error' in outcome) {
      if (outcome.error.code !== 'not-allowed' || ++session.wrong < WRONG) return;
      // Our page never does this, so something else has its session, and could sign in again with its yes.
      this.note('calls that are not there', session);
      this.sendAway(session.key, 'ended');
    } else if (typeof asked === 'object' && asked.name === 'session.end') this.close(session, 'signed-out');
  }
}
