// What one window does to a board, while the picture it shows is older than what
// another window did. Over real files, as each window has them. The rule is at
// `Desk.edit`: a change goes on what is kept, and what is shown is never saved.

import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { registerHooks } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { SELF } from '../src/applets.ts';
import { DemoHost } from '../src/demo-host.ts';
import { DesktopHost } from '../src/desktop-host.ts';
import { addAction, addBlock, boardJson, newBoard, parseBoard, type Board } from '../src/model.ts';

/** What Undo does, of the last message that has it. */
let undo = -1;
let runtime: { loaded(): number; start(): void; dispatch(events: object[]): void };
// Without a window: nothing here is drawn.
(globalThis as Record<symbol, unknown>)[Symbol.for('aluminium.host')] = {
  send(some: string) {
    for (const op of JSON.parse(some) as { ShowToast?: { toast: { action: { callback: number } | null } } }[])
      undo = op.ShowToast?.toast.action?.callback ?? undo;
  },
  report: (what: string, error: unknown) => assert.fail(`${what}: ${error}`),
  attach: (its: typeof runtime) => (runtime = its),
  teardown() {},
};
const aluminium = new URL('../.aluminium/packages/aluminium-ts/index.js', import.meta.url).href;
registerHooks({
  resolve: (name, context, next) =>
    name === 'aluminium' ? { url: aluminium, shortCircuit: true } : next(name, context),
});
const { Desk } = await import('../src/desk.ts');
type Desk = InstanceType<typeof Desk>;
const { hearShellEvents } = await import('../src/parts.ts');
const { words } = await import('../src/words.ts');
after(hearShellEvents());

const APPLIANCE = { page: 'browse', element: 'sidebar', shows: '' };

/** A project with a card, and two comments: A on its board and B on its card. */
function first(name: string): Board {
  const board = newBoard('Tide');
  addAction(board, 'Dev', 'npm run dev');
  addBlock(board, 'Shop', 'command', 'npm test');
  addBlock(board, 'Notes', 'note', 'Low water');
  const spot = name === SELF ? { spot: APPLIANCE } : {};
  board.notes.push({ id: 'a', on: name === SELF ? 'desktop' : 'board', text: 'A', ...spot });
  board.notes.push({ id: 'b', on: 'block.shop', text: 'B' });
  return board;
}

/** Two windows that show the same, and what is kept. */
async function windows(name: string) {
  const home = await mkdtemp(join(tmpdir(), 'appliance-two-'));
  after(() => rm(home, { recursive: true, force: true }));
  const path = join(home, '.appliance/shell', `${name}.json`);
  await mkdir(join(path, '..'), { recursive: true });
  await writeFile(path, boardJson(first(name)));
  const window = async () => {
    const [host, files] = [new DemoHost(), new DesktopHost({ home })];
    // No machine is set up, which `appliance` would say.
    host.list = async () => [{ name, power: 'missing' as const, board: (await files.board(name))! }];
    host.board = files.board.bind(files);
    host.change = files.change.bind(files);
    host.forget = files.forget.bind(files);
    const desk = new Desk(host);
    await desk.begin();
    after(() => desk.close());
    assert.equal(desk.place.peek(), `appliance:${name}`);
    return desk;
  };
  const kept = async () => {
    const text = await readFile(path, 'utf8').catch(() => null);
    return text === null ? null : parseBoard(text);
  };
  return { one: await window(), two: await window(), kept, path };
}
const shown = (desk: Desk) => desk.all.peek()[0]?.board.peek() ?? null;
const live = (desk: Desk) => desk.all.peek()[0]!;
const texts = (board: Board | null) => board && board.notes.map(({ text }) => text).sort();
/** What the page says did not work, and the words that it has for the person. */
const told = (desk: Desk) =>
  [...new Set(['settings', desk.place.peek(), `appliance:tide`, `appliance:${SELF}`])].flatMap((place) => [
    ...[desk.failures.at(place)].flatMap((each) => (each ? [each.why] : [])),
    ...desk.failures.lostAt(place).map(({ why }) => why),
  ]);
const comment = (desk: Desk, text: string, on: 'part' | 'spot') => {
  desk.open(on === 'part' ? { part: 'block.shop', spot: null, about: on } : { part: null, spot: APPLIANCE, about: on });
  const thread = desk.thread.peek()!;
  thread.box.draft.set(text);
  return desk.addComment(live(desk) ?? null, thread);
};
const B = first('tide').notes[1]!;

const { removed, changed } = words.window;
/** What the other window did, and what is kept then: the comments, or null if the board is gone. */
const THERE = {
  'added a comment': (desk: Desk) => comment(desk, 'New', 'part'),
  'resolved a comment': (desk: Desk) => desk.resolve(live(desk), B),
  'removed the board': (desk: Desk) => desk.forget(live(desk)),
};
type There = keyof typeof THERE;
interface Pair {
  comments: string[] | null;
  says?: string[];
  writes?: string;
}
const HERE: Record<string, { act: (desk: Desk) => Promise<unknown>; then: Record<There, Pair>; name?: string }> = {
  'adds a comment': {
    act: (desk) => comment(desk, 'Mine', 'part'),
    then: {
      'added a comment': { comments: ['A', 'B', 'Mine', 'New'] },
      'resolved a comment': { comments: ['A', 'Mine'] },
      // The box stays, with what was written.
      'removed the board': { comments: null, says: [removed], writes: 'Mine' },
    },
  },
  'comments on Appliance': {
    name: SELF,
    act: (desk) => comment(desk, 'Mine', 'spot'),
    then: {
      'added a comment': { comments: ['A', 'B', 'Mine', 'New'] },
      'resolved a comment': { comments: ['A', 'Mine'] },
      // A new one, with nothing from before.
      'removed the board': { comments: ['Mine'] },
    },
  },
  'resolves a comment': {
    act: (desk) => desk.resolve(live(desk), B),
    then: {
      'added a comment': { comments: ['A', 'New'] },
      'resolved a comment': { comments: ['A'] },
      'removed the board': { comments: null },
    },
  },
  'says that a comment is theirs': {
    act: (desk) => desk.claim(live(desk), B),
    then: {
      'added a comment': { comments: ['A', 'B', 'New'] },
      'resolved a comment': { comments: ['A'] },
      'removed the board': { comments: null },
    },
  },
  'deletes a card': {
    act: (desk) => desk.remove('shop', 'Shop'),
    then: {
      'added a comment': { comments: ['A'] },
      'resolved a comment': { comments: ['A'] },
      'removed the board': { comments: null, says: [removed] },
    },
  },
  'uses the board of an agent': {
    act: (desk) => {
      live(desk).proposal.set({ ...first('tide'), name: 'High Tide' });
      return desk.useProposal(live(desk));
    },
    then: {
      'added a comment': { comments: ['A', 'B', 'New'] },
      'resolved a comment': { comments: ['A'] },
      'removed the board': { comments: null, says: [removed] },
    },
  },
  'removes the board': {
    act: (desk) => desk.forget(live(desk)),
    then: {
      'added a comment': { comments: ['A', 'B', 'New'], says: [changed] },
      'resolved a comment': { comments: ['A'], says: [changed] },
      'removed the board': { comments: null },
    },
  },
};

for (const [here, { act, then, name = 'tide' }] of Object.entries(HERE))
  for (const [there, { comments, says = [], writes }] of Object.entries(then) as [There, Pair][])
    test(`one window ${here}, and another ${there} before`, async () => {
      const { one, two, kept } = await windows(name);
      await THERE[there](two);
      assert.deepEqual(texts(shown(one)), ['A', 'B'], 'it does not know yet');
      await act(one);
      const now = await kept();
      assert.deepEqual(texts(now), comments);
      assert.deepEqual(told(one).sort(), [...says].sort());
      assert.equal(one.thread.peek()?.box.draft.peek(), writes);
      if (writes) {
        one.closeComments();
        await one.look();
      }
      assert.deepEqual(shown(one), now, 'what is shown is what is kept');
      assert.deepEqual(told(two), []);
      // The other one catches up, and has the same.
      await two.look();
      assert.deepEqual(shown(two), now);
    });

const pressUndo = async (desk: Desk) => {
  runtime.dispatch([{ ToastAction: { callback: undo } }]);
  // After it, as each takes its turn.
  await desk.edit(() => false);
};

test('undo puts back the card and its comments, and nothing else from before', async () => {
  const { one, two, kept } = await windows('tide');
  await comment(two, 'New', 'part');
  await one.remove('shop', 'Shop');
  assert.deepEqual(texts(await kept()), ['A']);
  // Under the name that the comment had.
  await two.look();
  await two.edit((b) => {
    b.notes = [{ id: 'b', on: 'board', text: 'Later' }];
    addBlock(b, 'Third', 'note', '');
  }, live(two));
  await pressUndo(one);
  const now = (await kept())!;
  assert.deepEqual(texts(now), ['B', 'Later', 'New'], 'also the comment that this window never saw');
  assert.equal(new Set(now.notes.map(({ id }) => id)).size, 3);
  assert.deepEqual(
    now.blocks.map(({ id }) => id),
    ['shop', 'notes', 'third']
  );
  assert.deepEqual(shown(one), now);
  // Another card has its name by then.
  await one.remove('shop', 'Shop');
  await two.look();
  await two.edit((b) => void addBlock(b, 'Shop', 'note', 'Theirs'), live(two));
  await pressUndo(one);
  assert.deepEqual(
    (await kept())!.blocks.map(({ source }) => source),
    ['Low water', '', 'Theirs']
  );
  assert.deepEqual(told(one), []);
  await one.remove('shop', 'Shop');
  await two.look();
  await two.forget(live(two));
  await pressUndo(one);
  assert.equal(await kept(), null, 'it does not make the project again');
});

test('undo of the board of an agent keeps the comments since, and leaves a board that is another by then', async () => {
  const { one, two, kept } = await windows('tide');
  live(one).proposal.set({ ...first('tide'), blocks: [] });
  await one.useProposal(live(one));
  assert.deepEqual(texts(await kept()), ['A']);
  const mine = undo;
  await two.look();
  await two.edit((b) => void b.notes.push({ id: 'c', on: 'board', text: 'Later' }), live(two));
  await pressUndo(one);
  assert.deepEqual([texts(await kept()), (await kept())!.blocks.length], [['A', 'B', 'Later'], 2]);
  live(one).proposal.set({ ...first('tide'), blocks: [] });
  await one.useProposal(live(one));
  assert.notEqual(undo, mine);
  await two.look();
  await two.edit((b) => void addBlock(b, 'Third', 'note', ''), live(two));
  await pressUndo(one);
  assert.deepEqual([(await kept())!.blocks.map(({ id }) => id), told(one)], [['third'], [changed]]);
});

test('a board of an agent that was read over another one is read again first', async () => {
  const { one, two, kept } = await windows('tide');
  live(one).proposal.set({ ...first('tide'), blocks: [] });
  await two.edit((b) => void addBlock(b, 'Third', 'note', ''), live(two));
  await one.useProposal(live(one));
  assert.equal((await kept())!.blocks.length, 3);
  assert.deepEqual([told(one), shown(one)], [[changed], await kept()]);
  assert.ok(live(one).proposal.peek(), 'it is still there');
  await one.useProposal(live(one));
  assert.equal((await kept())!.blocks.length, 0);
});

test('a project under a name that another window took meanwhile is not made', async () => {
  const { one, path } = await windows('tide');
  const other = join(path, '../other.json');
  await writeFile(other, boardJson(first('tide')));
  assert.equal(await one.create('Other', false), words.project.taken('other'));
  assert.deepEqual(parseBoard(await readFile(other, 'utf8')), first('tide'));
});

/** Have the next `what` of this window wait where it has its answer. Returns when that is, and what lets it go on. */
function hold(desk: Desk, what: 'board' | 'list' | 'change') {
  const { host } = desk as unknown as { host: Record<string, (...all: unknown[]) => Promise<unknown>> };
  const its = host[what];
  let [reached, go] = [() => {}, () => {}];
  const there = new Promise<void>((resolve) => (reached = resolve));
  const freed = new Promise<void>((resolve) => (go = resolve));
  host[what] = async (...all) => {
    host[what] = its;
    const answer = await its(...all);
    reached();
    await freed;
    return answer;
  };
  return { there, go };
}

test('what is removed is what was shown at the press, not what came on screen since', async () => {
  const { one, two, kept } = await windows(SELF);
  await comment(two, 'New', 'spot');
  const read = hold(one, 'board');
  const looks = one.look();
  await read.there;
  assert.deepEqual(texts(shown(one)), ['A', 'B']);
  const removes = one.forget(live(one));
  read.go();
  await Promise.all([looks, removes]);
  assert.deepEqual(texts(await kept()), ['A', 'B', 'New']);
  assert.deepEqual([told(one), texts(shown(one))], [[changed], ['A', 'B', 'New']]);
  await one.forget(live(one));
  assert.equal(await kept(), null);
});

test('what is being written about a project stays while another window removes it', async () => {
  const { one, two } = await windows('tide');
  one.open({ part: 'board', spot: null, about: 'part' });
  one.words.set('Half a');
  await two.forget(live(two));
  await one.look();
  assert.equal(one.words.peek(), 'Half a');
  assert.ok(one.current());
  one.closeComments();
  await one.look();
  assert.equal(one.current(), null);
});

test('who removes a project is done with what they were writing about it', async () => {
  const { one, kept } = await windows('tide');
  one.open({ part: 'board', spot: null, about: 'part' });
  one.words.set('Half a');
  await one.forget(live(one));
  assert.deepEqual([await kept(), one.current(), one.thread.peek()], [null, null, null]);
  assert.deepEqual(one.failures.lostAt(one.place.peek()), []);
});

test('changes to Appliance that are used take away the comments that they answer, and no others', async () => {
  const { one, kept } = await windows(SELF);
  const [a, b] = shown(one)!.notes;
  const { host } = one as unknown as { host: DemoHost };
  Object.assign(host.self!, { use: async () => void (live(one).sent = [b!]) });
  live(one).edits.set([]);
  live(one).sent = [a!];
  await one.useEdits(live(one));
  assert.deepEqual(texts(await kept()), ['B']);
});

test('so it does if it was begun while the file was read, or while an earlier one was saved', async () => {
  const { one, two } = await windows('tide');
  await two.forget(live(two));
  const read = hold(one, 'board');
  const looks = one.look();
  await read.there;
  one.open({ part: 'board', spot: null, about: 'part' });
  one.words.set('First');
  read.go();
  await looks;
  assert.equal(one.words.peek(), 'First');
  const saved = hold(one, 'change');
  const adds = one.addComment(live(one), one.thread.peek()!);
  await saved.there;
  one.words.set('Second');
  saved.go();
  assert.equal(await adds, false);
  assert.equal(one.words.peek(), 'Second');
  assert.ok(one.thread.peek() && one.current());
  assert.deepEqual(told(one), [removed, words.comments.wrote('First')]);
  // Once it is closed the project goes, and what was written is where the person is then.
  one.closeComments();
  await one.look();
  assert.equal(one.current(), null);
  assert.deepEqual(
    one.failures.lostAt(one.place.peek()).map(({ why }) => why),
    [words.comments.wrote('First'), words.comments.wrote('Second')]
  );
});

test('what was written in a box that is closed goes along when the project goes', async () => {
  const { one, two } = await windows('tide');
  await two.forget(live(two));
  assert.equal(await comment(one, 'Mine', 'part'), false);
  assert.deepEqual([one.words.peek(), told(one)], ['Mine', [removed]]);
  one.closeComments();
  await one.look();
  assert.equal(one.current(), null);
  assert.deepEqual(
    one.failures.lostAt(one.place.peek()).map(({ why }) => why),
    [words.comments.wrote('Mine')]
  );
});

test('a project that is made late takes nobody away from another page, nor from what they write', async () => {
  const { one, kept } = await windows('tide');
  const later = async (title: string, meanwhile: () => void) => {
    const saved = hold(one, 'change');
    const makes = one.create(title, false);
    await saved.there;
    meanwhile();
    saved.go();
    assert.equal(await makes, null);
  };
  one.go('new');
  await later('Second', () => {
    one.go('appliance:tide');
    one.open({ part: 'board', spot: null, about: 'part' });
    one.words.set('Half a');
  });
  assert.deepEqual([one.place.peek(), one.words.peek()], ['appliance:tide', 'Half a']);
  one.go('new');
  await later('Third', () => {
    one.open({ part: null, spot: APPLIANCE, about: 'spot' });
    one.words.set('Half a');
  });
  assert.deepEqual([one.place.peek(), one.words.peek()], ['new', 'Half a']);
  one.closeComments();
  await later('Fourth', () => one.go('agents'));
  assert.equal(one.place.peek(), 'agents');
  await later('Fifth', () => {});
  assert.equal(one.place.peek(), 'appliance:fifth');
  assert.equal(one.all.peek().length, 5);
  assert.ok(await kept());
});

test('a comment is only for the card that its box was opened on', async () => {
  const { one, two, kept } = await windows('tide');
  one.open({ part: 'block.shop', spot: null, about: 'part' });
  one.words.set('Mine');
  // Another name is no other card.
  await two.edit((b) => void (b.blocks[0]!.title = 'Store'), live(two));
  assert.equal(await one.addComment(live(one), one.thread.peek()!), true);
  await two.look();
  one.open({ part: 'block.shop', spot: null, about: 'part' });
  one.words.set('And this');
  await two.remove('shop', 'Store');
  await two.edit((b) => void addBlock(b, 'Shop', 'note', 'Theirs'), live(two));
  await one.look();
  assert.equal(await one.addComment(live(one), one.thread.peek()!), false);
  assert.deepEqual([texts(await kept()), told(one)], [['A'], [words.comments.cardChanged]]);
  assert.equal(one.words.peek(), 'And this');
});

test('a comment that could not be kept is said where the person is, not on a page that is gone', async () => {
  const { one, two } = await windows('tide');
  await two.forget(live(two));
  const saved = hold(one, 'change');
  const adds = comment(one, 'Mine', 'part');
  await saved.there;
  one.closeComments();
  saved.go();
  assert.equal(await adds, false);
  assert.equal(one.current(), null);
  const here = one.place.peek();
  assert.deepEqual(
    [one.failures.at(here)?.why, one.failures.lostAt(here).map(({ why }) => why)],
    [removed, [words.comments.wrote('Mine')]]
  );
  // Another project of that name has its own page again.
  assert.equal(await one.create('Tide', false), null);
  one.failures.attempt()('Not done', 'it broke');
  assert.equal(one.failures.at('appliance:tide')?.title, 'Not done');
});

test('the details of a card stay while they are being changed, whatever another window does', async () => {
  const { one, two, kept } = await windows('tide');
  one.customize('shop');
  await two.edit((b) => void (b.blocks[0]!.source = 'npm run theirs'), live(two));
  const read = hold(one, 'board');
  one.toggleCustomize();
  const looks = one.look();
  await read.there;
  one.customize('shop');
  read.go();
  await looks;
  assert.equal(shown(one)!.blocks[0]!.source, 'npm test', 'nothing changes around it');
  await two.forget(live(two));
  await one.look();
  assert.ok(one.current());
  one.toggleCustomize();
  await one.look();
  assert.deepEqual([one.current(), await kept()], [null, null]);
});

test('a project that was removed while the list was read is not shown again', async () => {
  const { one, two, kept } = await windows(SELF);
  const listed = hold(one, 'list');
  const loads = one.load();
  await listed.there;
  await two.forget(live(two));
  listed.go();
  await loads;
  assert.deepEqual([await kept(), one.all.peek().length], [null, 0]);
});

test('another card that got the name of one that was removed is another card', async () => {
  const { one, two, kept } = await windows('tide');
  await two.remove('shop', 'Shop');
  await two.edit((b) => void addBlock(b, 'Shop', 'note', 'Theirs'), live(two));
  await comment(two, 'New', 'part');
  await one.remove('shop', 'Shop');
  assert.deepEqual([texts(await kept()), told(one)], [['A', 'New'], [changed]]);
  // And now it is the one that is shown.
  await one.remove('shop', 'Shop');
  assert.deepEqual(texts(await kept()), ['A']);
  assert.deepEqual(told(one), []);
  // Two that remove the same one agree.
  await two.look();
  await two.remove('notes', 'Notes');
  await one.remove('notes', 'Notes');
  assert.deepEqual([(await kept())!.blocks.length, told(one)], [0, []]);
  // One that is gone has no comments: they would be on whatever gets its name next.
  assert.equal(await comment(one, 'Mine', 'part'), false);
  assert.deepEqual([texts(await kept()), told(one)], [['A'], [words.comments.cardChanged]]);
});

test('undo finds another id for a comment if a card has it by then', async () => {
  const { one, two, kept } = await windows('tide');
  await one.remove('shop', 'Shop');
  await two.look();
  await two.edit((b) => void addBlock(b, 'B', 'note', ''), live(two));
  await pressUndo(one);
  assert.deepEqual([texts(await kept()), told(one)], [['A', 'B'], []]);
});

test('undo of the board of an agent is only for that board, also if it is as it was before', async () => {
  const { one, two, kept } = await windows('tide');
  live(one).proposal.set({ ...first('tide'), name: 'High Tide' });
  live(one).sent = [B];
  await one.useProposal(live(one));
  await two.look();
  await two.edit((b) => void (b.name = 'Tide'), live(two));
  await pressUndo(one);
  assert.deepEqual([texts(await kept()), told(one)], [['A'], [changed]]);
});

test('undo of the board of an agent leaves a card that has a comment since', async () => {
  const { one, two, kept } = await windows('tide');
  const next = first('tide');
  addBlock(next, 'New', 'note', '');
  live(one).proposal.set(next);
  await one.useProposal(live(one));
  await two.look();
  await two.edit((b) => void b.notes.push({ id: 'c', on: 'block.new', text: 'Later' }), live(two));
  await pressUndo(one);
  assert.deepEqual(
    [(await kept())!.blocks.length, texts(await kept()), told(one)],
    [3, ['A', 'B', 'Later'], [changed]]
  );
});
