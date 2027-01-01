// Comment, on and off: one state for the toolbar, the menu and the board, what
// is marked and pressed while it is on, and what ends it. With sample data.

import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { after, test } from 'node:test';
import { PREFS, SELF } from '../src/applets.ts';
import { DemoHost } from '../src/demo-host.ts';
import { appAt, noteName } from '../src/feedback.ts';
import { addBlock, addNote, newBoard } from '../src/model.ts';

type Prop = Record<string, unknown>;
// eslint-disable-next-line @typescript-eslint/no-explicit-any -- what Aluminium is sent, of which this looks at a part
type Op = Record<string, any>;
const ops: Op[] = [];
let runtime: { loaded(): number; capabilities(json: string): void; start(): void; dispatch(events: object[]): void };
const [drawn, parents, commands] = [new Map<number, Prop>(), new Map<number, number>(), new Map<string, unknown[]>()];
const remove = (id: number) => {
  drawn.delete(id);
  parents.delete(id);
  for (const [child, parent] of [...parents]) if (parent === id) remove(child);
};
(globalThis as Record<symbol, unknown>)[Symbol.for('aluminium.host')] = {
  send(some: string) {
    for (const op of JSON.parse(some) as Op[]) {
      ops.push(op);
      const put = op.InsertChild ?? op.InsertSlotChild;
      if (put) parents.set(put.child, put.parent);
      if (op.SetCommandState)
        commands.set(op.SetCommandState.command, [op.SetCommandState.enabled, op.SetCommandState.checked]);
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
const { Desk } = await import('../src/desk.ts');
const { words } = await import('../src/words.ts');

const settle = () => new Promise((done) => setTimeout(done, 20));
const host = new DemoHost();
await host.savePrefs({ ...PREFS, workspace: true });
const desk = app(host, { mac: true });
after(() => desk.close());
runtime!.loaded();
runtime!.capabilities('{"announcements":true}');
runtime!.start();
await until('it is read', () => desk.loaded.peek() && desk.shelf.listings.peek());

async function until(what: string, ready: () => unknown) {
  for (const end = Date.now() + 5000; Date.now() < end; ) {
    if (await ready()) return;
    await new Promise((r) => setTimeout(r, 2));
  }
  assert.fail(`never: ${what}`);
}
const named = (id: string) => [...drawn].find(([, is]) => is.AccessibilityIdentifier === id)?.[0];
const send = async (id: string, kind: object | string) => {
  await until(id, () => named(id) !== undefined);
  runtime.dispatch([{ Node: { id: named(id), seq: 1, kind } }]);
  await settle();
};
const press = (id: string) => send(id, 'Clicked');
const is = (id: string) => drawn.get(named(id)!)!;
const inMenu = async () => {
  runtime.dispatch([{ Command: { id: 'comment', callback: 0, window: 1 } }]);
  await settle();
};
/** What each place that shows it says, which has to be the same. */
const shown = () => {
  const says = [commands.get('comment')![1], desk.picking.peek()];
  if (named('comments.pick') !== undefined) says.push(is('comments.pick').AccessibilitySelected);
  assert.equal(new Set(says).size, 1, JSON.stringify(says));
  return says[0];
};
/** What the open box is about. The whole of it would be far too much to print. */
const open = () => desk.thread.peek()?.part ?? null;
const said = () => ops.splice(0).flatMap((op) => (op.Announce ? [op.Announce.message as string] : []));
const reset = async () => {
  desk.closeComments();
  desk.pick(false);
  desk.customizing.set(false);
  await settle();
};
const PLACES = ['browse', 'installed', 'app:recipe-box', 'settings', 'appliance:corner-shop'];

test('it is in the toolbar of every page, first, as a word, and off', async () => {
  for (const place of PLACES) {
    desk.go(place);
    await settle();
    const [first] = ops.findLast((op) => op.SetToolbar)!.SetToolbar.items;
    assert.deepEqual(first, { role: { Command: 'comment' }, placement: 'Navigation' }, place);
    const its = ops
      .findLast((op) => op.SetCommands)!
      .SetCommands.commands.find(({ id }: { id: string }) => id === 'comment');
    // With an icon a Mac's toolbar has that and not the word.
    assert.deepEqual([its.title, its.icon], ['Comment', null]);
    assert.deepEqual([commands.get('comment'), shown()], [[true, false], false], place);
  }
});

test('the menu, the board and the desk have one state, which is said', async () => {
  desk.go('appliance:corner-shop');
  await settle();
  said();
  await inMenu();
  assert.equal(shown(), true);
  assert.deepEqual(said(), ['Comment is on. Choose what to comment on.']);
  await press('comments.pick');
  assert.equal(shown(), false);
  assert.deepEqual(said(), ['Comment is off.']);
  await press('comments.pick');
  assert.equal(shown(), true);
  await press('comments.stop');
  assert.equal(shown(), false);
});

test('it stays on from page to page, and after a comment is saved or closed', async () => {
  desk.go('browse');
  desk.pick(true);
  for (const place of PLACES) {
    desk.go(place);
    await settle();
    assert.equal(shown(), true, place);
    assert.notEqual(named('comments.stop'), undefined, place);
  }
  await press('block.tests');
  assert.equal(open(), 'block.tests');
  await send('comments.text', { TextChanged: { text: 'Say how long it took' } });
  await press('comments.add');
  await until('it is kept', () =>
    desk
      .current()!
      .board.peek()
      .notes.some((n) => n.text === 'Say how long it took')
  );
  await until('it is closed', () => !desk.thread.peek());
  assert.equal(shown(), true);
  await press('block.lint');
  assert.equal(open(), 'block.lint');
  await press('comments.close');
  assert.deepEqual([open(), shown()], [null, true]);
  await reset();
});

test('Escape closes what is open first and keeps its text, and then turns it off', async () => {
  desk.go('appliance:corner-shop');
  desk.pick(true);
  await settle();
  const role = (id: string) => is(id).ButtonRole ?? 'Normal';
  assert.equal(role('comments.stop'), 'Cancel');
  for (const opens of [() => press('block.tests'), () => press('comments.list')]) {
    await opens();
    // One button at a time is what Escape presses, and what is said over the page gives way to what is open.
    assert.deepEqual([role('comments.close'), named('comments.stop')], ['Cancel', undefined]);
    if (desk.thread.peek()) await send('comments.text', { TextChanged: { text: 'Not done' } });
    await press('comments.close');
    assert.deepEqual([open(), desk.listing.peek(), shown()], [null, false, true]);
    assert.equal(role('comments.stop'), 'Cancel');
  }
  await press('block.lint');
  assert.equal(is('comments.text').Text, 'Not done');
  desk.words.set('');
  await press('comments.close');
  await press('comments.stop');
  assert.equal(shown(), false);
});

test('a box over a question has Escape first, whether Comment is on or not', async () => {
  const escapes = () =>
    [...drawn.values()].filter((its) => its.ButtonRole === 'Cancel').map((its) => its.AccessibilityIdentifier);
  desk.go('app:recipe-box');
  await press('app.get');
  await until('it asks', () => named('consent.cancel') !== undefined);
  assert.deepEqual(escapes(), ['consent.cancel']);
  await send('page.app', { ContextMenu: { x: 300, y: 300 } });
  assert.deepEqual(escapes(), ['comments.close']);
  await press('comments.close');
  assert.deepEqual(escapes(), ['consent.cancel']);
  desk.pick(true);
  await settle();
  assert.deepEqual(escapes(), ['comments.stop']);
  await press('comments.stop');
  await press('consent.cancel');

  desk.go('appliance:corner-shop');
  await until('its board', () => named('block.tests') !== undefined);
  desk.customize('tests');
  await until('what is changed', () => named('edit.cancel') !== undefined);
  assert.deepEqual(escapes(), ['edit.cancel']);
  await send('edit.cancel', { ContextMenu: { x: 300, y: 300 } });
  assert.deepEqual(escapes(), ['comments.close']);
  await press('comments.close');
  assert.deepEqual(escapes(), ['edit.cancel']);
  await press('edit.cancel');
  await reset();
});

test('off, a press does what it always does, and a right click comments either way', async () => {
  desk.go('browse');
  await settle();
  for (const on of [false, true]) {
    desk.pick(on);
    await send('home.yours.journal', { ContextMenu: { x: 300, y: 300 } });
    assert.deepEqual(desk.thread.peek()?.at, { x: 300, y: 300 });
    desk.closeComments();
  }
  await press('home.yours.journal');
  assert.deepEqual([desk.place.peek(), desk.thread.peek()?.spot?.element], ['browse', 'home.yours.journal']);
  await reset();
  await press('home.yours.journal');
  assert.deepEqual([desk.place.peek(), open()], ['app:journal', null]);
});

test('what is pointed at is marked, the closest of them only, and as it was after that', async () => {
  desk.go('appliance:corner-shop');
  await settle();
  const over = (id: string, on: boolean) => send(id, { HoverChanged: on });
  const look = (id: string) => [is(id).BorderColor, is(id).BorderWidth, is(id).Cursor];
  const before = look('block.tests');
  await over('block.tests', true);
  assert.deepEqual(look('block.tests'), before, 'it is off');
  desk.pick(true);
  await settle();
  await over('window', true);
  assert.equal(is('window').BorderWidth, 2);
  await over('block.tests', true);
  assert.equal(is('window').BorderWidth, 0);
  assert.deepEqual(look('block.tests').slice(1), [2, 'Crosshair']);
  // What is over it is not for comments.
  await over('comments.pill', true);
  assert.deepEqual([is('block.tests').BorderWidth, is('window').BorderWidth], [before[1], 0]);
  await over('comments.pill', false);
  assert.equal(is('block.tests').BorderWidth, 2);
  desk.pick(false);
  await settle();
  assert.deepEqual(look('block.tests').slice(0, 2), before.slice(0, 2));
  assert.equal(is('block.tests').Cursor, 'Default');
  await reset();
});

test('a button of a card or a row marks that, whatever it lies over, and the comment has its name', async () => {
  const apps: [string, string, string, string][] = [
    ['browse', 'home.yours.journal', 'open', 'Home, Journal'],
    ['browse', 'home.ours.notes-suite', 'get', 'Home, Notes Suite'],
    ['browse', 'browse.recipe-box', 'get', 'Home, Recipe Box'],
    ['installed', 'installed.journal', 'open', 'Installed, Journal'],
    ['installed', 'installed.journal', 'uninstall', 'Installed, Journal'],
  ];
  for (const [place, card, button, name] of apps) {
    desk.go(place);
    desk.pick(true);
    await settle();
    // The Surface that is told of the pointer over the button.
    let at = parents.get(named(`${card}.${button}`)!);
    while (at !== undefined && !drawn.get(at)?.AccessibilityIdentifier) at = parents.get(at);
    const around = drawn.get(at!)!.AccessibilityIdentifier as string;
    await send(around, { HoverChanged: true });
    assert.deepEqual([is(card).BorderWidth, is(card).Cursor], [2, 'Crosshair'], card);
    assert.equal([...drawn.values()].filter((each) => each.Cursor === 'Crosshair').length, 1, card);
    // The mark of its own is only for a comment on it.
    for (const pressed of [`${card}.${button}`, around]) {
      await press(pressed);
      assert.ok(
        [...drawn.values()].some((each) => each.Text === name),
        `${pressed}: ${name}`
      );
      assert.equal(desk.thread.peek()!.spot!.element, pressed === around ? card : pressed);
      await press('comments.close');
    }
    await reset();
  }
});

test('what a command said is pressed as its card is, and can be selected again after that', async () => {
  await reset();
  desk.go('appliance:corner-shop');
  await settle();
  await press('block.tests.run');
  const cover = () => named('block.tests.beside');
  assert.equal(cover(), undefined, 'the text is not covered');
  desk.pick(true);
  await settle();
  assert.equal(is('block.tests.beside').Clickable, true);
  await press('block.tests.beside');
  assert.equal(open(), 'block.tests');
  assert.equal(desk.thread.peek()!.spot?.element, 'block.tests');
  await reset();
  assert.equal(cover(), undefined);
  // The text of a note is the system's own to select, too.
  const note = () => [...drawn.values()].find(({ Text: text }) => String(text).startsWith('Run the tests, then'))!;
  assert.equal(note().Selectable, true);
  desk.pick(true);
  await settle();
  assert.equal(note().Selectable, false);
  await reset();
});

test('what an app is called reaches no agent', () => {
  const board = newBoard('Appliance');
  addNote(board, 'desktop', 'Larger', { page: 'browse', element: 'home.ours.notes-suite.get', shows: '' });
  assert.equal(noteName(board, board.notes[0]!), 'Home');
  const apps = [{ id: 'notes' }, { id: 'notes.suite' }, { id: 'journal' }];
  const at = (element: string) => appAt({ page: '', element, shows: '' }, apps)?.id;
  assert.deepEqual(
    [
      'browse.notes',
      'browse.notes.get',
      'browse.notes.suite.get',
      'browse.notes-suite',
      'browse.search',
      'settings.notes',
    ].map(at),
    ['notes', 'notes', 'notes.suite', undefined, undefined, undefined]
  );
});

test('what is marked stays so when it is drawn anew, and is then as it was drawn last', async () => {
  desk.go('agents');
  await desk.saveSettings({ use: 'codex' });
  desk.pick(true);
  await settle();
  const look = (id: string) => [is(id).BorderColor, is(id).BorderWidth];
  const other = look('agents.claude-code');
  await send('agents.codex', { HoverChanged: true });
  const marked = look('agents.codex');
  assert.equal(marked[1], 2);
  // It has another edge when it is no longer the chosen one.
  await desk.saveSettings({ use: 'claude-code' });
  await settle();
  assert.deepEqual(look('agents.codex'), marked);
  await send('agents.codex', { HoverChanged: false });
  assert.deepEqual(look('agents.codex'), other);
  await reset();
});

test('it is off, with a button that can’t be pressed, while there is something to be read', async () => {
  const board = newBoard('Appliance');
  addBlock(board, 'Tests', 'command', 'npm test');
  addNote(board, 'desktop', 'Larger', { page: 'board', element: 'shell', shows: '' });
  await host.change(SELF, () => board);
  await desk.load();
  desk.go(`appliance:${SELF}`);
  desk.self()!.machine.power.set('running');
  desk.pick(true);
  await settle();
  await desk.send(desk.self()!);
  await until('what would be sent', () => named('review.not-sent') !== undefined);
  assert.equal(commands.get('comment')![0], false);
  assert.equal(named('comments.stop'), undefined);
  await press('review.not-sent');
  assert.deepEqual([desk.self()!.sending.peek() === null, open()], [true, null], 'the press was its own');
  assert.deepEqual([commands.get('comment'), desk.picks.peek()], [[true, true], true], 'it is there again');
  await reset();
  await host.forget(SELF);
});

test('Customize and Comment are never both on, and neither ends what is typed', async () => {
  desk.go('appliance:corner-shop');
  desk.pick(true);
  desk.customize('tests');
  await settle();
  assert.deepEqual([shown(), commands.get('customize')], [false, [true, true]]);
  await send('edit.title', { TextChanged: { text: 'Typed' } });
  await inMenu();
  assert.deepEqual([shown(), commands.get('customize')], [true, [true, false]]);
  const lines = [...drawn.values()].filter((each) => each.AccessibilityIdentifier === 'comments.hint');
  assert.equal(lines.length, 1, 'a board says it once, above its own buttons');
  desk.toggleCustomize();
  await settle();
  assert.deepEqual([shown(), is('edit.title').Text], [false, 'Typed']);
  await reset();
  desk.details.set(null);
});

test('the sidebar still leads to other pages', async () => {
  desk.go('browse');
  desk.pick(true);
  await settle();
  await press('sidebar');
  assert.equal(open(), null);
  assert.notEqual(is('sidebar').Clickable, true);
  await reset();
});

test('an app’s own page is not marked, and that is said', async () => {
  const { open } = host.store;
  host.store.open = async () => 'http://localhost:1/';
  desk.go('browse');
  desk.pick(true);
  desk.go('open:journal');
  await until('its page', () => desk.shelf.page.peek());
  await until('the tip', () => desk.hint.peek());
  await settle();
  const told = ops.flatMap((op) => (op.SetCompositeProp?.name === 'opens' ? [op.SetCompositeProp.value] : []));
  assert.deepEqual(
    told.at(-1),
    { Text: 'Https' },
    'it may lead to the web, to sign in, and to nothing else on this computer'
  );
  assert.notEqual(named('comments.how.close'), undefined, 'the tip stays where it is');
  assert.ok(said().includes('Comment is on. Choose what to comment on, outside the app’s own page.'));
  // In the line above it, as nothing is drawn over it.
  assert.equal(named('comments.hint'), undefined);
  assert.equal(is('comments.stop').AccessibilityLabel, words.comments.stopPicking);
  assert.equal(desk.pointsTo(['window']), null);
  assert.equal(desk.pointsTo(['player.done', 'window']), 'player.done');
  host.store.open = open;
  await reset();
  desk.go('browse');
});

test('without a copy of Appliance’s source it is for boards only, and ends with the Workspace', async () => {
  const other = new DemoHost();
  Object.assign(other, { self: undefined });
  await other.savePrefs({ ...PREFS, workspace: true });
  const it = new Desk(other);
  await it.begin();
  await until('the projects', () => it.loaded.peek());
  assert.equal(it.picking.peek(), false, 'a new window begins without it');
  it.go('browse');
  it.pick(true);
  assert.deepEqual([it.commentable.peek(), it.picking.peek()], [false, false]);
  it.go('appliance:corner-shop');
  it.pick(true);
  assert.equal(it.picks.peek(), true);
  it.go('browse');
  assert.equal(it.picks.peek(), false);
  await it.setWorkspace(false);
  assert.equal(it.picking.peek(), false);
  it.close();
});

test('a comment has the name of its page', () => {
  const on = (element: string) =>
    noteName(newBoard('Appliance'), { id: 'a', on: 'desktop', text: '', spot: { page: '', element, shows: '' } });
  for (const [name, ids] of Object.entries({
    Home: ['page.browse', 'home.yours.journal', 'browse.recipe-box'],
    Installed: ['page.installed', 'installed.journal'],
    'An app’s page': ['page.app', 'app.journal.open', 'player.done'],
    Settings: ['page.settings', 'settings.workspace.card'],
  }))
    for (const id of ids) assert.equal(on(id), name, id);
  const { parts } = words.comments;
  assert.deepEqual(
    [parts.home, parts.installed, parts.settings],
    [words.home.title, words.installed.title, words.window.settings]
  );
});
