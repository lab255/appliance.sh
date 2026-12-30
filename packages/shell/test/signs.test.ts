// The signs beside the states: full of their colour, and told apart without it.

import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { test } from 'node:test';
import type { State } from '../src/parts.ts';

type Op = Record<string, { id: number; kind?: unknown; prop?: Record<string, unknown> }>;
const drawn: Op[] = [];
let runtime: { loaded(): number; capabilities(json: string): void; start(): void };
// Without a window: what one would draw is kept.
(globalThis as Record<symbol, unknown>)[Symbol.for('aluminium.host')] = {
  send: (ops: string) => drawn.push(...(JSON.parse(ops) as Op[])),
  report: (what: string, error: unknown) => assert.fail(`${what}: ${error}`),
  attach: (its: typeof runtime) => (runtime = its),
  teardown() {},
};
const aluminium = new URL('../.aluminium/packages/aluminium-ts/index.js', import.meta.url).href;
registerHooks({
  resolve: (name, context, next) =>
    name === 'aluminium' ? { url: aluminium, shortCircuit: true } : next(name, context),
});
const { Column, run } = await import('aluminium');
const { chip } = await import('../src/parts.ts');

/** Those that share a sign are in one row: what they say tells them apart, or is the same. */
const SIGNS: State[][] = [
  ['running', 'working'],
  ['starting', 'stopping', 'waiting'],
  ['stopped'],
  ['failed'],
  ['missing'],
  ['done'],
  ['idle'],
  ['ready'],
];
const STATES = SIGNS.flat();
run({ title: 'States' }, () => Column(...STATES.map((state) => chip(() => state, state, { id: state }))));
runtime!.loaded();
runtime!.capabilities('{"announcements":true}');
runtime!.start();

/** What was drawn for each, in turn: each ends with its word, which has the name. */
const signs = new Map<State, Op[]>();
let from = 0;
drawn.forEach((op, at) => {
  const state = op.SetProp?.prop?.AccessibilityIdentifier as State | undefined;
  if (!state) return;
  const its = drawn.slice(from, at);
  const isSurface = ({ CreateNode }: Op) => CreateNode?.kind === 'Surface';
  // What is round both comes first.
  const sign = its.slice(its.findIndex(isSurface) + 1);
  signs.set(
    state,
    sign.slice(
      sign.findIndex(isSurface),
      sign.findIndex(({ CreateNode }) => CreateNode?.kind === 'Label')
    )
  );
  from = at + 1;
});

test('each state has a sign that is full of its colour', () => {
  assert.deepEqual([...signs.keys()], STATES);
  for (const [state, [first, ...rest]] of signs) {
    assert.equal(first?.CreateNode?.kind, 'Surface', `${state} is an outline`);
    const { id } = first.CreateNode;
    assert.ok(
      rest.some(({ SetProp }) => SetProp?.id === id && SetProp.prop?.Background),
      state
    );
  }
});

test('a screen reader is told of no sign, only of what is said beside it', () => {
  const hidden = (state: State) => {
    const [first, ...rest] = signs.get(state)!;
    return rest.some(({ SetProp }) => SetProp?.id === first.CreateNode.id && SetProp.prop?.AccessibilityHidden);
  };
  for (const state of STATES) assert.ok(hidden(state), state);
});

test('the signs differ without their colours', () => {
  const shape = (state: State) => {
    const [first] = signs.get(state)!;
    // A colour is one of the system or its parts.
    return JSON.stringify(signs.get(state), (key, value) => {
      if (['id', 'child', 'parent', 'before'].includes(key)) return value && value - first.CreateNode.id;
      return value?.System || value?.Rgba ? 'a colour' : value;
    });
  };
  for (const [one, ...others] of SIGNS) for (const other of others) assert.equal(shape(other), shape(one), other);
  assert.equal(new Set(STATES.map(shape)).size, SIGNS.length);
});
