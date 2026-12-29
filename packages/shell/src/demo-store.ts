import type {
  Accepted,
  Consent,
  Listing,
  Owned,
  Permission,
  Permissions,
  Question,
  Store,
  Tier,
  Unvouched,
} from './shelf.ts';
import { Changed } from './host.ts';
import { words } from './words.ts';

const listing = (name: string, about: string, publisher: string, tier: Tier, category: string): Listing => {
  const id = name.toLowerCase().replaceAll(' ', '-');
  const source = `https://example.com/${id}.appliance.zip`;
  const [version, license, digest] = ['1.2.0', 'MIT', `sha256:${id}`];
  return { id, name, about, publisher, tier, source, digest, version, license, categories: [category] };
};

const LISTINGS = [
  listing('Journal', 'A private diary that stays on your computer.', 'Appliance', 'first-party', 'Writing'),
  listing('Notes Suite', 'Shared notes with search, for a household or a team.', 'Appliance', 'first-party', 'Writing'),
  listing('Recipe Box', 'Keep recipes, scale them, and print a shopping list.', 'Plum & Rye', 'known', 'Home'),
  listing('Feed Reader', 'Follow blogs and newsletters without an account.', 'Lantern', 'known', 'Reading'),
  listing('Photo Sorter', 'Finds duplicates in a folder you choose.', 'R. Someone', 'unknown', 'Photos'),
];

/** Sample appliances. Nothing is downloaded or run. */
export class DemoStore implements Store {
  private readonly have = new Map<string, Owned>();
  private readonly may = new Map<string, Permission[]>();
  /** Those that something was taken back from. */
  private readonly less = new Set<string>();
  private readonly remembered = new Set<string>();
  private readonly page?: (name: string) => string;
  /** `page`: a page to show for an appliance, where there can be one. */
  constructor(page?: (name: string) => string) {
    this.page = page;
    this.add(LISTINGS[0]);
    this.may.set('journal', [
      { id: 'mount:data', text: words.asks.ownFiles('data'), without: 'forgets' },
      {
        id: 'net',
        text: words.asks.connect('weather.example.com'),
        without: 'closed',
        unused: { since: new Date(2026, 10, 2, 12) },
      },
      { id: 'files', text: words.asks.folder('Pictures', true), without: 'works', notYet: true },
    ]);
  }
  private add({ id, name, version, license, publisher, tier, digest }: Listing): void {
    this.have.set(id, { id, name, version, license, publisher, tier, digest, running: false, opens: true });
  }
  async browse() {
    return { listings: LISTINGS, stale: false, checked: new Date() };
  }
  refused() {
    return false;
  }
  async installed(): Promise<Owned[]> {
    return [...this.have.values()].map((owned) => ({ ...owned }));
  }
  async install(source: string, { unknown, needs, digest }: Consent): Promise<Question | null> {
    const item = LISTINGS.find((l) => l.source === source);
    if (!item) throw new Error('this is sample data, so files can’t be read');
    if (digest !== item.digest) throw new Changed(words.page.changed);
    const { name, publisher } = item;
    if (item.tier === 'unknown' && !unknown) return { about: 'publisher', name, publisher, signed: false };
    if (item.tier !== 'first-party' && !needs) {
      return {
        about: 'needs',
        name,
        needs: [
          { id: 'net', text: words.asks.connect(`${item.id}.example.com`), required: true },
          { id: 'files', text: words.asks.folder('Pictures', true), required: false, notYet: true },
        ],
      };
    }
    await new Promise((resolve) => setTimeout(resolve, 600));
    this.add(item);
    this.less.delete(item.id);
    if (needs)
      this.may.set(
        item.id,
        needs.map((need) =>
          need === 'net'
            ? { id: need, text: words.asks.connect(`${item.id}.example.com`), without: 'closed' }
            : { id: need, text: words.asks.folder('Pictures', true), without: 'works', notYet: true }
        )
      );
    return null;
  }
  async open(id: string, accepted?: Accepted): Promise<string | Unvouched> {
    const owned = this.have.get(id);
    if (!owned) throw new Error('it is not installed');
    if (accepted?.remember) this.remembered.add(id);
    if (owned.tier === 'unknown' && !owned.running && !accepted && !this.remembered.has(id)) {
      return { name: owned.name, publisher: owned.publisher, subject: { id } };
    }
    await new Promise((resolve) => setTimeout(resolve, 400));
    owned.running = true;
    if (this.page) return this.page(owned.name);
    throw new Error('this is sample data, so nothing really runs');
  }
  async stop(id: string): Promise<void> {
    const owned = this.have.get(id);
    if (owned) owned.running = false;
  }
  async permissions(id: string): Promise<Permissions> {
    return { can: [...(this.may.get(id) ?? [])], less: this.less.has(id) };
  }
  async takeBack(id: string, permission: string): Promise<void> {
    this.less.add(id);
    this.may.set(
      id,
      (this.may.get(id) ?? []).filter((p) => p.id !== permission)
    );
  }
  async uninstall(id: string): Promise<void> {
    this.have.delete(id);
    this.may.delete(id);
    this.less.delete(id);
    this.remembered.delete(id);
  }
}
