/**
 * The server for browsers, as the program that opens the windows has it: it starts and ends it, and opens a browser
 * only where it is sure that it is this server that answers. Like self-files.ts, it always uses the original of this.
 */

import { spawn, type ChildProcess } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { get } from 'node:http';
import { fileURLToPath } from 'node:url';
import type { BrowserAsks, Does, State } from './browser-asks.ts';
import type { Seen } from './serve/door.ts';
import type { Its, Keeper, Server } from './serve/main.ts';
import { HERE, PORT, thisComputer, type Way } from './serve/ways.ts';
import { Talk, type Message } from './talk.ts';

/** `off`: it has never been used, or can't be. `holding`: it only holds the port. */
export type Use = 'off' | 'starting' | 'on' | 'holding' | 'taken' | 'failed';

export interface BrowserUseOptions {
  /** Asks the person. */
  asks: Pick<BrowserAsks, 'yes' | 'tell'>;
  /** Something of `state` is not as it was. */
  changed?: () => void;
  /** Keep what the person chose, for the next time. */
  keep?: (on: boolean) => void;
  /** Another port, and page, for tests. */
  port?: number;
  folder?: string;
  /** What Node is told, for tests. */
  node?: readonly string[];
}

/**
 * What the server is given of what this program was started with, each by its name. The rest is not for it, such as
 * NODE_OPTIONS. Never APPLIANCE_TRUST_MANIFEST or APPLIANCE_RELEASE_TRUST_FILE: what a browser sets off may neither
 * skip a question nor trust anybody else.
 */
const KEPT = ['HOME', 'USER', 'LOGNAME', 'SHELL', 'TMPDIR', 'LANG', 'PATH', '__CF_USER_TEXT_ENCODING'];
/** The `appliance` command reads these. A browser is to see the same apps as a window. */
const OURS = [
  ...['APPLIANCE_CLI', 'APPLIANCE_VM', 'APPLIANCE_PROFILE'],
  ...['APPLIANCE_CATALOGUE_URL', 'APPLIANCE_API_URL'],
];
/** The way out of this computer, where there is no other. */
const PROXIES = ['HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY'].flatMap((name) => [name, name.toLowerCase()]);
const NETWORK = [...PROXIES, 'NODE_USE_ENV_PROXY', 'NODE_EXTRA_CA_CERTS', 'SSL_CERT_FILE'];
/** Never through a proxy. Of the two ways to write the third, `fetch` knows one and `node:http` the other. */
const HERE_ONLY = '127.0.0.1,localhost,::1,[::1]';

export function environment(env = process.env): NodeJS.ProcessEnv {
  const names = [...KEPT, ...OURS, ...NETWORK];
  const kept = Object.entries(env).filter(([name]) => names.includes(name) || name.startsWith('LC_'));
  // Some read one of these first, and some the other. `*` is all of them, but only by itself.
  const direct = (its = '') => (its.trim() === '*' ? its : [its, HERE_ONLY].filter(Boolean).join());
  return {
    ...Object.fromEntries(kept),
    NO_PROXY: direct(env.NO_PROXY || env.no_proxy),
    no_proxy: direct(env.no_proxy || env.NO_PROXY),
    // `ws` would look for two more modules, in every folder further up too.
    ...{ WS_NO_BUFFER_UTIL: '1', WS_NO_UTF_8_VALIDATE: '1' },
  };
}

/** What went wrong, for the person at the computer only: it is never written down. */
export type Problem = Parameters<Keeper['broke']>[0] & { at: string };
const MOST_PROBLEMS = 20;

/** After it ended by itself, it is started again so soon, in milliseconds, and then twice as late each time. */
const [AGAIN, AT_MOST] = [1000, 60_000];
const ANSWERS_WITHIN = 2000;
const NOBODY = ['ECONNREFUSED', 'EADDRNOTAVAIL', 'EAFNOSUPPORT', 'ENETUNREACH'];

/** What the server says of itself, over a pipe that no other program has. */
export interface Ours {
  has: readonly string[];
  expect(number: string): void | Promise<void>;
  seen(number: string): Seen[] | Promise<Seen[]>;
}

/** Ask at one address. Returns the port it was asked from, or null if nobody is there. Throws if there is no answer. */
function askAt(address: string, { port, host }: Way, number: string): Promise<number | null> {
  return new Promise((resolve, reject) => {
    let from: number | null = null;
    const its = { host: address, port, path: `${HERE}?n=${number}`, headers: { host }, agent: false };
    // For all of the answer. One that comes byte by byte would never be silent.
    const signal = AbortSignal.timeout(ANSWERS_WITHIN);
    const request = get({ ...its, signal }, (response) => {
      response.resume();
      response.on('end', () => resolve(from)).on('error', reject);
    });
    request.on('socket', (socket) => socket.on('connect', () => (from = socket.localPort!)));
    request.on('error', (error: NodeJS.ErrnoException) =>
      NOBODY.includes(error.code!) ? resolve(null) : reject(error)
    );
  });
}

/**
 * Whether it is our server that answers at each address that a browser may try. Another program that passes on what it
 * gets does not pass for it: the server says where the request came in and from which port, and that has to be ours.
 */
export async function isOurs(way: Way, { has, expect, seen }: Ours): Promise<boolean> {
  const number = randomBytes(16).toString('base64url');
  await expect(number);
  const ports = await Promise.all(way.addresses.map((address) => askAt(address, way, number)));
  // Nobody may answer at one that the server does not have.
  if (way.addresses.some((address, n) => has.includes(address) !== (ports[n] !== null))) return false;
  const all = (its: Seen[]) =>
    its
      .map(({ address, from }) => `${address} ${from}`)
      .sort()
      .join();
  const ours = way.addresses.flatMap((address, n) => (ports[n] === null ? [] : [{ address, from: ports[n] }]));
  return all(await seen(number)) === all(ours);
}

export class BrowserUse implements Does {
  private readonly options: BrowserUseOptions;
  private readonly way: Way;
  private child: ChildProcess | null = null;
  private talk: Talk<Keeper, Server> | null = null;
  private has: readonly string[] = [];
  private isOn = false;
  private isTooOld = false;
  private guests: Its[] = [];
  private again = AGAIN;
  private timer?: NodeJS.Timeout;
  /** Counts what an earlier check says nothing about any more. */
  private turns = 0;
  use: Use = 'off';
  /** The last ones. */
  readonly problems: Problem[] = [];

  constructor(options: BrowserUseOptions) {
    this.options = options;
    this.way = thisComputer(options.port ?? PORT);
  }

  /** From the first time on the port is held, also when it is off: whoever else has it is this page for a browser. */
  turn(on: boolean): void {
    this.isOn = on;
    if (on) this.isTooOld = false;
    if (!this.child) return this.start();
    void this.talk!.ask('turn', on).catch(() => undefined);
    if (this.has.length) this.set(on ? 'on' : 'holding');
    this.options.changed?.();
  }

  /** The person turns it on or off, also for the next time. */
  choose(on: boolean): void {
    // Off is off, also if that can’t be kept.
    if (!on) this.turn(false);
    this.options.keep?.(on);
    if (on) this.turn(true);
  }

  state(): State {
    const { isOn: on, isTooOld, use, guests, problems } = this;
    return { on, isTooOld, use, guests, problems };
  }
  /** Send one browser away, or all of them without a code. */
  end(code: string | null): void {
    void this.talk?.ask('end', code).catch(() => undefined);
  }

  private set(use: Use): void {
    if (use === this.use) return;
    this.use = use;
    this.options.changed?.();
  }

  private start(): void {
    clearTimeout(this.timer);
    this.set('starting');
    const { folder, node = [] } = this.options;
    const its = JSON.stringify({ on: this.isOn, port: this.way.port, folder });
    const child = spawn(
      process.execPath,
      [...node, '--disable-sigusr1', fileURLToPath(new URL('../bin/serve.mjs', import.meta.url)), its],
      { stdio: ['ignore', 'inherit', 'inherit', 'ipc'], env: environment() }
    );
    this.child = child;
    const began = Date.now();
    let ends: Use = 'starting';
    const { yes, tell } = this.options.asks;
    const broke = (its: Parameters<Keeper['broke']>[0]) => {
      this.problems.push({ ...its, at: new Date().toISOString() });
      if (this.problems.length > MOST_PROBLEMS) this.problems.shift();
      this.options.changed?.();
    };
    const talk = new Talk<Keeper, Server>((message) => child.connected && child.send(message, () => undefined), {
      ...{ yes, tell, broke },
      opened: (has) => {
        this.has = has;
        this.set(this.isOn ? 'on' : 'holding');
      },
      closed: (why) => {
        ends = 'taken' in why ? 'taken' : 'failed';
        if ('why' in why) broke(why);
      },
      lost: () => void this.turns++,
      tooOld: () => {
        this.isTooOld = true;
        this.choose(false);
      },
      guests: (all) => {
        this.guests = all;
        this.options.changed?.();
      },
    });
    this.talk = talk;
    child.on('message', (message) => talk.hear(message as Message));
    let isGone = false;
    const gone = () => {
      if (isGone) return;
      isGone = true;
      talk.end();
      if (this.child !== child) return;
      this.turns++;
      [this.child, this.talk, this.has, this.guests] = [null, null, [], []];
      this.set(ends);
      if (ends !== 'starting') return;
      if (Date.now() - began > AT_MOST) this.again = AGAIN;
      this.timer = setTimeout(() => this.start(), this.again).unref();
      this.again = Math.min(2 * this.again, AT_MOST);
    };
    child.on('error', gone);
    child.on('exit', gone);
  }

  /** Every browser is told that it is over, and the port is let go of. */
  async stop(): Promise<void> {
    clearTimeout(this.timer);
    const { child, talk } = this;
    [this.child, this.talk, this.has, this.guests] = [null, null, [], []];
    this.turns++;
    this.set('off');
    if (!child || child.exitCode !== null || child.signalCode !== null) return;
    const gone = new Promise((done) => child.once('exit', done));
    talk!.end();
    if (child.connected) child.disconnect();
    const timer = setTimeout(() => child.kill('SIGKILL'), 3000);
    await gone;
    clearTimeout(timer);
  }

  /**
   * An address for a browser that lets it begin, or null if it is not sure that it is Appliance that answers there.
   * It is to be opened at once, and taken back if that did not work.
   */
  async address(): Promise<string | null> {
    const { talk } = this;
    if (!talk || !this.isOn || !this.has.length) return null;
    const ticket = await talk.ask('ticket').catch(() => null);
    if (!ticket) return null;
    const turns = this.turns;
    const { has } = this;
    const is = await isOurs(this.way, {
      has,
      expect: (number) => talk.ask('expect', number),
      seen: (number) => talk.ask('seen', number),
    }).catch(() => false);
    const address = `${this.way.origin}/?open=${ticket}`;
    if (is && this.turns === turns) return address;
    this.takeBack(address);
    return null;
  }
  /** Nothing was opened with it. */
  takeBack(address: string): void {
    void this.talk?.ask('takeBack', new URL(address).searchParams.get('open')!).catch(() => undefined);
  }
}
