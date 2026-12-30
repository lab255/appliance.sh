// What a person writes in a comment box, from the first letter until it is kept:
// the rules at `Box` in desk.ts, one by one, and then in any order.

import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { after, test } from 'node:test';
import { DemoHost } from '../src/demo-host.ts';
import type { Board } from '../src/model.ts';

// Without a window: nothing here is drawn.
(globalThis as Record<symbol, unknown>)[Symbol.for('aluminium.host')] = {
  send() {},
  report: (what: string, error: unknown) => assert.fail(`${what}: ${error}`),
  attach() {},
  teardown() {},
};
const aluminium = new URL('../.aluminium/packages/aluminium-ts/index.js', import.meta.url).href;
registerHooks({
  resolve: (name, context, next) =>
    name === 'aluminium' ? { url: aluminium, shortCircuit: true } : next(name, context),
});
const { Desk } = await import('../src/desk.ts');

/** Long enough for all that waits for nothing but its turn. */
const settle = () => new Promise((done) => setImmediate(done));

const desks: { close(): void }[] = [];
after(() => desks.forEach((desk) => desk.close()));

/** A window with a project, where keeping something takes until it is told how that ends. */
async function window() {
  const host = new DemoHost();
  const save = host.save.bind(host);
  const waiting: ((works: boolean) => Promise<void>)[] = [];
  host.save = (...its: [string, Board]) =>
    new Promise((done, fail) =>
      waiting.push(async (works) => (works ? done(await save(...its)) : fail(new Error('no space left'))))
    );
  const desk = new Desk(host);
  desks.push(desk);
  await desk.begin();
  const home = 'appliance:corner-shop';
  desk.go(home);
  const live = desk.current()!;
  live.board.set({ ...live.board.peek(), notes: [] });
  await save('corner-shop', live.board.peek());
  const asks = { unused: 0, closed: -Infinity };
  const source = live.board
    .peek()
    .blocks.find(({ id }) => id === 'tests')!
    .source.trim();
  return {
    desk,
    live,
    own: (card = 'tests') => desk.comment([`block.${card}`]),
    page: () => {
      const place = { page: '/', element: 'p', shows: '' };
      desk.open({ part: 'app.tests', spot: null, about: 'part', place, source, asks });
    },
    type: (text: string) => desk.words.set(text),
    add: async () => {
      const box = desk.thread.peek();
      const added = box ? desk.addComment(live, box) : undefined;
      await settle();
      return added;
    },
    waits: () => waiting.length > 0,
    /** The oldest that is being kept is, or is not. */
    end: async (works: boolean) => {
      await waiting.shift()?.(works);
      await settle();
      await settle();
    },
    leave: () => (desk.go('agents'), desk.go(home)),
    kept: () => desk.all.peek().flatMap(({ board }) => board.peek().notes.map(({ text }) => text)),
    /** What the box that the person opens next begins with, or the one that is open has. */
    draft: () => desk.words.peek(),
    message: () => {
      const now = desk.failures.at(home);
      return now && [now.title, now.why, now.said].join(' ');
    },
  };
}

test('one draft for the boxes that a person opens, and one for each that a page opens', async () => {
  const { own, page, type, draft, desk } = await window();
  own();
  type('Mine');
  desk.closeComments();
  own('lint');
  assert.equal(draft(), 'Mine');
  page();
  assert.equal(draft(), '');
  type('On the page');
  desk.closeComments();
  assert.equal(draft(), 'Mine');
  page();
  assert.equal(draft(), '', 'it ended with its box');
});

test('one at a time is kept from a box, also when it is for something else by then', async () => {
  const { type, add, end, desk, kept, draft, waits } = await window();
  desk.comment(['shell.stop', 'shell']);
  type('One');
  void add();
  await settle();
  desk.thread.set({ ...desk.thread.peek()!, about: 'part' });
  assert.equal(await add(), false);
  while (waits()) await end(true);
  assert.deepEqual([kept(), draft(), desk.thread.peek()], [['One'], '', null]);
});

test('what is written while it is kept stays, and the box with it', async () => {
  const { own, page, type, add, end, desk, kept, draft } = await window();
  own();
  type('First');
  void add();
  await settle();
  type('Second');
  await end(true);
  assert.deepEqual([kept(), draft(), desk.thread.peek() !== null], [['First'], 'Second', true]);
  void add();
  await settle();
  await end(true);
  assert.deepEqual([kept(), draft(), desk.thread.peek()], [['First', 'Second'], '', null]);
  page();
  type('Third');
  void add();
  await settle();
  type('Fourth');
  await end(true);
  assert.deepEqual([kept().at(-1), draft(), desk.thread.peek() !== null], ['Third', 'Fourth', true]);
  // Emptied meanwhile, there is nothing to stay for.
  void add();
  await settle();
  type('');
  await end(true);
  assert.deepEqual([kept().at(-1), desk.thread.peek()], ['Fourth', null]);
});

test('another box is not touched, also with the same words in it', async () => {
  for (const second of ['own', 'page'] as const) {
    const its = await window();
    its.own();
    its.type('Same');
    void its.add();
    await settle();
    its.desk.closeComments();
    assert.equal(its.draft(), '');
    if (second === 'own') its.own('lint');
    else its.page();
    its.type('Same');
    const open = its.desk.thread.peek();
    await its.end(true);
    assert.deepEqual([its.kept(), its.draft(), its.desk.thread.peek()], [['Same'], 'Same', open], second);
  }
});

test('words that could not be kept are where they came from', async () => {
  const { own, page, type, add, end, desk, draft, message } = await window();
  own();
  type('Lost');
  void add();
  await settle();
  await end(false);
  assert.ok(desk.thread.peek(), 'the box is still open');
  assert.equal(draft(), 'Lost');
  void add();
  await settle();
  desk.closeComments();
  page();
  await end(false);
  assert.equal(draft(), '', 'not in the box of a page');
  desk.closeComments();
  assert.equal(draft(), 'Lost');
  assert.doesNotMatch(message()!, /You wrote/);
});

test('the message has them where there is no place for them', async () => {
  // Something else is written there by then, in the same box or in the next.
  for (const again of [false, true]) {
    const { own, type, add, end, desk, draft, message } = await window();
    own();
    type('Lost\nwith a second line');
    void add();
    await settle();
    if (again) {
      desk.closeComments();
      own('lint');
    }
    type('Another');
    await end(false);
    assert.equal(draft(), 'Another');
    assert.match(message()!, /^Your comment wasn’t kept You wrote: “Lost.*with a second line”/s);
  }
  // The box of the page is gone.
  const { page, type, add, end, desk, draft, message } = await window();
  page();
  type('On the page');
  void add();
  await settle();
  desk.closeComments();
  await end(false);
  assert.equal(draft(), '');
  assert.match(message()!, /You wrote: “On the page”/);
});

test('another page ends the draft, and not what is being kept', async () => {
  const { own, type, add, end, leave, draft, kept } = await window();
  own();
  type('Begun');
  leave();
  assert.equal(draft(), '');
  for (const works of [true, false]) {
    own();
    type(`It works: ${works}`);
    void add();
    await settle();
    leave();
    assert.equal(draft(), '');
    await end(works);
  }
  assert.deepEqual([kept(), draft()], [['It works: true'], 'It works: false']);
});

test('two windows: what one adds stays, and words for a card that is gone come back', async () => {
  const { own, page, type, add, end, desk, live, kept, draft, message } = await window();
  const { host } = desk;
  const other = structuredClone(live.board.peek());
  other.notes = [{ id: 'note', on: 'board', text: 'From the other' }];
  let theirs: Board | null = other;
  host.changed = async () => {
    const now = theirs;
    theirs = null;
    return now;
  };
  own();
  type('From this one');
  void add();
  await settle();
  await end(true);
  assert.deepEqual([kept(), draft()], [['From the other', 'From this one'], '']);
  page();
  type('On its page');
  theirs = { ...structuredClone(live.board.peek()), blocks: [] };
  assert.equal(await add(), false);
  assert.equal(draft(), 'On its page', 'its box is still open');
  assert.match(message()!, /The card shows something else now/);
});

test('in any order nothing is lost, doubled or in the wrong box', { timeout: 60_000 }, async () => {
  let seed = 1;
  const roll = (below: number) => (seed = (seed * 48271) % 2147483647) % below;
  for (let round = 0; round < 400; round++) {
    const its = await window();
    const { desk } = its;
    const done: string[] = [];
    /** Each is written once. Those that the person ended are not looked for. */
    const written = new Map<string, 'own' | 'page'>();
    const ended = new Set<string>();
    const told = new Set<string>();
    let own = '';
    const box = () => desk.thread.peek();
    const kind = () => (box()?.asks ? 'page' : 'own');
    /** What is in the field ends, unless it is being kept. */
    const ends = () => {
      const now = its.draft();
      if (now && box()?.box.keeps.peek() !== now) ended.add(now);
    };
    const steps: Record<string, () => unknown> = {
      own: () => (kind() === 'page' && ends(), its.own(roll(2) ? 'tests' : 'lint')),
      page: () => (kind() === 'page' && ends(), its.page()),
      type: () => {
        if (!box()) return;
        ends();
        const text = `${kind()} ${written.size}`;
        written.set(text, kind());
        its.type(text);
      },
      add: () => void its.add(),
      close: () => (kind() === 'page' && ends(), desk.closeComments()),
      other: () => box() && desk.thread.set({ ...box()! }),
      leave: () => {
        ends();
        desk.closeComments();
        ends();
        its.leave();
      },
      works: () => its.end(true),
      fails: () => its.end(false),
    };
    const names = Object.keys(steps);
    const check = (last = false) => {
      const why = `round ${round}: ${done.join(', ')}`;
      for (const [text] of written) if (its.message()?.includes(`“${text}”`)) told.add(text);
      const kept = its.kept();
      assert.equal(new Set(kept).size, kept.length, `twice, ${why}`);
      const field = its.draft();
      if (field) assert.equal(written.get(field), kind(), `in the wrong box, ${why}`);
      if (kind() === 'own') own = field;
      for (const [text] of written) {
        const there = [kept.includes(text), field === text || own === text, told.has(text)].filter(Boolean).length;
        assert.ok(there <= 1 || !last, `“${text}” in two places, ${why}`);
        if (last) assert.ok(there === 1 || ended.has(text), `“${text}” is lost, ${why}`);
      }
    };
    for (let n = 0; n < 16; n++) {
      const name = names[roll(names.length)];
      done.push(name);
      await steps[name]();
      await settle();
      check();
    }
    // All that is still being kept ends, too.
    while (its.waits()) {
      done.push('works');
      await its.end(true);
      check();
    }
    if (kind() === 'page') ends();
    desk.closeComments();
    own = its.draft();
    check(true);
  }
});
