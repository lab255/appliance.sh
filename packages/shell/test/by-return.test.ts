// What we draw as a button is pressed by Return as well as by Space. A Mac gives
// Return to the default button of the page, wherever the focus is: with a comment
// on a card in focus, that could be the one that installs something. Windows and
// Linux give it to what has the focus, so there each keeps the role it has.

import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { test } from 'node:test';
import { DemoHost } from '../src/demo-host.ts';
import { systemOf } from '../src/tokens.ts';
import { furnish } from './homes.ts';

const MAC = systemOf(navigator.platform) === 'mac';

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- what Aluminium is sent, of which this looks at a part
type Op = Record<string, any>;
let runtime: { loaded(): number; capabilities(json: string): void; start(): void; dispatch(events: object[]): void };
/** What each widget that is there was last told. */
const drawn = new Map<number, Op>();
/** What each is in. What is taken away goes with all that is in it. */
const parents = new Map<number, number>();
/** What the app gave the keyboard to, in order. */
const given: number[] = [];
/** What messages keep above, as last said. */
let above: number | null = null;
const remove = (id: number) => {
  drawn.delete(id);
  parents.delete(id);
  for (const [child, parent] of [...parents]) if (parent === id) remove(child);
};
(globalThis as Record<symbol, unknown>)[Symbol.for('aluminium.host')] = {
  send: (some: string) => {
    for (const op of JSON.parse(some) as Op[]) {
      const put = op.InsertChild ?? op.InsertSlotChild;
      if (put) parents.set(put.child, put.parent);
      if (op.Focus) given.push(op.Focus.id);
      if (op.KeepToastsAbove) above = op.KeepToastsAbove.id;
      if (op.RemoveNode) remove(op.RemoveNode.id);
      if (op.SetProp) drawn.set(op.SetProp.id, { ...drawn.get(op.SetProp.id), ...op.SetProp.prop });
    }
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
const { app } = await import('../src/ui.ts');
const host = new DemoHost();
const desk = app(host, { mac: true });
runtime!.loaded();
runtime!.capabilities('{"announcements":true}');
runtime!.start();
const settle = () => new Promise((done) => setTimeout(done, 50));
const focus = (id: number, focused: boolean) =>
  runtime.dispatch([{ Node: { id, seq: 0, kind: { FocusChanged: focused } } }]);
/** What is drawn as a button, by its test id. */
const buttons = () =>
  [...drawn].flatMap(([id, is]) =>
    is.AccessibilityRole === 'Button' ? [[is.AccessibilityIdentifier, id] as const] : []
  );
const role = (id: number) => drawn.get(id)?.ButtonRole ?? 'Normal';

const called = (name: string) => buttons().find(([its]) => its === name)![1];
const resize = (width: number, height: number) =>
  runtime.dispatch([{ Window: { window: 1, kind: { Resized: { width, height } } } }]);

async function check(...expected: string[]): Promise<void> {
  await settle();
  const all = buttons();
  for (const name of expected)
    assert.ok(
      all.some(([its]) => its === name),
      `no ${name} in ${all.map(([its]) => its)}`
    );
  for (const [name, id] of all) {
    const before = role(id);
    assert.notEqual(before, 'Default', `Return presses ${name} without the focus`);
    focus(id, true);
    assert.equal(role(id), MAC ? 'Default' : before, `with the focus on ${name}`);
    focus(id, false);
    assert.equal(role(id), before, `${name} after the focus`);
  }
}

test('the cards of the Catalogue, and what is installed', async () => {
  for (let n = 0; n < 100 && !desk.loaded.peek(); n++) await settle();
  desk.go('browse');
  await settle();
  await check('home.yours.journal', 'home.ours.notes-suite', 'browse.recipe-box');
  desk.go('installed');
  await settle();
  await check('installed.journal');
});

test('a card keeps the focus and Return while the list is read and the window changes', async () => {
  for (let n = 0; n < 100 && !desk.loaded.peek(); n++) await settle();
  const { shelf } = desk;
  const all = () => buttons().flatMap(([name, id]) => (role(id) === 'Default' ? [name] : []));
  // A Mac gives what we draw Return only as the default button. Elsewhere it goes where the focus is.
  const only = MAC ? ['home.yours.journal'] : [];
  const journal = () => called('home.yours.journal');
  const begin = async () => {
    const undo = furnish(host, 'five installed');
    let answer = (_: boolean) => {};
    const { browse } = host.store;
    host.store.browse = async () => {
      if (await new Promise<boolean>((done) => (answer = done))) return browse();
      throw new Error('it did not answer');
    };
    resize(1120, 760);
    desk.go('installed');
    shelf.showAll();
    shelf.listings.set(null);
    await shelf.list();
    void shelf.browse();
    desk.go('browse');
    await settle();
    focus(journal(), true);
    assert.deepEqual(all(), only);
    return { undo, answer: (yes: boolean) => (answer(yes), settle()) };
  };
  /** The computer gives the keyboard to what the app asks for. */
  const obey = async (before: number) => {
    await settle();
    const [now] = given.slice(-1);
    if (now === before) return;
    focus(before, false);
    focus(now, true);
  };

  let { undo, answer } = await begin();
  let was = journal();
  await answer(true);
  assert.deepEqual([journal(), all()], [was, only], 'the list was read');
  for (const [width, height] of [
    [380, 760],
    [1120, 760],
  ]) {
    was = journal();
    resize(width, height);
    await obey(was);
    assert.equal(given.at(-1), journal(), `the card has the keyboard at ${width}`);
    assert.deepEqual(all(), only, `at ${width}`);
  }
  // Whichever of two cards says it first.
  const other = called('home.yours.openbook');
  focus(other, true);
  focus(journal(), false);
  assert.deepEqual(all(), MAC ? ['home.yours.openbook'] : []);
  focus(journal(), true);
  focus(other, false);
  assert.deepEqual(all(), only);
  // Uninstalled, it is among those to get, and still the same app.
  const [owned, listed] = [shelf.owned.peek()!, shelf.listings.peek()!];
  was = journal();
  shelf.owned.set(owned.filter(({ id }) => id !== 'journal'));
  await settle();
  assert.equal(given.at(-1), called('home.ours.journal'));
  assert.deepEqual(all(), MAC ? ['home.ours.journal'] : []);
  assert.ok(!drawn.has(was), 'what had the focus is no other app’s now');
  // The focus goes with the app, and nothing takes the keyboard when that is back.
  was = called('home.ours.journal');
  shelf.listings.set(listed.filter(({ id }) => id !== 'journal'));
  await settle();
  assert.deepEqual([drawn.has(was), all()], [false, []]);
  const asked = given.length;
  shelf.listings.set(listed);
  shelf.owned.set(owned);
  await settle();
  assert.deepEqual([all(), given.length], [[], asked]);
  undo();

  ({ undo, answer } = await begin());
  was = journal();
  await answer(false);
  assert.ok([...drawn.values()].some((is) => is.AccessibilityIdentifier === 'browse.trouble.again'));
  assert.deepEqual([journal(), all()], [was, only], 'the list could not be read');
  const again = [...drawn].find(([, is]) => is.AccessibilityIdentifier === 'browse.trouble.again')![0];
  assert.equal(role(again), 'Normal', 'Try Again');
  // With no card beside it, it is the one thing to do.
  shelf.owned.set([]);
  await settle();
  const alone = [...drawn].find(([, is]) => is.AccessibilityIdentifier === 'browse.trouble.again')![0];
  assert.equal(role(alone), 'Default');
  undo();
  await shelf.refresh();
});

test('a card keeps the focus where it goes to another part of the page', async () => {
  const { shelf } = desk;
  const undo = furnish(host, 'five of Appliance');
  resize(1120, 760);
  desk.go('browse');
  await shelf.refresh();
  await settle();
  const [notes, book, journal, ...others] = shelf.listings.peek()!;
  // The first two are large.
  const [large, small] = [
    [notes, book, journal, ...others],
    [journal, notes, book, ...others],
  ];
  const at = (suffix: string) => [`home.ours.openbook${suffix}`, `browse.openbook${suffix}`];
  const id = (name: string) => [...drawn].find(([, is]) => is.AccessibilityIdentifier === name)?.[0];
  for (const suffix of ['', '.get']) {
    const [above, below] = at(suffix);
    assert.ok(id(above) && !id(below));
    focus(id(above)!, true);
    for (const [listings, now, before] of [
      [small, below, above],
      [large, above, below],
    ] as const) {
      const was = id(before)!;
      shelf.listings.set(listings);
      await settle();
      assert.ok(!drawn.has(was), `${before} is gone, and is no other app’s`);
      assert.equal(given.at(-1), id(now), `${now} is given the keyboard`);
      focus(id(now)!, true);
      const pressed = buttons().filter(([, each]) => role(each) === 'Default');
      assert.deepEqual(pressed, MAC && !suffix ? [[now, id(now)]] : []);
    }
    focus(id(above)!, false);
  }
  undo();
  await shelf.refresh();
});

async function board() {
  for (let n = 0; n < 100 && !desk.loaded.peek(); n++) await settle();
  desk.go('appliance:corner-shop');
  await settle();
  return desk.current()!;
}

test('the comments on a card, the buttons over the board, and those of the panels', async () => {
  const live = await board();
  live.board.set({ ...live.board.peek(), notes: [{ id: 'n1', on: 'block.tests', text: 'Hello' }] });
  await check('block.tests.pin', 'comments.pick', 'comments.list', 'comments.customize');
  desk.comment(['block.tests']);
  await check('comments.close', 'comments.edit');
  desk.words.set('More');
  await check('comments.add');
  desk.closeComments();
  desk.listing.set(true);
  await check('comments.close', 'comments.resolve.n1', 'comments.agents');
});

test('it stays so when the comments are drawn anew, and goes with what had the focus', async () => {
  const live = await board();
  const note = (id: string) => ({ id, on: 'board', text: id });
  const notes = (...ids: string[]) => live.board.set({ ...live.board.peek(), notes: ids.map(note) });
  const focused = MAC ? 'Default' : 'Normal';
  const resolve = (id: string) => buttons().find(([name]) => name === `comments.resolve.${id}`)![1];
  notes('n1', 'n2');
  desk.closeComments();
  desk.listing.set(true);
  await settle();
  const first = resolve('n1');
  focus(first, true);
  notes('n1', 'n2', 'n3');
  await settle();
  assert.deepEqual([resolve('n1'), role(first)], [first, focused]);
  // Resolved: the next one is in its place, and has the focus.
  notes('n2', 'n3');
  await settle();
  assert.deepEqual([resolve('n2'), role(first), role(resolve('n3'))], [first, focused, 'Normal']);
  focus(first, false);
  // Gone with the focus on it, without a word: what comes in its place does not have it.
  focus(resolve('n3'), true);
  notes('n2');
  await settle();
  notes('n2', 'n4');
  await settle();
  assert.deepEqual([role(resolve('n2')), role(resolve('n4'))], ['Normal', 'Normal']);
});

test('it stays so when the whole panel is drawn anew, and not when it is another', async () => {
  const live = await board();
  const others = (id: number) => buttons().filter(([, its]) => its !== id && role(its) === 'Default');
  live.board.set({ ...live.board.peek(), notes: [{ id: 'n1', on: 'board', text: 'Hello' }] });
  desk.closeComments();
  desk.listing.set(true);
  for (const name of ['comments.close', 'comments.check', 'comments.resolve.n1']) {
    resize(420, 600);
    await settle();
    const id = called(name);
    focus(id, true);
    const has = role(id);
    assert.equal(has, MAC ? 'Default' : name === 'comments.close' ? 'Cancel' : 'Normal');
    resize(430, 610);
    await settle();
    assert.deepEqual([called(name), role(id)], [id, has], `${name} in a window of another size`);
    await desk.findPlugins();
    await settle();
    assert.deepEqual([called(name), role(id)], [id, has], `${name} once the plugins were looked for`);
    focus(id, false);
    assert.deepEqual(others(-1), []);
  }
  // Gone with the focus in it, without a word.
  focus(called('comments.close'), true);
  desk.closeComments();
  await settle();
  desk.listing.set(true);
  await settle();
  assert.equal(role(called('comments.close')), 'Cancel');
  focus(called('comments.close'), true);
  desk.comment(['block.tests']);
  await settle();
  assert.equal(role(called('comments.close')), 'Cancel');
  desk.closeComments();
  resize(1120, 760);
});

test('the last comment takes the focus of its button with it', async () => {
  const live = await board();
  const notes = (...ids: string[]) =>
    live.board.set({ ...live.board.peek(), notes: ids.map((id) => ({ id, on: 'block.tests', text: id })) });
  for (const show of [() => desk.listing.set(true), () => desk.comment(['block.tests'])]) {
    notes('n1');
    desk.closeComments();
    show();
    await settle();
    focus(called('comments.resolve.n1'), true);
    notes();
    await settle();
    // What is drawn anew then has another place to be in, or none.
    await desk.findPlugins();
    resize(1130, 760);
    await settle();
    notes('n2');
    await settle();
    resize(1120, 760);
    await settle();
    assert.equal(role(called('comments.resolve.n2')), 'Normal');
    // The others stay as they are.
    const close = called('comments.close');
    focus(close, true);
    const has = role(close);
    notes();
    await settle();
    resize(1130, 760);
    await settle();
    assert.deepEqual([called('comments.close'), role(close)], [close, has]);
    focus(close, false);
    resize(1120, 760);
  }
  desk.closeComments();
});

test('comments by a pointer are the same ones when they change sides', async () => {
  const live = await board();
  live.board.set({ ...live.board.peek(), notes: [] });
  resize(420, 600);
  desk.closeComments();
  desk.comment(['block.tests'], { x: 150, y: 310 });
  desk.words.set('More');
  await settle();
  for (const name of ['comments.add', 'comments.close']) {
    const id = called(name);
    focus(id, true);
    const has = role(id);
    // Above the pointer, below it, still below it, and above it again.
    for (const height of [600, 680, 700, 600]) {
      resize(420, height);
      await settle();
      assert.deepEqual([called(name), role(id)], [id, has], `${name} in a window ${height} high`);
    }
    focus(id, false);
  }
  desk.words.set('');
  desk.closeComments();
  resize(1120, 760);
});

test('Escape closes the comments, also with the focus on Close', async () => {
  await board();
  desk.closeComments();
  desk.listing.set(true);
  await settle();
  const [, close] = buttons().find(([name]) => name === 'comments.close')!;
  assert.equal(role(close), 'Cancel');
  focus(close, true);
  // It has one role at a time. On a Mac this is what is left for Escape, and GTK would not look at it.
  assert.equal(role(close), MAC ? 'Default' : 'Cancel');
  assert.equal(drawn.get(close)!.KeyEquivalent?.key, MAC ? 'Escape' : undefined);
});

test('what opened the comments has the keyboard again when the person closes them', async () => {
  const live = await board();
  desk.closeComments();
  live.board.set({ ...live.board.peek(), notes: [{ id: 'n1', on: 'block.tests', text: 'Hello' }] });
  await settle();
  const press = (name: string) => runtime.dispatch([{ Node: { id: called(name), seq: 0, kind: 'Clicked' } }]);
  for (const [open, opener] of [
    [() => desk.comment(['block.tests']), 'block.tests.pin'],
    [() => desk.listing.set(true), 'comments.list'],
  ] as const) {
    open();
    await settle();
    given.length = 0;
    press('comments.close');
    await settle();
    assert.deepEqual(given, [called(opener)], opener);
  }
  // Its only comment may be one on the page that the card shows.
  live.board.set({ ...live.board.peek(), notes: [{ id: 'n1', on: 'app.tests', text: 'Hello' }] });
  await settle();
  desk.comment(['block.tests']);
  await settle();
  given.length = 0;
  press('comments.close');
  await settle();
  assert.deepEqual(given, [called('block.tests.pin')]);
  // Where the pointer was, there is nothing that opened them.
  desk.comment(['block.tests'], { x: 150, y: 310 });
  await settle();
  given.length = 0;
  press('comments.close');
  await settle();
  assert.deepEqual(given, []);
  // The person went elsewhere, and the keyboard with them.
  desk.comment(['block.tests']);
  await settle();
  given.length = 0;
  desk.go('installed');
  await settle();
  assert.deepEqual(given, []);
});

test('a comment that takes a while to keep closes only its own panel', async () => {
  const live = await board();
  desk.closeComments();
  await desk.edit((b) => void (b.notes = [{ id: 'n1', on: 'block.tests', text: 'Hello' }]), live);
  const { change } = host;
  let keep = () => {};
  const add = async (text: string) => {
    host.change = async (...its) => {
      await new Promise<void>((done) => (keep = done));
      return change.apply(host, its);
    };
    desk.comment(['block.tests']);
    desk.words.set(text);
    await settle();
    const added = desk.addComment(live, desk.thread.peek()!);
    await settle();
    given.length = 0;
    return added;
  };
  try {
    // Nothing else happened meanwhile.
    const first = add('One');
    await settle();
    await settle();
    keep();
    assert.equal(await first, true);
    await settle();
    assert.deepEqual([desk.thread.peek(), desk.words.peek(), given], [null, '', [called('block.tests.pin')]]);
    // The person opened the list.
    const second = add('Two');
    await settle();
    await settle();
    desk.closeComments();
    desk.listing.set(true);
    await settle();
    keep();
    assert.equal(await second, true);
    await settle();
    assert.deepEqual([desk.listing.peek(), desk.words.peek(), given], [true, '', []]);
    // The box was a page's, and another one was begun before with the same words.
    const asks = { unused: 0, closed: 0 };
    const place = { page: '/', element: 'p', shows: '' };
    const source = live.board.peek().blocks.find((b) => b.id === 'tests')!.source;
    desk.closeComments();
    desk.words.set('Same');
    desk.open({ part: 'app.tests', spot: null, about: 'part', place, source, asks });
    desk.words.set('Same');
    await settle();
    const page = desk.addComment(live, desk.thread.peek()!);
    await settle();
    await settle();
    desk.closeComments();
    keep();
    assert.equal(await page, true);
    assert.equal(desk.words.peek(), 'Same');
    desk.words.set('');
    // The person closed it, and writes the same on another card.
    const again = add('Again');
    await settle();
    await settle();
    desk.closeComments();
    assert.equal(desk.words.peek(), '');
    desk.comment(['block.lint']);
    desk.words.set('Again');
    keep();
    assert.equal(await again, true);
    assert.deepEqual([desk.thread.peek()?.part, desk.words.peek()], ['block.lint', 'Again']);
    desk.words.set('');
    // It could not be kept, and was closed: the page has the words.
    let fail = () => {};
    host.change = () => new Promise((_, no) => (fail = () => no(new Error('no space left'))));
    desk.comment(['block.tests']);
    desk.words.set('Lost');
    const lost = desk.addComment(live, desk.thread.peek()!);
    await settle();
    desk.closeComments();
    fail();
    assert.equal(await lost, false);
    assert.equal(desk.words.peek(), '');
    const [its] = desk.failures.lostAt(desk.place.peek());
    assert.match(its.why, /“Lost”/);
    desk.failures.letGo(desk.place.peek(), its);
    // The person writes another one, on another card.
    const third = add('Three');
    await settle();
    await settle();
    desk.comment(['block.lint']);
    desk.words.set('Four');
    await settle();
    given.length = 0;
    keep();
    assert.equal(await third, true);
    await settle();
    assert.deepEqual([desk.thread.peek()?.part, desk.words.peek(), given], ['block.lint', 'Four', []]);
  } finally {
    host.change = change;
    desk.words.set('');
    desk.closeComments();
  }
  assert.deepEqual(
    live.board.peek().notes.map((note) => note.text),
    ['Hello', 'One', 'Two', 'Same', 'Again', 'Three']
  );
});

test('what was written while a comment was kept can be added too', async () => {
  const live = await board();
  desk.closeComments();
  await desk.edit((b) => void (b.notes = []), live);
  const { change } = host;
  let keep = () => {};
  host.change = async (...its) => {
    await new Promise<void>((done) => (keep = done));
    return change.apply(host, its);
  };
  const add = () => runtime.dispatch([{ Node: { id: called('comments.add'), seq: 0, kind: 'Clicked' } }]);
  try {
    desk.comment(['block.tests']);
    desk.words.set('First');
    await settle();
    add();
    await settle();
    desk.words.set('Second');
    await settle();
    // Not before the first one is there.
    const off = () => drawn.get(called('comments.add'))!.Enabled === false;
    assert.ok(off());
    add();
    keep();
    await settle();
    assert.ok(!off());
    assert.equal(desk.words.peek(), 'Second');
    add();
    await settle();
    keep();
    await settle();
    assert.equal(desk.thread.peek(), null);
  } finally {
    host.change = change;
    keep();
    desk.closeComments();
  }
  assert.deepEqual(
    live.board.peek().notes.map((note) => note.text),
    ['First', 'Second']
  );
});

test('Return that is still held from the first Send does not answer the second', async () => {
  await board();
  desk.open({ part: null, spot: { page: 'board', element: 'shell', shows: '' }, about: 'spot' });
  desk.words.set('Larger');
  assert.equal(await desk.addComment(null, desk.thread.peek()!), true);
  desk.go('appliance:appliance-desktop');
  desk.listing.set(true);
  await settle();
  const pressed = () =>
    [...drawn.values()].filter((is) => is.ButtonRole === 'Default').map((is) => is.AccessibilityIdentifier);
  assert.deepEqual(pressed(), ['comments.send']);
  await desk.send(desk.current()!);
  await settle();
  assert.ok([...drawn.values()].some((is) => is.AccessibilityIdentifier === 'review.send'));
  assert.deepEqual(pressed(), []);
  desk.current()!.sending.set(null);
});

test('messages keep above the switch at the end of a narrow window', async () => {
  await board();
  resize(1120, 760);
  await settle();
  above = null;
  resize(380, 700);
  await settle();
  const inside = [...parents].filter(([, parent]) => parent === above).map(([child]) => child);
  assert.deepEqual(
    inside.map((id) => drawn.get(id)?.AccessibilityIdentifier),
    ['switch']
  );
  const its = above;
  // It is not there any more, so neither is what they keep above.
  resize(1120, 760);
  await settle();
  assert.deepEqual([above, parents.has(its!)], [its, false]);
});
