/** The appliances there are to get, and the ones that are installed. No views here. */

import { batch, computed, signal, type Signal } from 'aluminium';
import { PLAYER } from './applets.ts';
import { Failures, type Tried, type Ways } from './failures.ts';
import { AtComputer, CANCELLED, Changed, troubleOf, Unavailable, type Trouble } from './host.ts';
import { ask, chooseFile, tell, toast } from './parts.ts';
import { words } from './words.ts';

export type Tier = 'first-party' | 'known' | 'unknown';

/** An appliance in the catalogue. */
export interface Listing {
  id: string;
  name: string;
  version: string;
  about: string;
  license: string;
  publisher: string;
  tier: Tier;
  categories: string[];
  /** What installing takes. */
  source: string;
  /** What the file is, byte for byte. */
  digest: string;
}

/** An appliance on this computer. */
export interface Owned {
  id: string;
  name: string;
  version: string;
  license: string;
  publisher: string;
  tier: Tier;
  /** What it was installed from, as in `Listing`. */
  digest: string;
  running: boolean;
  /** It stopped, and was not meant to. `exit`: the code it ended with. */
  trouble?: { exit?: number };
  /** It has a page to show. Others work unseen. */
  opens: boolean;
}

/** Something an appliance asks for. */
export interface Need {
  id: string;
  text: string;
  required: boolean;
  /** Nothing can give it this yet, even if it is agreed to. */
  notYet?: true;
}

/** Something an installed app was allowed to do. */
export interface Permission {
  id: string;
  text: string;
  /**
   * What taking it back does: the app no longer opens, it loses what it saves
   * from then on, or it does without.
   */
  without: 'closed' | 'forgets' | 'works';
  /** It was not used for 30 days, or never if there is no `since`. */
  unused?: { since?: Date };
  /** It has no use of it yet, as nothing can give it this. */
  notYet?: true;
}

export interface Permissions {
  can: Permission[];
  /** Something was taken back since it was installed. */
  less: boolean;
}

/** What has to be agreed to before it is installed. */
export type Question = (PublisherQuestion | { about: 'needs'; name: string; needs: Need[] }) & {
  /** Of the file that it is about, so that the answer is about no other. An older `appliance` can't check that. */
  digest?: string;
};
interface PublisherQuestion {
  about: 'publisher';
  name: string;
  publisher: string;
  signed: boolean;
  /** The installed app of that name, whose data it gets. */
  replaces?: string;
  /** The same, for the answer. */
  replaced?: string;
}

/** `chosen`: what is allowed so far. What it can't do without is, from the start. */
export interface Asking {
  what: Wanted;
  consent: Consent;
  name: string;
  /** Another file was there by the time of the answer before this. */
  changed: boolean;
  needs: (Need & { chosen: Signal<boolean> })[];
}

export interface Consent {
  /** Install it although nobody vouches for who made it. */
  unknown?: boolean;
  /** That was said about this installed app, by its digest, or about none. */
  replaced?: string;
  /** The ids of the needs that were agreed to. */
  needs?: string[];
  /** Only the file with this digest. What is from the Catalogue always has the one of its `Listing`. */
  digest?: string;
}

/** What is to be installed, as it was when that was asked for: nothing of it is looked up again. */
export interface Wanted {
  source: string;
  /** None for a file of this computer. */
  digest?: string;
  /** The app's, if the Catalogue has it. */
  id?: string;
  name: string;
  /** It failed before. */
  again?: true;
}

/** One that is to be opened, and that nobody vouches for now. `subject`: what exactly this is about. */
export interface Unvouched {
  name: string;
  publisher: string;
  subject: object;
}

/** One that can't be opened without this, which it may not do now. */
export interface Lacking {
  lacks: string;
}

/** To open it all the same: this time, or without asking again for 30 days. */
export interface Accepted {
  subject: object;
  remember: boolean;
}

/**
 * What there is to get. `stale`: it was read a while ago, on the day it was `checked`, and can't be installed from.
 * `refused`: there was a newer one, but it could not be verified, so this is the one before it.
 * `saved`: it did not come from the catalogue now, but is the one that was kept here.
 */
export interface Browsed {
  listings: Listing[];
  stale: boolean;
  refused?: boolean;
  saved?: boolean;
  checked?: Date;
}

/** What installs and runs appliances. It has nothing to do with building them. */
export interface Store {
  browse(): Promise<Browsed>;
  /** The last list could not be verified, whoever read it. Until a later one is, nothing from the Catalogue is installed. */
  refused(): boolean;
  installed(): Promise<Owned[]>;
  /**
   * Install it, or return what has to be agreed to first. Fails for what is `refused`, with `Changed` if
   * there is another file by now, and with `Unavailable` if that can't be checked.
   */
  install(source: string, consent: Consent): Promise<Question | null>;
  /**
   * Start it if it is not running, and return where its page is. If nobody
   * vouches for who made it, return that instead, unless exactly that is `accepted`.
   * The same if it lacks something it needs.
   */
  open(id: string, accepted?: Accepted): Promise<string | Unvouched | Lacking>;
  stop(id: string): Promise<void>;
  /** What an installed one may do. */
  permissions(id: string): Promise<Permissions>;
  /** It may no longer do this. What has to stop for that, stops. */
  takeBack(id: string, permission: string): Promise<void>;
  /** Remove it and its data. */
  uninstall(id: string): Promise<void>;
}

export class Shelf {
  readonly listings = signal<Listing[] | null>(null);
  readonly stale = signal(false);
  /** What came last could not be verified, and was not used. Only a new list ends that, not the saved one. */
  readonly refused = signal(false);
  /** The day the catalogue was last checked, if that is known. */
  readonly checked = signal<Date | null>(null);
  /** The list is the one that was kept here, as the catalogue could not be read. It may still be good. */
  readonly saved = signal(false);
  /** The list that is shown came from the catalogue, and nothing was wrong with it. */
  readonly fresh = computed(
    () => !!this.listings.get() && !this.stale.get() && !this.saved.get() && !this.trouble.get()
  );
  /** The catalogue is being read. */
  readonly looking = signal(false);
  readonly owned = signal<Owned[] | null>(null);
  /** That is how it is now: it was read, and is not being read again. */
  readonly listed = signal(false);
  /** Why the catalogue, or what is installed, can't be shown. */
  readonly trouble = signal<Trouble | null>(null);
  readonly ownTrouble = signal<Trouble | null>(null);
  readonly query = signal('');
  readonly category = signal('');
  /** How often they were put back, for a field that has its own text. */
  readonly cleared = signal(0);
  /** What is being installed, opened or removed, by id or source. */
  readonly busy = signal<string | null>(null);
  /** What has to be allowed before the app from `source` is installed. */
  readonly asking = signal<Asking | null>(null);
  /** The path of an app's file, to add it. Spaces round it are part of it, except while it is typed. */
  readonly file = signal('');
  /** Its file is being installed or asked about, so the path stays what this is about. */
  readonly adding = computed(() => {
    const path = this.file.get();
    return path !== '' && (this.busy.get() === path || this.asking.get()?.what.source === path);
  });
  /** The app that is being opened, until its page is there, or why there is none. Each time it is another one of these. */
  readonly starting = signal<{ id: string } | null>(null);
  /** The page of the appliance that is open. */
  readonly page = signal<string | null>(null);
  readonly pageTrouble = signal<Trouble | null>(null);
  /** What is being opened waits for a yes. `again`: it is not what the last yes was about. */
  readonly unvouched = signal<(Unvouched & { again: boolean }) | null>(null);
  /** What the one being opened needs and may not do. */
  readonly lacks = signal<string | null>(null);
  /** What the app may do whose page is shown, once it is known, or why it is not. */
  readonly permissions = signal<Permissions | null>(null);
  readonly permissionTrouble = signal<Trouble | null>(null);
  /** Why this app was not installed, for its page. `why`: null if it changed since it was looked at. */
  readonly stopped = signal<{ id: string; why: Trouble | null } | null>(null);
  private about: string | null = null;
  /** That the app that is open stopped by itself was said. */
  private ended = false;
  private asked = 0;
  private opening = 0;
  private listing = 0;
  private browsing = 0;
  private readonly store: Store;
  private readonly failures: Failures;
  /** There is a dialog for files. A browser has none. */
  picks = false;

  constructor(store: Store, failures = new Failures(() => '')) {
    this.store = store;
    this.failures = failures;
  }

  /** To choose from. One category is no choice. */
  readonly categories = computed(() => {
    const all = [...new Set((this.listings.get() ?? []).flatMap((l) => l.categories))].sort();
    return all.length > 1 ? all : [];
  });
  readonly found = computed(() => {
    const words = this.query.get().trim().toLowerCase();
    const category = this.category.get();
    return (this.listings.get() ?? []).filter(
      (l) =>
        (!category || l.categories.includes(category)) &&
        [l.name, l.about, l.publisher, ...l.categories].join('\n').toLowerCase().includes(words)
    );
  });

  /** Search for nothing, in every category. */
  showAll(): void {
    batch(() => {
      this.query.set('');
      this.category.set('');
      this.cleared.update((n) => n + 1);
    });
  }

  async refresh(): Promise<void> {
    await Promise.all([this.list(), this.browse()]);
  }

  /** Read what there is to get. What was read before stays until there is something newer. */
  async browse(): Promise<void> {
    const turn = ++this.browsing;
    batch(() => {
      this.trouble.set(null);
      this.looking.set(true);
    });
    const [found, trouble] = await this.store.browse().then(
      (found) => [found, null] as const,
      (error: Error) => [null, troubleOf(error)] as const
    );
    if (turn !== this.browsing) return;
    batch(() => {
      this.looking.set(false);
      if (found) {
        this.listings.set(found.listings);
        // One that is offered no more could not be left either.
        if (!this.categories.peek().includes(this.category.peek())) this.category.set('');
        const refused = !!found.refused || (!!found.saved && this.refused.peek());
        this.refused.set(refused);
        this.stale.set(found.stale || refused);
        this.saved.set(!!found.saved);
        this.checked.set(found.checked ?? null);
        return;
      }
      if (trouble.is === 'unverified') this.refused.set(true);
      if (this.listings.peek()) this.stale.set(true);
      else this.trouble.set(trouble);
    });
    if (found) this.dropOld();
  }
  /** Ask no more about a file that the Catalogue has another of by now. While it is installed, that looks itself. */
  private dropOld(): void {
    const now = this.asking.peek();
    if (!now?.what.digest || this.busy.peek() === now.what.source) return;
    const all = this.listings.peek() ?? [];
    if (all.some(({ source, digest }) => source === now.what.source && digest === now.what.digest)) return;
    // Another file can have another address too.
    const listed = all.find(({ id }) => id === now.what.id);
    batch(() => {
      this.asking.set(null);
      if (listed && listed.id === this.about) this.stopped.set({ id: listed.id, why: null });
    });
  }
  /** Show what `Store.refused` says now. It is the store that keeps to it. */
  heed(): void {
    if (!this.store.refused()) return;
    batch(() => {
      this.refused.set(true);
      this.stale.set(true);
    });
  }
  /** Stop waiting for what there is to get. */
  stopBrowsing(): void {
    this.browsing++;
    batch(() => {
      this.looking.set(false);
      this.trouble.set(CANCELLED);
    });
  }
  /** Stop waiting for what is installed. */
  stopListing(): void {
    this.listing++;
    this.ownTrouble.set(CANCELLED);
  }

  async list(): Promise<void> {
    // Whatever an earlier one says, late or not, is no longer so.
    const turn = ++this.listing;
    batch(() => {
      this.ownTrouble.set(null);
      this.listed.set(false);
    });
    try {
      const owned = await this.store.installed();
      if (turn !== this.listing) return;
      batch(() => {
        this.owned.set(owned);
        this.listed.set(true);
      });
      this.tellEnd(owned);
      void this.readPermissions();
    } catch (error) {
      if (turn === this.listing) this.ownTrouble.set(troubleOf(error as Error));
    }
  }

  /** The app that a person is in is gone: nothing else they do there works. */
  private tellEnd(owned: Owned[]): void {
    const open = this.page.peek() !== null && owned.find(({ id }) => PLAYER + id === this.failures.here());
    if (!open || !open.trouble || this.ended) return;
    this.ended = true;
    tell(words.app.stopped(open.name), 'assertive');
  }

  /** This app's page is shown, or none is. */
  look(id: string | null): void {
    this.about = id;
    this.stopped.set(null);
    this.permissions.set(null);
    void this.readPermissions();
  }

  /** What was read before stays until there is something newer. */
  async readPermissions(): Promise<void> {
    const turn = ++this.asked;
    const id = this.about;
    this.permissionTrouble.set(null);
    // One that is not installed may do nothing yet.
    if (!id || !this.owned.peek()?.some((o) => o.id === id)) return;
    try {
      const all = await this.store.permissions(id);
      if (turn === this.asked) this.permissions.set(all);
    } catch (error) {
      if (turn !== this.asked) return;
      batch(() => {
        this.permissions.set(null);
        this.permissionTrouble.set(troubleOf(error as Error));
      });
    }
  }

  takeBack(owned: Owned, permission: Permission): void {
    const { id, name } = owned;
    ask(
      words.page.askTakeBack(permission.text),
      words.page.without[permission.without](name),
      { title: words.page.takeBack, destructive: true },
      () => {
        const work = async () => {
          await this.store.takeBack(id, permission.id);
          await this.list();
        };
        void this.during(id, words.page.notTakenBack, work, { again: () => this.takeBack(owned, permission) });
      }
    );
  }

  /** One thing at a time. Says `not` if it went wrong, and returns whether it did not. `ways`: trying again asks what was asked before. */
  private async during(
    what: string,
    not: string,
    work: () => Promise<void>,
    ways: Ways,
    from?: Tried
  ): Promise<boolean> {
    if (this.busy.peek()) return false;
    const fail = this.failures.attempt(from);
    this.stopped.set(null);
    this.busy.set(what);
    try {
      await work();
      return true;
    } catch (error) {
      fail(not, error, ways);
      return false;
    } finally {
      this.busy.set(null);
    }
  }

  /** What is installed is the file that this is about, whatever the Catalogue has by the time of each answer. */
  get({ source, digest }: Listing): Promise<void> {
    return this.install(source, { digest });
  }

  install(source: string, asked: Consent = {}, from?: Tried): Promise<void> {
    const listed = this.listings.peek()?.find((l) => l.source === source);
    const digest = asked.digest ?? listed?.digest;
    const name = listed?.name ?? words.installed.quoted(source.split(/[\\/]/).pop()!);
    return this.start({ source, digest, id: listed?.id, name }, asked, from);
  }

  /** `from`: where this was done, if that is not what is shown. */
  private async start(what: Wanted, asked: Consent, from = this.failures.from()): Promise<void> {
    const { source, digest, id, name } = what;
    const consent = { ...asked, ...(digest && { digest }) };
    let isOther = false;
    // Nothing was agreed to, so this is from the beginning.
    const anew = !asked.unknown && !asked.needs;
    const work = async () => {
      // What was agreed to before is not for this.
      if (anew && this.asking.peek()?.what.source === source) this.asking.set(null);
      this.heed();
      // From a file: whatever was typed since, this is the one it is about.
      if (!digest) this.file.set(source);
      // It may be good again by now.
      else if (what.again && this.stale.peek()) {
        await this.browse();
        this.heed();
      }
      // Also if it was asked about while the list was still good.
      if (this.stale.peek() && digest) {
        this.asking.set(null);
        throw new Error(this.refused.peek() ? words.browse.unverified : words.browse.offline);
      }
      const question = await this.store.install(source, consent).catch(async (error) => {
        const changed = error instanceof Changed;
        const ends = changed || error instanceof Unavailable || error instanceof AtComputer;
        if (ends) this.asking.set(null);
        // There is another file at this path now, and nothing was agreed to about it.
        if (changed && !digest) {
          isOther = true;
          return this.store.install(source, {});
        }
        if (changed) await this.refresh();
        if (!id || id !== this.about || !ends) throw error;
        this.stopped.set({ id, why: changed ? null : troubleOf(error) });
        return 'stopped' as const;
      });
      if (question === 'stopped') return;
      this.asking.set(null);
      if (question?.about === 'publisher') return this.askAnyway(what, question, isOther, from);
      if (question) {
        // Only what was agreed to about this file.
        const before = isOther ? {} : consent;
        const needs = question.needs.map((need) => ({ ...need, chosen: signal(need.required) }));
        return this.asking.set({
          what,
          consent: { ...before, ...(question.digest && { digest: question.digest }) },
          name: question.name,
          changed: isOther,
          needs,
        });
      }
      if (this.file.peek() === source) this.file.set('');
      await this.list();
      // A file has a name of its own, which says less than that of the app in it. What another
      // file at its path has in it is not known, as nothing was asked about that one.
      const now = !isOther && this.owned.peek()?.find((o) => o.digest === consent.digest);
      toast(words.installed.isInstalled(now ? now.name : name));
    };
    const ways = {
      // Of what was agreed to, nothing is kept: only which file it is.
      again: () => void this.start({ ...what, again: true }, {}),
      ...(!digest && this.picks && { instead: this.another }),
    };
    await this.during(source, words.installed.notInstalled(name), work, ways, from);
    this.dropOld();
  }

  private readonly another = { title: words.installed.another, run: () => this.choose() };
  /** Let an app's file be chosen, and install it. */
  choose(): void {
    if (this.busy.peek()) return;
    const from = this.failures.from();
    chooseFile(words.installed.choose, 'zip', (path) => {
      if (path === null)
        this.failures.attempt(from)(words.installed.noFile, words.installed.unreadable, { instead: this.another });
      else void this.install(path, {}, from);
    });
  }

  /** The question was agreed to: carry on. */
  agree(): void {
    const now = this.asking.peek();
    if (!now) return;
    // Whatever its box says, nothing is allowed that does nothing yet.
    const needs = now.needs.filter(({ chosen, notYet }) => chosen.peek() && !notYet).map(({ id }) => id);
    void this.start(now.what, { ...now.consent, needs });
  }

  /** As if it could do harm: Return is no. */
  private askAnyway(what: Wanted, question: Question & { about: 'publisher' }, isOther: boolean, from: Tried) {
    const { name, publisher, signed, replaces, replaced, digest } = question;
    ask(
      words.asks.unknown(name),
      [
        isOther && words.asks.changed,
        words.asks.unknownHelp(publisher, signed),
        replaces && words.asks.replaces(replaces),
      ]
        .filter(Boolean)
        .join(' '),
      { title: words.asks.anyway, destructive: true },
      // What was allowed before this question was about an app that may be gone.
      () => void this.start(what, { unknown: true, ...(replaced && { replaced }), ...(digest && { digest }) }, from)
    );
  }

  async open(id: string, accepted?: Accepted): Promise<void> {
    // What an earlier one answers is not about the one that is shown now.
    const turn = ++this.opening;
    this.ended = false;
    batch(() => {
      this.starting.set({ id });
      this.page.set(null);
      this.pageTrouble.set(null);
      this.unvouched.set(null);
      this.lacks.set(null);
    });
    try {
      const now = await this.store.open(id, accepted);
      if (turn === this.opening)
        batch(() => {
          this.starting.set(null);
          if (typeof now === 'string') this.page.set(now);
          else if ('lacks' in now) this.lacks.set(now.lacks);
          else this.unvouched.set({ ...now, again: Boolean(accepted) });
        });
      await this.list();
    } catch (error) {
      // Nobody waits for it any more, but what became of it is said where the app is.
      if (turn !== this.opening) return this.list();
      batch(() => {
        this.starting.set(null);
        this.pageTrouble.set(troubleOf(error as Error));
      });
    }
  }
  /** Wait no longer for the app that is being opened. Its start can't be called off, so the list says how that went. */
  stopOpening(): void {
    this.opening++;
    this.starting.set(null);
  }

  stop({ id, name }: Pick<Owned, 'id' | 'name'>): Promise<boolean> {
    const work = async () => {
      await this.store.stop(id);
      await this.list();
    };
    return this.during(id, words.installed.notStopped(name), work, { again: () => void this.stop({ id, name }) });
  }

  uninstall(owned: Owned): void {
    const { id, name } = owned;
    ask(
      words.installed.askUninstall(name),
      words.installed.askUninstallHelp,
      { title: words.installed.doUninstall, destructive: true },
      () => {
        const work = async () => {
          await this.store.uninstall(id);
          await this.list();
        };
        void this.during(id, words.installed.notUninstalled(name), work, { again: () => this.uninstall(owned) });
      }
    );
  }
}
