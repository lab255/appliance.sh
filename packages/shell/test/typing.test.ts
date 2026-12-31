// What a person types stays until they are done with it, whatever draws the page
// anew meanwhile. The rule is above `Details` in the desk. Each place to type in,
// against each such event, and what counts is what is kept in the end.

import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { after, test } from 'node:test';
import { SELF } from '../src/applets.ts';
import { DemoHost } from '../src/demo-host.ts';
import { addAction, addBlock, addNote, newBoard } from '../src/model.ts';

type Prop = Record<string, unknown>;
interface Op {
  SetProp?: { id: number; prop: Prop };
  InsertChild?: { parent: number; child: number };
  InsertSlotChild?: { parent: number; child: number };
  RemoveNode?: { id: number };
}
let runtime: { loaded(): number; capabilities(json: string): void; start(): void; dispatch(events: object[]): void };
let wrong = 0;
/** What each widget that is there was last told, and what it is in. */
const [drawn, parents] = [new Map<number, Prop>(), new Map<number, number>()];
const remove = (id: number) => {
  drawn.delete(id);
  parents.delete(id);
  for (const [child, parent] of [...parents]) if (parent === id) remove(child);
};
(globalThis as Record<symbol, unknown>)[Symbol.for('aluminium.host')] = {
  send(some: string) {
    for (const op of JSON.parse(some) as Op[]) {
      const put = op.InsertChild ?? op.InsertSlotChild;
      if (put) parents.set(put.child, put.parent);
      if (op.RemoveNode) remove(op.RemoveNode.id);
      if (op.SetProp) drawn.set(op.SetProp.id, { ...drawn.get(op.SetProp.id), ...op.SetProp.prop });
    }
  },
  report: (what: string, error: unknown) => {
    wrong++;
    console.error(what, error);
  },
  attach: (its: typeof runtime) => (runtime = its),
  teardown() {},
};
const aluminium = new URL('../.aluminium/packages/aluminium-ts/index.js', import.meta.url).href;
registerHooks({
  resolve: (name, context, next) =>
    name === 'aluminium' ? { url: aluminium, shortCircuit: true } : next(name, context),
});
const { app } = await import('../src/ui.ts');
const { words } = await import('../src/words.ts');
const host = new DemoHost();
const desk = app(host, { mac: true });
after(() => desk.close());
runtime!.loaded();
runtime!.capabilities('{}');
runtime!.start();

const until = async (what: string, ready: () => unknown) => {
  for (const end = Date.now() + 5000; Date.now() < end; ) {
    if (await ready()) return;
    await new Promise((r) => setTimeout(r, 2));
  }
  assert.fail(`never: ${what}`);
};
const named = (id: string) => [...drawn].find(([, is]) => is.AccessibilityIdentifier === id)?.[0];
const send = async (id: string, kind: object | string) => {
  await until(id, () => named(id) !== undefined);
  runtime.dispatch([{ Node: { id: named(id), seq: 1, kind } }]);
};
const type = (id: string, text: string) => send(id, { TextChanged: { text } });
const resize = (width: number) =>
  runtime.dispatch([{ Window: { window: 1, kind: { Resized: { width, height: 760 } } } }]);
const live = () => desk.current()!;

/** The projects of all the tests, each with a name of its own. */
let count = 0;
interface Field {
  /** Begin to write. */
  type: (name: string) => Promise<void>;
  /** Done: what comes of it is what is kept. */
  finish: () => Promise<void>;
  kept: (name: string) => Promise<unknown>;
  is: unknown;
}
const fromPage = { asks: { unused: 0, closed: -Infinity } };
const box = (its: object): Field => ({
  type: async () => {
    desk.open({ part: 'block.tests', spot: null, about: 'part', ...its });
    await type('comments.text', 'Typed');
  },
  finish: () => send('comments.add', 'Clicked'),
  kept: async (name) => (await host.board(name))!.notes.find(({ on }) => on === 'block.tests')?.text,
  is: 'Typed',
});
const FIELDS: Record<string, Field> = {
  'the details of a card': {
    type: async () => {
      desk.customize('tests');
      await type('edit.title', 'Typed');
      await type('edit.source', 'npm run typed');
    },
    finish: () => send('edit.save', 'Clicked'),
    kept: async (name) => {
      const { title, source } = (await host.board(name))!.blocks[0]!;
      return [title, source];
    },
    is: ['Typed', 'npm run typed'],
  },
  'the details of a button': {
    type: async () => {
      desk.customize('dev');
      await type('edit.title', 'Typed');
      await send('edit.confirm', { Toggled: true });
    },
    finish: () => send('edit.save', 'Clicked'),
    kept: async (name) => {
      const { title, confirm } = (await host.board(name))!.toolbar[0]!;
      return [title, confirm];
    },
    is: ['Typed', true],
  },
  'a comment': box({}),
  'a comment in the box of a page': box(fromPage),
  'a command': {
    type: () => type('shell.input', 'echo typed'),
    finish: () => send('shell.input', 'Submitted'),
    kept: async () => live().last.peek(),
    is: 'echo typed',
  },
  'the name of a project': {
    type: async (name) => {
      desk.go('new');
      await type('new.name', `Typed ${name}`);
    },
    finish: () => send('new.create', 'Clicked'),
    kept: async (name) => !!(await host.board(`typed-${name}`)),
    is: true,
  },
};

/** What draws the page anew, or could. It returns once that has happened. */
const EVENTS: Record<string, (name: string) => Promise<unknown>> = {
  'another window makes a project': async () => {
    assert.ok(!desk.self());
    await host.change(SELF, () => newBoard('Appliance'));
    await desk.look();
    assert.ok(desk.self());
  },
  // The one from before.
  'another window removes a project': async () => {
    assert.ok(desk.self());
    await host.forget(SELF);
    await desk.look();
    assert.ok(!desk.self());
  },
  'another window changes this project': async (name) => {
    await host.change(name, (now) => {
      addBlock(now!, 'Theirs', 'note', 'Low water');
      return now;
    });
    await desk.look();
  },
  'a page comments on this project': async (name) => {
    const its = desk.all.peek().find((l) => l.name === name)!;
    assert.ok(await desk.edit((b) => void addNote(b, 'board', 'Of a page'), its));
  },
  'the list is read again': () => desk.load(),
  'its file could not be read for a moment': async (name) => {
    desk.all
      .peek()
      .find((l) => l.name === name)!
      .problem.set('It is no board');
    await desk.load();
  },
  'the window gets narrow and wide again': async () => {
    for (const width of [500, 1400, 500, 1120]) {
      resize(width);
      await new Promise((r) => setTimeout(r, 5));
    }
  },
  'its machine stops and starts': async (name) => {
    const { power } = desk.all.peek().find((l) => l.name === name)!.machine;
    for (const now of ['stopping', 'stopped', 'starting', 'running'] as const) {
      power.set(now);
      await new Promise((r) => setTimeout(r, 5));
    }
  },
  'an agent has changes to read, which are put away': async (name) => {
    const { edits } = desk.all.peek().find((l) => l.name === name)!;
    edits.set([]);
    await new Promise((r) => setTimeout(r, 5));
    edits.set(null);
  },
  'a plugin comes and a setting changes': async () => {
    desk.plugins.set([...(desk.plugins.peek() ?? [])]);
    desk.prefs.set({ ...desk.prefs.peek()! });
  },
};

for (const [what, { type, finish, kept, is }] of Object.entries(FIELDS))
  for (const [when, happens] of Object.entries(EVENTS))
    test(`${what} stays as it is typed while ${when}`, async () => {
      const name = `p${++count}`;
      const board = newBoard(name);
      addAction(board, 'Dev', 'npm run dev');
      addBlock(board, 'Tests', 'command', 'npm test');
      await host.change(name, () => board);
      await desk.load();
      desk.go(`appliance:${name}`);
      live().machine.power.set('running');
      await type(name);
      await happens(name);
      await new Promise((r) => setTimeout(r, 5));
      await finish();
      await until('it is kept', async () => (await kept(name)) !== undefined);
      await desk.edit(() => false);
      assert.deepEqual(await kept(name), is);
      desk.closeComments();
      if (desk.self() && when !== 'another window makes a project') await host.forget(SELF);
    });

test('what is wrong with what was typed is still said when other projects come and go', async () => {
  const says = () => [...drawn.values()].some((is) => is.Text === words.customize.needsTitle);
  desk.go('appliance:p1');
  desk.customize('tests');
  await type('edit.title', '');
  await send('edit.save', 'Clicked');
  await until('why', says);
  await EVENTS['another window makes a project']!('p1');
  await EVENTS['another window removes a project']!('p1');
  await EVENTS['another window changes this project']!('p1');
  await new Promise((r) => setTimeout(r, 5));
  assert.ok(says());
});

test('who goes to another page is done with what they typed', async () => {
  desk.go('new');
  await type('new.name', 'Typed');
  desk.go('appliance:p1');
  desk.go('new');
  assert.equal(desk.naming.name.peek(), '');
});

test('a project that is made late leaves what is typed by then', async () => {
  const { change } = host;
  let go = () => {};
  const freed = new Promise<void>((resolve) => (go = resolve));
  host.change = async (...all) => {
    await freed;
    return change.apply(host, all);
  };
  desk.go('new');
  await type('new.name', 'Apple');
  await send('new.create', 'Clicked');
  await type('new.name', 'Pear');
  host.change = change;
  go();
  await until('it is made', () => host.board('apple'));
  await desk.edit(() => false);
  assert.equal(desk.place.peek(), 'new');
  await until('the next one can be made', () => drawn.get(named('new.create')!)?.Enabled !== false);
  await send('new.create', 'Clicked');
  await until('the next one', () => host.board('pear'));
});

test('nothing went wrong unseen', () => assert.equal(wrong, 0));
