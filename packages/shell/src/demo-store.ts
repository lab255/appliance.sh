import type { Accepted, Consent, Listing, Owned, Question, Store, Tier, Unvouched } from './shelf.ts';

const listing = (name: string, about: string, publisher: string, tier: Tier, category: string): Listing => {
  const id = name.toLowerCase().replaceAll(' ', '-');
  const source = `https://example.com/${id}.appliance.zip`;
  return { id, name, about, publisher, tier, source, version: '1.2.0', license: 'MIT', categories: [category] };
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
  private readonly remembered = new Set<string>();
  private readonly page?: (name: string) => string;
  /** `page`: a page to show for an appliance, where there can be one. */
  constructor(page?: (name: string) => string) {
    this.page = page;
    this.add(LISTINGS[0]);
  }
  private add({ id, name, version, publisher, tier }: Listing): void {
    this.have.set(id, { id, name, version, publisher, tier, running: false, opens: true });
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
  async install(source: string, { unknown, needs }: Consent): Promise<Question | null> {
    const item = LISTINGS.find((l) => l.source === source);
    if (!item) throw new Error('this is sample data, so files can’t be read');
    const { name, publisher } = item;
    if (item.tier === 'unknown' && !unknown) return { about: 'publisher', name, publisher, signed: false };
    if (item.tier !== 'first-party' && !needs) {
      return {
        about: 'needs',
        name,
        needs: [
          { id: 'net', text: `Connect to ${item.id}.example.com`, required: true },
          { id: 'files', text: 'Read a folder on this computer (Pictures)', required: false },
        ],
      };
    }
    await new Promise((resolve) => setTimeout(resolve, 600));
    this.add(item);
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
  async uninstall(id: string): Promise<void> {
    this.have.delete(id);
    this.remembered.delete(id);
  }
}
