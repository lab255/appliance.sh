/**
 * A board: the buttons over an appliance's shell and the blocks above it.
 *
 * Boards are meant to be shared, so a board is untrusted: reading one never
 * runs anything, and the UI runs its commands only when someone presses
 * them. Unknown fields are refused rather than dropped, because saving
 * would otherwise delete what a newer version wrote.
 */

import { words } from './words.ts';

export const VERSION = 1;

export interface Board {
  version: number;
  name: string;
  /** `vm`: a machine of its own. Without it, one shared with other appliances. */
  isolation?: 'vm';
  toolbar: Action[];
  blocks: Block[];
  notes: Note[];
}

/** Feedback on a part of the board. */
export interface Note {
  id: string;
  /**
   * The part: `block.<id>`, `run.<id>` (a button), `board`, `toolbar`, `shell` or `desktop`.
   * `app.<id>` is the page of the installed app that a card shows, written in Appliance's own box, and
   * `page.<id>` one that the page may have written: see `setApart`.
   * With a `spot`, one on a `block.<id>` came from the page in that card.
   */
  on: string;
  /** Where inside it: in the page a preview shows, or in Appliance's own window. */
  spot?: Spot;
  text: string;
}

export interface Spot {
  /** The page's address, or the window's page. */
  page: string;
  /** A CSS selector, or a `testId` of the window. */
  element: string;
  /** What was there, to recognise it by. */
  shows: string;
}

/** What a page can make a spot say is limited, as the page may be anyone's. */
const SPOT = { page: 500, element: 500, shows: 300 };

export function parseSpot(value: unknown): Spot {
  const from = fields(value, 'a spot', Object.keys(SPOT));
  const part = (name: keyof typeof SPOT) => text(from, name, 'a spot').slice(0, SPOT[name]);
  return { page: part('page'), element: part('element'), shows: part('shows') };
}

/** What HTML has for a page to be built of. Any other name is the page's own. */
export const TAGS = new Set(
  (
    'a abbr address article aside audio b blockquote body br button canvas caption code col colgroup data dd del details dfn ' +
    'dialog div dl dt em fieldset figcaption figure footer form h1 h2 h3 h4 h5 h6 header hgroup hr html i iframe img ' +
    'input ins kbd label legend li main mark menu meter nav ol optgroup option output p path picture pre progress q ' +
    's samp search section select small span strong sub summary sup svg table tbody td textarea tfoot th thead time ' +
    'tr u ul var video'
  ).split(' ')
);
/** The path of a page that can be commented on, with its first sign. */
export const LONGEST_PATH = 201;
const STEP = /^([a-z][a-z0-9-]*|\*)(:nth-child\([0-9]{1,5}\))?$/;

/** What the page of an installed app may say: which element, by its place, and nothing in its own words. */
export function parsePoint(value: unknown): Spot {
  const from = fields(value, 'a place', ['page', 'element']);
  const [page, element] = [text(from, 'page', 'a place'), text(from, 'element', 'a place')];
  if (element.length > SPOT.element) throw new Error('a place is too long');
  const steps = element.split(' > ').map((step) => {
    const [, tag, nth = ''] = STEP.exec(step) ?? [];
    if (!tag) throw new Error('a place is not one');
    return (TAGS.has(tag) ? tag : '*') + nth;
  });
  // No query and nothing after a #, which may carry more than a place.
  if (page.length > LONGEST_PATH || !/^\/[\w./~%-]*$/.test(page)) throw new Error('the page of a place is not one');
  return { page, element: steps.join(' > '), shows: '' };
}

/** A toolbar button: a command typed into the shell for you. */
export interface Action {
  id: string;
  title: string;
  run: string;
  /** Ask first, showing the command. */
  confirm?: boolean;
}

/** `command` runs to its end; `service` keeps running until stopped. */
export type BlockKind = 'command' | 'service' | 'preview' | 'note';

/** `source` is what the kind is set up with: a command, an address or a text. */
export interface Block {
  id: string;
  title: string;
  kind: BlockKind;
  source: string;
}

/** The name each kind gives its source in the file. On screen it has one in words.ts. */
export const SOURCE: Record<BlockKind, 'run' | 'url' | 'text'> = {
  command: 'run',
  service: 'run',
  preview: 'url',
  note: 'text',
};

export const runs = (kind: BlockKind) => kind === 'command' || kind === 'service';

export const newBoard = (name: string): Board => ({ version: VERSION, name, toolbar: [], blocks: [], notes: [] });

export type Fields = Record<string, unknown>;

export function fields(value: unknown, what: string, allowed: string[]): Fields {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new Error(`${what} is not an object`);
  const extra = Object.keys(value).find((key) => !allowed.includes(key));
  if (extra !== undefined) throw new Error(`${what} has an unknown field “${extra}”`);
  return value as Fields;
}

export function text(from: Fields, name: string, what: string): string {
  const value = from[name];
  if (typeof value !== 'string') throw new Error(`${what} needs a text “${name}”`);
  return value;
}

export function list(value: unknown, what: string): unknown[] {
  if (value === undefined) return [];
  if (!Array.isArray(value)) throw new Error(`${what} is not a list`);
  return value;
}

/** A button or block without its id, as a plugin has them too. `more`: the other fields it may have. */
export function parseButton(item: unknown, more: string[]): { from: Fields; button: Omit<Action, 'id'> } {
  const from = fields(item, 'a button', [...more, 'title', 'run', 'confirm']);
  if (from.confirm !== undefined && typeof from.confirm !== 'boolean') throw new Error('“confirm” is true or false');
  const button = { title: text(from, 'title', 'a button'), run: text(from, 'run', 'a button') };
  return { from, button: from.confirm ? { ...button, confirm: true } : button };
}

export function parseContent(item: unknown, more: string[]): { from: Fields; block: Omit<Block, 'id'> } {
  const kind = (item as Fields | null)?.kind;
  if (typeof kind !== 'string' || !Object.hasOwn(SOURCE, kind)) throw new Error(`unknown card “${String(kind)}”`);
  const field = SOURCE[kind as BlockKind];
  const from = fields(item, 'a card', [...more, 'title', 'kind', field]);
  const block = {
    title: text(from, 'title', 'a card'),
    kind: kind as BlockKind,
    source: text(from, field, 'a card'),
  };
  if (kind === 'preview' && block.source && !isAddress(block.source)) {
    throw new Error(`“${block.title}” must open an http or https address, or an installed app`);
  }
  return { from, block };
}

export function parseBoard(json: string): Board {
  const top = fields(JSON.parse(json), 'the board', ['version', 'name', 'isolation', 'toolbar', 'blocks', 'notes']);
  if (top.version !== VERSION) {
    throw new Error(`version ${String(top.version)} is not supported (Appliance reads version ${VERSION})`);
  }
  const board = newBoard(text(top, 'name', 'the board'));
  // The words appliance manifests use. An unknown policy must not pass for none.
  if (top.isolation === 'vm') board.isolation = 'vm';
  else if (top.isolation !== undefined && top.isolation !== 'shared') throw new Error('“isolation” is shared or vm');
  for (const item of list(top.toolbar, 'the toolbar')) {
    const { from, button } = parseButton(item, ['id']);
    board.toolbar.push({ id: text(from, 'id', 'a button'), ...button });
  }
  for (const item of list(top.blocks, 'the cards')) {
    const { from, block } = parseContent(item, ['id']);
    board.blocks.push({ id: text(from, 'id', 'a card'), ...block });
  }
  for (const item of list(top.notes, 'the notes')) {
    const from = fields(item, 'a note', ['id', 'on', 'spot', 'text']);
    board.notes.push({
      id: text(from, 'id', 'a note'),
      on: text(from, 'on', 'a note'),
      ...(from.spot === undefined ? {} : { spot: parseSpot(from.spot) }),
      text: text(from, 'text', 'a note'),
    });
  }
  setApart(board);
  const seen = new Set<string>();
  for (const { id } of [...board.toolbar, ...board.blocks, ...board.notes]) {
    if (!id || seen.has(id)) throw new Error(`the id “${id}” is empty or used twice`);
    seen.add(id);
  }
  return board;
}

export function boardJson(board: Board): string {
  const blocks = board.blocks.map(({ id, title, kind, source }) => ({
    id,
    title,
    kind,
    [SOURCE[kind]]: source,
  }));
  const { version, name, isolation, toolbar, notes } = board;
  const file = { version, name, isolation, toolbar, blocks, notes: notes.length ? notes : undefined };
  return `${JSON.stringify(file, null, 2)}\n`;
}

/** Lower case words with dashes, as ids and appliance names are. */
export function slug(value: string): string {
  return value
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '');
}

/** An id nothing on the board has: `base`, or `base-2` and so on. */
export function freeId(board: Board, base: string): string {
  const taken = new Set([...board.toolbar, ...board.blocks, ...board.notes].map((item) => item.id));
  const wanted = slug(base) || 'item';
  let id = wanted;
  for (let n = 2; taken.has(id); n++) id = `${wanted}-${n}`;
  return id;
}

export function addAction(board: Board, title: string, run: string, confirm = false): string {
  const id = freeId(board, title);
  board.toolbar.push({ id, title, run, ...(confirm ? { confirm } : {}) });
  return id;
}

export function addBlock(board: Board, title: string, kind: BlockKind, source: string): string {
  const id = freeId(board, title);
  board.blocks.push({ id, title, kind, source });
  return id;
}

/** The button or card of this id. */
export const itemOf = (board: Board, id: string): Action | Block | undefined =>
  [...board.toolbar, ...board.blocks].find((item) => item.id === id);
/** Whether it still is as it was `shown`: once one is gone, another may get its id. */
export const isItem = (board: Board, shown: Action | Block): boolean =>
  JSON.stringify(itemOf(board, shown.id)) === JSON.stringify(shown);

/** Returns what puts it back, with its comments, on what the board is by then. That returns whether it did. */
export function removeItem(board: Board, id: string): (later: Board) => boolean {
  const was = structuredClone(board);
  board.toolbar = board.toolbar.filter((item) => item.id !== id);
  board.blocks = board.blocks.filter((item) => item.id !== id);
  board.notes = board.notes.filter((note) => !partsOf(id).includes(note.on) && note.on !== `run.${id}`);
  const gone = notesGone(was, board);
  return (later) => {
    // Its name may be another's by now.
    if (itemOf(later, id)) return false;
    for (const list of ['toolbar', 'blocks'] as const) {
      const at = was[list].findIndex((item) => item.id === id);
      if (at >= 0) later[list].splice(at, 0, was[list][at] as Action & Block);
    }
    keepNotes(later, gone);
    return true;
  };
}

/** The comments of `was` that `is` has not. */
export const notesGone = (was: Board, is: Board): Note[] =>
  was.notes.filter((n) => !is.notes.some((m) => sameNote(m, n)));
/** Add these to what is there. Something else may have got the id of one since. */
export function keepNotes(board: Board, notes: Note[]): void {
  for (const note of notes) {
    if (board.notes.some((n) => sameNote(n, note))) continue;
    const isFree = !itemOf(board, note.id) && !board.notes.some(({ id }) => id === note.id);
    board.notes.push({ ...note, ...(isFree ? {} : { id: freeId(board, 'note') }) });
  }
}

/** What a comment can be on, of the card `id`. */
export const partsOf = (id: string): string[] => [`block.${id}`, `app.${id}`, `page.${id}`];
/** The button or card that a comment is on, if it is on one. */
export const itemOn = (board: Board, on: string): Action | Block | undefined =>
  on.includes('.') ? itemOf(board, on.slice(on.indexOf('.') + 1)) : undefined;
/** Whether it runs or shows the same, whatever it is called. */
export const doesSame = (one: Action | Block | undefined, other: Action | Block): boolean => {
  const what = (item: Action | Block) =>
    ('run' in item ? ['run', item.run] : [item.kind, item.source.trim()]).join(' ');
  return !!one && what(one) === what(other);
};
/** Whether there is what a comment is on. If not, it would be on whatever gets that id next. */
export const hasPart = ({ toolbar, blocks }: Board, on: string): boolean =>
  !on.includes('.') ||
  [...toolbar.map(({ id }) => `run.${id}`), ...blocks.flatMap(({ id }) => partsOf(id))].includes(on);
/** Which card a comment is on, or on the page of. */
export const cardOf = (board: Board, on: string): Block | undefined =>
  board.blocks.find(({ id }) => partsOf(id).includes(on));

/** Who wrote a comment: a person, the page it is on, or nobody can say. */
export const writer = ({ on, spot }: Note): 'person' | 'page' | 'unknown' =>
  on.startsWith('page.') ? 'unknown' : spot && on.startsWith('block.') ? 'page' : 'person';

/** An agent is sent only those whose writer is known. */
export const toSend = (board: Board): Note[] => board.notes.filter((note) => writer(note) !== 'unknown');

/**
 * Comments on an installed app's page were once written in that page. They are kept as ones that nobody can say
 * the writer of, and stay so whatever the card shows later.
 */
export function setApart(board: Board): void {
  for (const note of board.notes) {
    if (writer(note) === 'page' && installedApp(cardOf(board, note.on)?.source.trim() ?? ''))
      note.on = note.on.replace('block', 'page');
  }
}

/** Whether a comment is on this part. Those on the page in a card are on the card too. */
export function isOn(part: string): (note: Note) => boolean {
  const [kind, id] = part.split('.');
  const parts = kind === 'block' ? partsOf(id) : [part];
  return ({ on }) => parts.includes(on);
}

/** Whether they are the same comment: once one is gone, another may get its id. */
export const sameNote = (one: Note, other: Note): boolean =>
  JSON.stringify([one.id, one.on, one.text, one.spot]) === JSON.stringify([other.id, other.on, other.text, other.spot]);

/** A person says that the comment that was `shown` is theirs. What the page said of the place goes. */
export function claimNote(board: Board, shown: Note): void {
  // Another window may have put another one there.
  const note = board.notes.find((n) => sameNote(n, shown));
  if (!note || writer(note) !== 'unknown') return;
  note.on = note.on.replace('page', installedApp(cardOf(board, note.on)?.source.trim() ?? '') ? 'app' : 'block');
  delete note.spot;
}

export function addNote(board: Board, on: string, note: string, spot?: Spot): string {
  const id = freeId(board, 'note');
  board.notes.push({ id, on, ...(spot ? { spot } : {}), text: note });
  return id;
}

/** Move a button or block one place within its own list. */
export function shiftItem(board: Board, id: string, by: 1 | -1): void {
  for (const items of [board.toolbar, board.blocks] as { id: string }[][]) {
    const at = items.findIndex((item) => item.id === id);
    if (at >= 0 && items[at + by]) [items[at], items[at + by]] = [items[at + by], items[at]];
  }
}

export function isWebUrl(value: string): boolean {
  return /^https?:\/\/[^\s/]/i.test(value) && URL.canParse(value);
}

/** The app in `app:journal`, an address for one that is installed on this computer. */
export const installedApp = (address: string) => /^app:([a-z0-9][\w.@/-]*)$/i.exec(address)?.[1] ?? null;

export const isAddress = (value: string) => isWebUrl(value) || installedApp(value) !== null;

/** Whether an address means a server beside it. On a board that is one inside the appliance. */
export function isLocal(address: string): boolean {
  const { hostname } = new URL(address);
  return /^(localhost|.+\.localhost|127(\.\d+){3}|0\.0\.0\.0|\[::1?\])$/.test(hostname);
}

/** A short button title for a command: "npm run build" is "Build". */
export function titleFor(command: string): string {
  // Getting to the folder is not what it is for.
  const [first = words.customize.run, second, third] = command
    .trim()
    .replace(/^(cd\s[^&;|]*(&&|;)\s*)+/, '')
    .split(/\s+/);
  let title = first.split('/').pop() || first;
  if (/^(npm|pnpm|yarn|bun)$/.test(first) && second === 'run' && third) title = third;
  else if (/^(npm|pnpm|yarn|bun|cargo|make|git|docker)$/.test(first) && second) title = second;
  return title.charAt(0).toUpperCase() + title.slice(1);
}
