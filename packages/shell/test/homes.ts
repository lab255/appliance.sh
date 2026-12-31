// What the first page of the Catalogue is drawn from, with none, one and five
// apps, and with a list that is old or can't be had. For its test and its pictures.
import { Unreachable, type Host } from '../src/host.ts';
import type { Browsed, Listing, Owned } from '../src/shelf.ts';

const listing = (name: string, about: string, publisher: string, tier: Listing['tier'], category: string): Listing => {
  const id = name.toLowerCase().replaceAll(' ', '-');
  const [version, license, digest] = ['1.2.0', 'MIT', `sha256:${id}`];
  const source = `https://example.com/${id}.appliance.zip`;
  return { id, name, about, publisher, tier, source, digest, version, license, categories: [category] };
};
const have = ({ id, name, version, license, publisher, tier, digest }: Listing, its: Partial<Owned> = {}): Owned => ({
  ...{ id, name, version, license, publisher, tier, digest, running: false, opens: true },
  ...its,
});

const NOTES = listing('Notes Suite', 'Notes for a household or a team.', 'Appliance', 'first-party', 'Writing');
const BOOK = listing(
  'OpenBook',
  'Keep notes, plans and pages of your own, link them to each other, and find them again. Everything stays on this computer.',
  'Appliance',
  'first-party',
  'Writing'
);
const RECIPES = listing('Recipe Box', 'Keep recipes, and print a shopping list.', 'Plum & Rye', 'known', 'Home');
const FEEDS = listing('Feed Reader', 'Follow blogs without an account.', 'Lantern', 'known', 'Reading');
const PHOTOS = listing('Photo Sorter', 'Finds duplicates in a folder.', 'R. Someone', 'unknown', 'Photos');
const JOURNAL = listing('Journal', 'A private diary.', 'Appliance', 'first-party', 'Writing');
const GARDEN = listing('Garden Log', 'What was sown, and when.', 'Lantern', 'known', 'Home');
const LISTED = [NOTES, BOOK, RECIPES, FEEDS, PHOTOS];
const FIVE = [
  have(BOOK, { running: true }),
  have(JOURNAL),
  have(RECIPES, { version: '1.1.0' }),
  have(FEEDS, { opens: false, running: true }),
  have(GARDEN, { trouble: { exit: 1 } }),
];

interface Home {
  listed: Listing[] | null;
  /** `null`: it is not known yet. */
  installed: Owned[] | null;
  old?: Partial<Browsed>;
}
export const HOMES = {
  none: { listed: [], installed: [] },
  'one listed': { listed: [BOOK], installed: [] },
  'one installed': { listed: [BOOK], installed: [have(BOOK, { running: true })] },
  'one other listed': { listed: [FEEDS], installed: [] },
  'from files': { listed: [], installed: [have(JOURNAL), have(GARDEN, { opens: false, trouble: { exit: 1 } })] },
  'five listed': { listed: LISTED, installed: [have(BOOK)] },
  'one category left': {
    listed: LISTED.map((each) => (each.categories[0] === 'Writing' ? each : { ...each, categories: [] })),
    installed: [have(BOOK)],
  },
  'no Writing': { listed: LISTED.filter((each) => each.categories[0] !== 'Writing'), installed: [have(BOOK)] },
  'five of Appliance': {
    listed: [NOTES, BOOK, JOURNAL, { ...RECIPES, tier: 'first-party' }, { ...FEEDS, tier: 'first-party' }],
    installed: [],
  },
  'five installed': { listed: [...LISTED, JOURNAL, GARDEN], installed: FIVE },
  'not reached': { listed: null, installed: [have(BOOK), have(JOURNAL)] },
  'not known yet': { listed: LISTED, installed: null },
  old: { listed: LISTED, installed: [have(BOOK)], old: { stale: true, checked: new Date(2026, 11, 1, 12) } },
} satisfies Record<string, Home>;
export type HomeCase = keyof typeof HOMES;

/** The host has these from now on, until what this gives is called. */
export function furnish({ store }: Host, name: HomeCase): () => void {
  const { listed, installed, old }: Home = HOMES[name];
  const { browse, installed: own } = store;
  Object.assign(store, {
    browse: async (): Promise<Browsed> => {
      if (!listed) throw new Unreachable('it did not answer');
      return { listings: listed, stale: false, checked: new Date(), ...old };
    },
    installed: () => (installed ? Promise.resolve(installed) : new Promise(() => undefined)),
  });
  return () => void Object.assign(store, { browse, installed: own });
}
