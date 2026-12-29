/**
 * What the calls of a page do. All of it is in here: each call has its own few
 * lines, and nothing is looked up by a name that a page sent.
 *
 * A page never agrees to anything. Where the `appliance` command has a question,
 * the call ends, and the person answers it in Appliance.
 */

import { Changed, Unavailable, Unreachable, Unverified } from '../host.ts';
import type { Listing, Owned, Store } from '../shelf.ts';
import {
  answers,
  fits,
  calls,
  type Asked,
  type CallError,
  type CallName,
  type EventData,
  type EventName,
  type NotAsked,
  type Returns,
} from './api.ts';
import { Ops, type Outcome } from './ops.ts';

/** How many calls of one session can be without an answer. */
export const MAX_WAITING = 16;

/** For how long something is installed from a list that was read, which can have become too old. */
export const LISTED = 5 * 60_000;

/** The call ends with this. */
class Refused extends Error {
  readonly error: CallError;
  constructor(error: CallError) {
    super(error.code);
    this.error = error;
  }
}
const refuse = (code: Exclude<CallError['code'], 'needs-computer'>) => new Refused({ code });
const asks = (about: 'publisher' | 'needs' | 'unvouched') => new Refused({ code: 'needs-computer', about });

export interface Told {
  /** Tell one session, or all of them. */
  <N extends EventName>(session: string | null, name: N, data: EventData<N>): void;
}
export interface CallsOptions {
  store: Store;
  /** Where this server listens. No app is there. */
  port: number;
  tell: Told;
  /** Asked right before anything is changed. It fails if this session can’t have that now. */
  sure(session: string): Promise<void>;
  now?: () => number;
}

/** A call went wrong. The page hears this code. What it was is only for the person at the computer. */
export type Failed = (code: CallError['code'], error: unknown) => void;

type Changing = Extract<Asked, { op: string }>;
const changes = (asked: Asked): asked is Changing => calls[asked.name].changes;

export class Calls {
  private readonly store: Store;
  private readonly port: number;
  private readonly tell: Told;
  private readonly sure: CallsOptions['sure'];
  private readonly ops: Ops;
  private readonly now: () => number;
  private readonly waiting = new Map<string, number>();
  /** The list as it was last read here. What is installed comes from this one. */
  private listed: (Awaited<ReturnType<Store['browse']>> & { until: number }) | null = null;
  private browsing: Promise<Returns<'catalogue.browse'>> | null = null;
  private listing: Promise<Returns<'catalogue.installed'>> | null = null;
  /** For the whole computer, whoever asked. */
  private changing = false;

  constructor({ store, port, tell, sure, now = Date.now }: CallsOptions) {
    this.store = store;
    this.port = port;
    this.tell = tell;
    this.sure = sure;
    this.ops = new Ops(now);
    this.now = now;
  }

  /** The session is over. What it started goes on. */
  forget(session: string): void {
    this.ops.forget(session);
    this.waiting.delete(session);
  }

  /** `asked`: what `check` says of a call. */
  async answer(
    session: string,
    asked: Asked | NotAsked,
    failed: Failed
  ): Promise<Outcome | { value: Returns<CallName> }> {
    if (typeof asked === 'string') return { error: { code: asked } };
    const waiting = this.waiting.get(session) ?? 0;
    if (waiting >= MAX_WAITING) return { error: { code: 'too-many' } };
    this.waiting.set(session, waiting + 1);
    try {
      if (changes(asked)) return await this.change(session, asked, failed);
      const value = await this.read(session, asked);
      // The command can be newer than this, and say what this has no word for.
      if (!answers(asked.name, value)) throw new Error('what came is not as this version knows it');
      return { value };
    } catch (error) {
      return { error: this.errorOf(error, failed) };
    } finally {
      const left = (this.waiting.get(session) ?? 1) - 1;
      if (left) this.waiting.set(session, left);
      else this.waiting.delete(session);
    }
  }

  /** What a page is told of it. */
  private errorOf(error: unknown, failed: Failed): CallError {
    if (error instanceof Refused) return error.error;
    const code = codeOf(error);
    failed(code, error);
    return { code };
  }

  private read(session: string, asked: Exclude<Asked, Changing>): Promise<Returns<CallName>> | Returns<CallName> {
    switch (asked.name) {
      case 'catalogue.browse':
        return (this.browsing ??= this.browse().finally(() => (this.browsing = null)));
      case 'catalogue.installed': {
        if (this.listing) return this.listing;
        const now = this.installed().finally(() => {
          if (this.listing === now) this.listing = null;
        });
        return (this.listing = now);
      }
      case 'ops.result': {
        const result = this.ops.result(session, asked.args.op);
        if (!result) throw refuse('unknown');
        return result;
      }
      case 'session.end':
        // Whoever holds the session ends it, once this is answered.
        return null;
    }
  }

  private async change(session: string, asked: Changing, failed: Failed): Promise<Outcome> {
    const { op } = asked;
    // Sent again, it would be done again.
    const wrong = this.ops.begin(session, op, this.changing);
    if (wrong) return { error: { code: wrong } };
    let outcome: Outcome = { error: { code: 'failed' } };
    this.changing = true;
    try {
      outcome = { value: await this.work(session, asked) };
    } catch (error) {
      outcome = { error: this.errorOf(error, failed) };
    } finally {
      this.changing = false;
      this.ops.end(session, op, outcome);
      this.tell(session, 'op.done', { op });
    }
    return outcome;
  }

  private work(session: string, asked: Changing): Promise<null | { url: string }> {
    switch (asked.name) {
      case 'catalogue.install':
        return this.install(session, asked.args);
      case 'catalogue.open':
        return this.open(session, asked.args.id);
      case 'catalogue.stop':
        return this.stop(session, asked.args.id);
    }
  }

  private async browse(): Promise<Returns<'catalogue.browse'>> {
    // If this fails, the one before it is not to be trusted either.
    this.listed = null;
    const found = await this.store.browse();
    this.listed = { ...found, until: this.now() + LISTED };
    const { listings, checked } = found;
    return { listings: listings.map(shown), stale: this.isStale(), ...(checked && { checked: checked.toISOString() }) };
  }
  /** Whether nothing can be installed from the list. A window can have been told since that a newer one is not good. */
  private isStale(): boolean {
    return !this.listed || this.listed.stale || !!this.listed.refused || this.store.refused();
  }

  private async installed(): Promise<Returns<'catalogue.installed'>> {
    return (await this.store.installed()).map(owned);
  }

  /** Do something that changes what is installed or runs. It may have if it fails, but not if it asks. */
  private async touching<T>(session: string, work: () => Promise<T>): Promise<T> {
    await this.sure(session);
    let asked = false;
    try {
      const done = await work();
      asked = typeof done === 'object' && done !== null;
      return done;
    } finally {
      // One that is being read may be of before this.
      this.listing = null;
      if (!asked) this.tell(null, 'installed.changed', {});
    }
  }

  private async install(
    session: string,
    { id, version, digest }: { id: string; version: string; digest: string }
  ): Promise<null> {
    if (!this.listed || this.listed.until <= this.now()) await this.browse();
    if (this.isStale()) throw refuse('stale-catalogue');
    const found = this.listed!.listings.find((one) => one.id === id && one.version === version);
    // It is an argument of the command, so it has to be an address and can't be an option.
    if (!found?.source.startsWith('https://')) throw refuse('not-listed');
    // The person saw another one.
    if (found.digest !== digest) throw refuse('changed');
    // The command checks what this address is, and what comes from there, against the signed list and this digest.
    const question = await this.touching(session, () => this.store.install(found.source, { digest: found.digest }));
    if (question) throw asks(question.about);
    return null;
  }

  /** The command finds an app by id or by name, whichever is first. This makes sure which one is meant. */
  private async find(id: string): Promise<Owned> {
    const all = await this.store.installed();
    const found = all.find((one) => one.id === id);
    if (!found) throw refuse('not-installed');
    if (all.some((one) => one !== found && one.name.toLocaleLowerCase() === id)) throw refuse('ambiguous');
    return found;
  }

  private async open(session: string, id: string): Promise<{ url: string }> {
    const { opens } = await this.find(id);
    if (!opens) throw refuse('no-page');
    const url = await this.touching(session, () => this.store.open(id));
    if (typeof url !== 'string') throw asks('lacks' in url ? 'needs' : 'unvouched');
    if (!isApp(url, this.port)) throw new Error('its page is not on this computer');
    return { url };
  }

  private async stop(session: string, id: string): Promise<null> {
    await this.find(id);
    await this.touching(session, () => this.store.stop(id));
    return null;
  }
}

function codeOf(error: unknown) {
  if (error instanceof Unavailable) return 'unavailable';
  if (error instanceof Unverified) return 'stale-catalogue';
  if (error instanceof Changed) return 'changed';
  return error instanceof Unreachable ? 'unreachable' : 'failed';
}

/** An app's own page on this computer. */
export function isApp(url: string, own: number): boolean {
  if (!fits(calls['catalogue.open'].returns, { url }) || !URL.canParse(url)) return false;
  const { protocol, hostname, port, username, password } = new URL(url);
  // It leaves out the usual one.
  const its = Number(port || 80);
  return protocol === 'http:' && hostname === '127.0.0.1' && its > 0 && its !== own && !username && !password;
}

/** Where it is downloaded from stays here. */
const shown = ({ id, name, version, digest, about, license, publisher, tier, categories }: Listing) => ({
  ...{ id, name, version, digest, about, license, publisher, tier, categories },
});
const owned = ({ id, name, version, publisher, tier, running, opens, trouble }: Owned) => ({
  ...{ id, name, version, publisher, tier, running, opens },
  ...(trouble === undefined ? {} : { trouble }),
});
