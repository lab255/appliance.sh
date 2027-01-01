/**
 * Appliance on the computer, for a page in a browser. It asks for what a browser
 * may have done, and for nothing else: whatever is not here is not even sent.
 */

import { PREFS } from './applets.ts';
import { Refusal, type Connection } from './connection.ts';
import { AtComputer, Changed, Unavailable, Unreachable, type Host, type Plugins, type Shown } from './host.ts';
import { calls, fits, type Args, type CallName, type Returns } from './serve/api.ts';
import type { Browsed, Consent, Listing, Owned, Store } from './shelf.ts';
import { words } from './words.ts';

function errorOf({ error }: Refusal): Error {
  if (error.code === 'needs-computer') return new AtComputer(words.remote.asks[error.about]);
  const why = words.remote.codes[error.code];
  if (error.code === 'changed') return new Changed(why);
  if (error.code === 'unavailable') return new Unavailable(why);
  return error.code === 'unreachable' ? new Unreachable(why) : new Error(why);
}

/** What is asked for in a browser of something that is only on the computer. */
const never = (): never => {
  throw new Unavailable(words.remote.onComputer);
};
const notHere = async (): Promise<never> => never();

class RemoteStore implements Store {
  private readonly connection: Connection;
  constructor(connection: Connection) {
    this.connection = connection;
  }
  private async ask<N extends CallName>(name: N, args: Args<N>): Promise<Returns<N>> {
    try {
      return await this.connection.call(name, args);
    } catch (error) {
      throw error instanceof Refusal ? errorOf(error) : error;
    }
  }

  async browse(): Promise<Browsed> {
    const { listings, stale, checked } = await this.ask('catalogue.browse', {});
    return {
      // Where it is downloaded from is not told. Which one it is, is.
      listings: listings.map((one): Listing => ({ ...one, source: `${one.id} ${one.version}` })),
      stale,
      ...(checked && { checked: new Date(checked) }),
    };
  }
  /** It is the computer that keeps to it, and says so with each list. */
  refused(): boolean {
    return false;
  }
  async installed(): Promise<Owned[]> {
    const all = await this.ask('catalogue.installed', {});
    return all.map((one): Owned => ({ ...one, license: '', digest: '' }));
  }
  async install(source: string, { digest }: Consent): Promise<null> {
    const [, id, version] = /^(\S+) (.*)$/s.exec(source) ?? [];
    const its = { id, version, digest };
    // The Catalogue allows more than what can be asked for from here.
    if (!fits(calls['catalogue.install'].args, its)) throw new AtComputer(words.remote.oddVersion);
    return this.ask('catalogue.install', its);
  }
  async open(id: string): Promise<Shown> {
    const { url } = await this.ask('catalogue.open', { id });
    // A browser opens a tab only right after a press. Otherwise the person presses again.
    if (navigator.userActivation?.isActive) this.connection.around.openTab(url);
    return { url, store: null };
  }
  async stop(id: string): Promise<void> {
    await this.ask('catalogue.stop', { id });
  }
  permissions = notHere;
  takeBack = notHere;
  uninstall = notHere;
}

const plugins: Plugins = {
  ...{ code: false, plain: true },
  ...{ list: notHere, save: notHere, turn: notHere, remove: notHere, picks: notHere, savePicks: notHere },
  ...{ suspects: notHere, load: notHere, readKept: notHere, writeKept: notHere },
};

export class RemoteHost implements Host {
  readonly only = 'catalogue';
  /** What answers is always the app itself. */
  readonly packaged = true;
  readonly remote: Connection;
  readonly store: Store;
  readonly plugins = plugins;

  constructor(connection: Connection) {
    this.remote = connection;
    this.store = new RemoteStore(connection);
  }

  /** Whoever comes from Appliance knows what it is. */
  async prefs() {
    return { ...PREFS, welcomed: true as const };
  }
  savePrefs = notHere;
  /** There is one window, and closing the page ends nothing on the computer. */
  show = () => false;
  alone = () => undefined;
  close = () => undefined;
  reopen = () => false;

  list = notHere;
  converts = notHere;
  start = notHere;
  shutDown = never;
  board = notHere;
  change = notHere;
  forget = notHere;
  shell = never;
  interrupt = never;
  run = never;
  stop = never;
  page = notHere;
  write = notHere;
  read = notHere;
  remove = notHere;
  agents = notHere;
  agentSettings = notHere;
  saveAgentSettings = notHere;
  connect = notHere;
  disconnect = notHere;
  prepare = notHere;
  reach = never;
  handOff = notHere;
}
