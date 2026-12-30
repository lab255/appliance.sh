/**
 * Between a page in a browser and Appliance on the computer: getting in, staying
 * in, and asking. A connection can break at any time. Then there is another one,
 * and nothing that was asked is done twice.
 */

import { signal, type Signal } from 'aluminium';
import {
  API,
  calls,
  written,
  type Args,
  type CallError,
  type CallName,
  type EndWhy,
  type FromBrowser,
  type FromServer,
  type Hello,
  type Returns,
} from './serve/api.ts';

/** How long until the next try after a connection broke, in milliseconds. It doubles each time. */
export const FIRST = 500;
export const LAST = 15_000;

/** Why there is nothing more here until the person does something. */
export type Over =
  | EndWhy
  /** They came back from the account site without signing in. */
  | 'not-signed-in'
  /** The browser can't keep a key. */
  | 'no-key';

export type Stand =
  | { is: 'joining' }
  /** The browser is about to be at the account site. */
  | { is: 'leaving' }
  /** The person at the computer is being asked, and sees the same code. */
  | { is: 'waiting'; code: string }
  /** `ending`: it is over in a few minutes, as nothing was done for so long, or as it lasts no longer. */
  | { is: 'in'; endsAt: Date; ending: null | 'unused' | 'last' }
  /** `was`: this page is in, and goes on where it was once there is a connection. `tries`: so many failed. */
  | { is: 'lost'; was: boolean; tries: number }
  | { is: 'over'; why: Over };

/** The key of the browser, by which Appliance knows it again. */
export interface Key {
  /** The half that everybody may have. */
  readonly jwk: Hello['key'];
  /** That this browser is the one that talks to `origin`, on the connection that was sent this `nonce`. */
  prove(origin: string, nonce: string, its: Pick<Hello, 'build' | 'with'>): Promise<string>;
}

/** What the page around it does. */
export interface Around {
  readonly origin: string;
  readonly build: string;
  /** What Appliance opened the page with. */
  readonly ticket?: string;
  /** What it came back from the account site with. */
  readonly its?: Hello['with'];
  /** The person was there, and did not sign in. */
  readonly refused?: boolean;
  /** It came from the account site just now. */
  readonly isBack?: boolean;
  /** Go to the account site. It sends the browser back with `state`. */
  leave(url: string, state: string): void;
  /** Load the page again, as Appliance is of another build now. Returns false if it was, and that did not help. */
  renew(build: string): boolean;
  /** Open an app in a tab of its own, which can't reach this one. A browser may not do it, and does not say so. */
  openTab(url: string): void;
  /** The key is over. The next page is to have a new one. */
  dropKey(): void;
  /** Somebody looks at it. */
  isSeen(): boolean;
}

export interface Socket {
  onmessage: ((event: MessageEvent) => void) | null;
  onclose: ((event: CloseEvent) => void) | null;
  send(text: string): void;
  close(): void;
}

/** A call was answered with this. */
export class Refusal extends Error {
  readonly error: CallError;
  constructor(error: CallError) {
    super(error.code);
    this.error = error;
  }
}

interface Waiting {
  readonly name: CallName;
  readonly args: unknown;
  /** Of one that changes something. By this it is asked what became of it, as it is not to be done twice. */
  readonly op?: string;
  sent: boolean;
  /** It was still being done when it was asked about. */
  pending: boolean;
  done(value: unknown): void;
  failed(error: Error): void;
}

export class Connection {
  readonly stand: Signal<Stand> = signal<Stand>({ is: 'joining' });
  /** Something that is installed changed, here or in another window. */
  changed = (): void => undefined;
  private readonly open: () => Socket;
  /** Null until `start`, or if this browser can't keep one. */
  private key: Key | null = null;
  readonly around: Around;
  /** What the next `hello` brings. */
  private its: Hello['with'];
  private fresh = false;
  /** It was at the account site and is not in. Going there by itself once more could go on for ever. */
  private wasThere: boolean;
  /** Only here, so that whoever reads what the browser keeps does not find it. */
  private session: string | null = null;
  private socket: Socket | null = null;
  private timer?: ReturnType<typeof setTimeout>;
  private tries = 0;
  private id = 0;
  private readonly waiting = new Set<Waiting>();
  /** What went over this connection and has no answer yet. `asks`: what became of it, and not to do it. */
  private readonly sent = new Map<number, { one: Waiting; asks: boolean }>();

  constructor(open: () => Socket, around: Around) {
    this.open = open;
    this.around = around;
    this.its = around.its;
    this.wasThere = !!around.isBack;
  }

  /** Get in for the first time. `key`: null if this browser can't keep one. */
  start(key: Key | null): void {
    this.key = key;
    if (!key) this.stand.set({ is: 'over', why: 'no-key' });
    else if (this.around.refused) this.stand.set({ is: 'over', why: 'not-signed-in' });
    else this.connect();
  }
  private connect(): void {
    clearTimeout(this.timer);
    const socket = this.open();
    this.socket = socket;
    socket.onmessage = ({ data }) => {
      if (this.socket === socket) this.hear(JSON.parse(String(data)) as FromServer, socket);
    };
    socket.onclose = () => {
      if (this.socket === socket) this.broke();
    };
  }

  /** The person wants to get in again. `fresh`: maybe as somebody else. */
  again(fresh = false): void {
    this.fresh = fresh;
    this.wasThere = false;
    this.session = null;
    this.tries = 0;
    this.stand.set({ is: 'joining' });
    this.connect();
  }

  /** The network is there again, or somebody looks at the page: do not wait for the next try. */
  wake(): void {
    if (this.socket || this.stand.peek().is !== 'lost') return;
    this.connect();
  }

  call<N extends CallName>(name: N, args: Args<N>): Promise<Returns<N>> {
    return new Promise((done, failed) => {
      const op = calls[name].changes ? { op: written(crypto.getRandomValues(new Uint8Array(16))) } : {};
      const one: Waiting = {
        ...{ name, args, sent: false, pending: false, ...op },
        ...{ done: done as (value: unknown) => void, failed },
      };
      this.waiting.add(one);
      if (this.stand.peek().is === 'in') this.send(one);
    });
  }

  /** What broke in the middle is sent again if it only reads. What became of the others is asked. */
  private send(one: Waiting): void {
    const asks = one.sent && !!one.op;
    const its = asks ? { name: 'ops.result', args: { op: one.op } } : { name: one.name, args: one.args, op: one.op };
    one.sent = true;
    one.pending = false;
    const id = ++this.id;
    this.sent.set(id, { one, asks });
    this.say({ is: 'call', id, ...(its as { name: string; args: object }) });
    const now = this.stand.peek();
    if (now.is === 'in' && now.ending === 'unused') this.stand.set({ ...now, ending: null });
  }
  private say(message: FromBrowser): void {
    this.socket!.send(JSON.stringify(message));
  }

  private hear(said: FromServer, socket: Socket): void {
    switch (said.is) {
      case 'challenge':
        if (said.build !== this.around.build || said.api !== API) return this.old(said.build);
        return void this.hello(said.nonce, socket);
      case 'signin':
        if (this.wasThere) {
          this.ended('try-later');
          return socket.close();
        }
        this.stand.set({ is: 'leaving' });
        return this.around.leave(said.url, said.state);
      case 'wait':
        return this.stand.set({ is: 'waiting', code: said.fingerprint });
      case 'ready':
        this.session = said.session;
        this.tries = 0;
        this.stand.set({ is: 'in', endsAt: new Date(said.endsAt), ending: null });
        for (const one of this.waiting) this.send(one);
        return;
      case 'result':
        return this.answered(said);
      case 'event':
        return this.happened(said);
      case 'end':
        return this.ended(said.why);
    }
  }

  private happened(said: Extract<FromServer, { is: 'event' }>): void {
    if (said.name === 'installed.changed') return this.changed();
    if (said.name === 'op.done') {
      for (const one of this.waiting) if (one.pending && one.op === said.data.op) this.send(one);
      return;
    }
    const now = this.stand.peek();
    if (now.is !== 'in') return;
    const last = now.endsAt.getTime() - Date.now() < (said.data.minutes + 1) * 60_000;
    this.stand.set({ ...now, ending: last ? 'last' : 'unused' });
  }

  private async hello(nonce: string, socket: Socket): Promise<void> {
    const { build, origin, ticket } = this.around;
    const { session, fresh } = this;
    const key = this.key!;
    const its = session ? { session } : this.its;
    // A code is good for once.
    this.its = undefined;
    const what = { build, ...(its && { with: its }) };
    const proof = await key.prove(origin, nonce, what);
    if (this.socket !== socket) return;
    this.say({
      ...{ is: 'hello', api: API, key: key.jwk, proof, ...what },
      ...(ticket && { open: ticket }),
      ...(fresh && !its && { fresh: true }),
    });
  }

  private answered(said: Extract<FromServer, { is: 'result' }>): void {
    const its = this.sent.get(said.id);
    this.sent.delete(said.id);
    if (!its) return;
    const { one, asks } = its;
    if (!asks || 'error' in said) return this.settle(one, 'error' in said ? said : { value: said.value });
    const now = said.value as Returns<'ops.result'>;
    // It is told when it is done.
    if ('pending' in now) one.pending = true;
    else this.settle(one, now);
  }
  private settle(one: Waiting, outcome: { value: unknown } | { error: CallError }): void {
    this.waiting.delete(one);
    if ('error' in outcome) one.failed(new Refusal(outcome.error));
    else one.done(outcome.value);
  }

  private broke(): void {
    this.socket = null;
    this.sent.clear();
    const now = this.stand.peek();
    // The browser is on its way to another page.
    if (now.is === 'leaving') return;
    this.stand.set({ is: 'lost', was: this.session !== null, tries: this.tries });
    this.timer = setTimeout(() => this.connect(), Math.min(FIRST * 2 ** this.tries++, LAST));
  }

  private ended(why: Over): void {
    // It closes by itself, and that is no news.
    this.socket = null;
    this.sent.clear();
    // While somebody is here, a session that is over is followed by another. It asks for a sign-in only if there has to be one.
    if (why === 'expired' && this.around.isSeen()) return this.again();
    if (why === 'new-key') this.around.dropKey();
    this.stand.set({ is: 'over', why });
    for (const one of this.waiting) this.settle(one, { error: { code: 'unknown' } });
  }

  /** Appliance is of another build. What this page asks is not what that one knows. */
  private old(build: string): void {
    const socket = this.socket!;
    const busy = [...this.waiting].some(({ op }) => op);
    this.ended('stale');
    socket.close();
    if (!busy) this.around.renew(build);
  }
}
