// What our patch for Aluminium does with a button that is off, while presses are
// looked at and not used: it stays off in what is used as ever, and never acts.

import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { test } from 'node:test';

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- what Aluminium is sent, of which this looks at a part
type Op = Record<string, any>;
let runtime: { loaded(): number; start(): void; dispatch(events: object[]): void };
const drawn = new Map<number, Op>();
(globalThis as Record<symbol, unknown>)[Symbol.for('aluminium.host')] = {
  send(some: string) {
    for (const { SetProp: set, RemoveNode: gone } of JSON.parse(some) as Op[]) {
      if (set) drawn.set(set.id, { ...drawn.get(set.id), ...set.prop });
      if (gone) drawn.delete(gone.id);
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
const { Button, Column, inspectPresses, run, Show, signal, Surface } = await import('aluminium');

const ran: string[] = [];
const [shown, may] = [signal(true), signal(false)];
const button = (id: string) =>
  Button(id)
    .testId(id)
    .enabled(() => may.get())
    .onClick(() => void ran.push(id));
run({ title: 'Test' }, () =>
  Column(
    button('page'),
    Show(
      () => shown.get(),
      () => Surface(Column(button('deep'))).testId('kept')
    )
  )
);
runtime!.loaded();
runtime!.start();
const settle = () => new Promise((done) => setTimeout(done, 5));
/** The last, as what went with what it was in is not told. */
const find = (id: string) => [...drawn].findLast(([, is]) => is.AccessibilityIdentifier === id)!;
const on = (id: string) => find(id)[1].Enabled;
const press = async (id: string) => {
  runtime.dispatch([{ Node: { id: find(id)[0], seq: 1, kind: 'Clicked' } }]);
  await settle();
};
const looked: string[] = [];
let takes = true;
const inspect = async () => {
  inspectPresses((path) => (looked.push(path[0]), takes), { except: /^kept$/ });
  await settle();
};

test('a button that is off stays so in what is used as ever, however deep, and also in what comes later', async () => {
  await settle();
  await inspect();
  assert.deepEqual([on('page'), on('deep')], [true, false]);
  shown.set(false);
  await settle();
  shown.set(true);
  await settle();
  assert.equal(on('deep'), false);
  await press('deep');
  assert.deepEqual([ran, looked], [[], []]);
  may.set(true);
  await settle();
  assert.equal(on('deep'), true);
  await press('deep');
  assert.deepEqual([ran.splice(0), looked], [['deep'], []], 'it is used as ever');
  may.set(false);
  await settle();
  assert.equal(on('deep'), false);
});

test('one that is off never acts, also where nobody took the press', async () => {
  for (takes of [true, false]) await press('page');
  assert.deepEqual([ran, looked.splice(0)], [[], ['page', 'page']]);
  may.set(true);
  await settle();
  await press('page');
  assert.deepEqual([ran.splice(0), looked.splice(0)], [['page'], ['page']]);
  may.set(false);
  inspectPresses(null);
  await settle();
  assert.deepEqual([on('page'), on('deep')], [false, false]);
});
