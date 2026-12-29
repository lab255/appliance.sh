// What we draw as a button is pressed by Return as well as by Space. A Mac gives
// Return to the default button of the page, wherever the focus is: with a comment
// on a card in focus, that could be the one that installs something.

import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { test } from 'node:test';
import { DemoHost } from '../src/demo-host.ts';

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- what Aluminium is sent, of which this looks at a part
type Op = Record<string, any>;
let runtime: { loaded(): number; start(): void; dispatch(events: object[]): void };
/** What each widget that is there was last told. */
const drawn = new Map<number, Op>();
/** What each is in. What is taken away goes with all that is in it. */
const parents = new Map<number, number>();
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
const desk = app(new DemoHost(), { mac: true });
runtime!.loaded();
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
    assert.equal(role(id), 'Default', `Return does not press ${name}`);
    focus(id, false);
    assert.equal(role(id), before, `${name} after the focus`);
  }
}

test('the cards of the Catalogue, and what is installed', async () => {
  for (let n = 0; n < 100 && !desk.loaded.peek(); n++) await settle();
  desk.go('browse');
  await settle();
  await check('browse.notes-suite');
  desk.go('installed');
  await settle();
  await check('installed.journal');
});

test('the comments on a card, the buttons over the board, and those of the panels', async () => {
  desk.go('appliance:corner-shop');
  await settle();
  const live = desk.current()!;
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

test('Escape closes the comments, also with the focus on Close', async () => {
  const [, close] = buttons().find(([name]) => name === 'comments.close')!;
  assert.equal(role(close), 'Cancel');
  focus(close, true);
  // It has one role at a time, and this is what is left for Escape.
  assert.deepEqual(drawn.get(close)!.KeyEquivalent.key, 'Escape');
});
