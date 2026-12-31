// What a person types stays until they are done with it, whatever draws the page
// anew meanwhile. The rule is above `Details` in the desk. Each place to type in,
// against each such event, and what counts is what is kept in the end.

import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { after, test } from 'node:test';
import { SELF } from '../src/applets.ts';
import { DemoHost } from '../src/demo-host.ts';
import { addAction, addBlock, addNote, boardJson, newBoard } from '../src/model.ts';

type Prop = Record<string, unknown>;
interface Op {
  SetProp?: { id: number; prop: Prop };
  InsertChild?: { parent: number; child: number };
  InsertSlotChild?: { parent: number; child: number };
  RemoveNode?: { id: number };
  SetCommandState?: { command: string; enabled: boolean };
  Focus?: { id: number };
}
let runtime: { loaded(): number; capabilities(json: string): void; start(): void; dispatch(events: object[]): void };
let wrong = 0;
/** What was given the keyboard, by its test id. */
const focused: unknown[] = [];
/** What each widget that is there was last told, and what it is in. */
const [drawn, parents, commands] = [new Map<number, Prop>(), new Map<number, number>(), new Map<string, boolean>()];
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
      if (op.SetCommandState) commands.set(op.SetCommandState.command, op.SetCommandState.enabled);
      if (op.RemoveNode) remove(op.RemoveNode.id);
      if (op.SetProp) drawn.set(op.SetProp.id, { ...drawn.get(op.SetProp.id), ...op.SetProp.prop });
      if (op.Focus) focused.push(drawn.get(op.Focus.id)?.AccessibilityIdentifier);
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
const live = () => desk.current();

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
    kept: async () => live()!.last.peek(),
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
  // Those are only to Appliance itself.
  'an agent has changes to read, which are put away': async () => {
    const its = desk.self()!;
    await desk.checkProposal(its);
    assert.ok(its.edits.peek()?.length);
    if (live() === its) await send('review.later', 'Clicked');
    its.edits.set(null);
  },
  'an agent has a new board': async (name) => {
    const its = desk.all.peek().find((l) => l.name === name)!;
    const { read } = host;
    host.read = async () => boardJson(newBoard('Another'));
    await desk.checkProposal(its);
    host.read = read;
    assert.ok(its.proposal.peek());
    // The list shows it, but not over what is typed. A command is below it.
    assert.equal(desk.listing.peek(), live() === its && !desk.thread.peek() && !desk.details.peek());
  },
  'a plugin comes and a setting changes': async () => {
    desk.plugins.set([...(desk.plugins.peek() ?? [])]);
    desk.prefs.set({ ...desk.prefs.peek()! });
  },
};

for (const [what, { type, finish, kept, is }] of Object.entries(FIELDS))
  for (const [when, happens] of Object.entries(EVENTS))
    test(`${what} stays as it is typed while ${when}`, async () => {
      const name = when.startsWith('an agent has changes') ? SELF : `p${++count}`;
      const board = newBoard(name);
      addAction(board, 'Dev', 'npm run dev');
      addBlock(board, 'Tests', 'command', 'npm test');
      await host.change(name, () => board);
      await desk.load();
      desk.go(`appliance:${name}`);
      live()!.machine.power.set('running');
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

/** What becomes of an app that is being opened, each from there. */
const OPENINGS: Record<string, (answer: (how: string | object | Error) => void) => unknown> = {
  'its page is there': (answer) => answer('about:blank'),
  'it did not open': (answer) => answer(new Error('It did not say why')),
  'it lacks what it needs': (answer) => answer({ lacks: 'Connect' }),
  'there is a question about who made it': (answer) => answer({ name: 'Journal', publisher: 'A', subject: {} }),
  'nobody waits for it any more': () => send('app.cancel', 'Clicked'),
  'it did not open, and is tried again': async (answer) => {
    answer(new Error('It did not say why'));
    await send('player.again', 'Clicked');
  },
  'what is installed is read again': () => desk.shelf.list(),
  'what there is to get is read again': () => desk.shelf.refresh(),
  'the window gets narrow and wide again': () => EVENTS['the window gets narrow and wide again'](''),
};
for (const [when, happens] of Object.entries(OPENINGS))
  test(`a comment on Appliance stays as it is typed while an app opens and ${when}`, async () => {
    const { open } = host.store;
    let answer: Parameters<typeof happens>[0] = () => {};
    host.store.open = () =>
      new Promise((done, not) => (answer = (how) => (how instanceof Error ? not(how) : done(how as string))));
    desk.go('open:journal');
    await until('that it starts', () => named('app.cancel') !== undefined);
    const spot = { page: 'app', element: 'app.cancel', shows: 'Cancel' };
    desk.open({ part: null, spot, about: 'spot' });
    await type('comments.text', 'Typed');
    focused.length = 0;
    await happens(answer);
    await new Promise((r) => setTimeout(r, 10));
    // Only what the person pressed anew has the keyboard.
    assert.deepEqual(focused, when.endsWith('tried again') ? ['app.cancel'] : [], 'nothing else took the keyboard');
    await send('comments.add', 'Clicked');
    await until('it is kept', async () => (await host.board(SELF))?.notes.length);
    assert.deepEqual(
      (await host.board(SELF))!.notes.map(({ text }) => text),
      ['Typed']
    );
    host.store.open = open;
    desk.go('browse');
    await host.forget(SELF);
    await desk.load();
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

test('what was typed in Customize is there again when that is', async () => {
  desk.go('appliance:p1');
  desk.customize('tests');
  await type('edit.title', 'Half a');
  desk.toggleCustomize();
  desk.toggleCustomize();
  await type('edit.source', 'npm run half');
  // The button over the board does the same.
  live()!.machine.power.set('running');
  desk.toggleCustomize();
  await send('comments.customize', 'Clicked');
  // As where a card says that it has no command yet.
  desk.customize('tests');
  assert.equal(desk.details.peek()?.title.peek(), 'Half a');
  await send('edit.save', 'Clicked');
  await desk.edit(() => false);
  const { title, source } = (await host.board('p1'))!.blocks[0]!;
  assert.deepEqual([title, source], ['Half a', 'npm run half']);
  assert.equal(desk.details.peek(), null);
  desk.customize('tests');
  desk.customize('dev');
  assert.equal(desk.details.peek()?.title.peek(), 'Dev');
});

test('with nothing typed, what an agent has to read closes Customize', async () => {
  await host.change(SELF, () => newBoard('Appliance'));
  await desk.look();
  desk.go(`appliance:${SELF}`);
  desk.self()!.machine.power.set('running');
  desk.customize(null);
  await desk.checkProposal(desk.self()!);
  assert.equal(desk.customizing.peek(), false);
  await send('review.later', 'Clicked');
  await host.forget(SELF);
});

/** What has to be read all of it before a person says yes, and the way out. */
const REVIEWS: Record<string, [() => Promise<unknown>, string]> = {
  'the changes of an agent': [() => desk.checkProposal(desk.self()!), 'review.later'],
  'what would be sent': [() => desk.send(desk.self()!), 'review.not-sent'],
};
const drawnAnew = () => new Promise((r) => setTimeout(r, 5));
/** Appliance's own project, in view, with a comment to send. */
async function own() {
  const board = newBoard('Appliance');
  addBlock(board, 'Tests', 'command', 'npm test');
  addNote(board, 'desktop', 'Larger', { page: 'board', element: 'shell', shows: '' });
  await host.change(SELF, () => board);
  await desk.load();
  desk.go(`appliance:${SELF}`);
  desk.self()!.machine.power.set('running');
}

for (const [what, [comes, out]] of Object.entries(REVIEWS))
  for (const [how, at] of Object.entries({ 'by a right click': { x: 300, y: 300 }, 'without a pointer': undefined }))
    for (const width of [1120, 500])
      test(`a comment that was opened ${how} is not over ${what}, ${width} wide, and is there after it`, async () => {
        resize(width);
        await own();
        desk.open({ part: 'block.tests', spot: null, about: 'part', at });
        await type('comments.text', 'Typed');
        await comes();
        await until('the review', () => named(out) !== undefined);
        await drawnAnew();
        for (const id of ['comments.panel', 'comments.outside', 'comments.pill']) assert.equal(named(id), undefined);
        await send(out, 'Clicked');
        await until('the comment again', () => named('comments.text') !== undefined);
        assert.equal(drawn.get(named('comments.text')!)!.Text, 'Typed');
        await send('comments.add', 'Clicked');
        await until('it is kept', async () => (await host.board(SELF))!.notes.some((n) => n.text === 'Typed'));
        await desk.edit(() => false);
        await host.forget(SELF);
        resize(1120);
      });

test('Customize waits for what is to be read, and leaves the comment that is behind it', async () => {
  await own();
  desk.edits(null);
  const its = { part: 'block.tests', spot: null, about: 'part' as const, at: { x: 300, y: 300 } };
  for (const [comes, out] of Object.values(REVIEWS)) {
    desk.open(its);
    await type('comments.text', 'Typed');
    const { box } = desk.thread.peek()!;
    await comes();
    await until('the review', () => named(out) !== undefined);
    assert.deepEqual([commands.get('customize'), commands.get('comment')], [false, false]);
    desk.toggleCustomize();
    assert.equal(desk.customizing.peek(), false);
    // As Rename does, of a command that was kept.
    desk.customize('tests');
    desk.toggleCustomize();
    assert.equal(desk.customizing.peek(), true);
    await send(out, 'Clicked');
    await until('the comment again', () => named('comments.text') !== undefined);
    assert.equal(desk.thread.peek()?.box, box);
    assert.equal(desk.details.peek()?.title.peek(), 'Tests');
    assert.deepEqual([commands.get('customize'), commands.get('comment')], [true, true]);
    desk.edits(null);
    desk.toggleCustomize();
  }
  desk.closeComments();
  await host.forget(SELF);
});

test('nothing is opened over what is to be read', async () => {
  resize(500);
  await own();
  for (const [comes, out] of Object.values(REVIEWS)) {
    await comes();
    await until('the review', () => named(out) !== undefined);
    assert.equal(desk.comment(['review.text'], { x: 300, y: 300 }), false);
    desk.pick(true);
    assert.deepEqual([desk.thread.peek(), desk.picking.peek()], [null, false]);
    desk.listing.set(true);
    await drawnAnew();
    assert.equal(named('comments.panel'), undefined);
    desk.listing.set(false);
    await send(out, 'Clicked');
    assert.equal(desk.comment(['window'], { x: 300, y: 300 }), true);
    desk.pick(true);
    assert.equal(desk.picking.peek(), true);
    desk.closeComments();
  }
  // It is not shown then.
  desk.self()!.edits.set([]);
  desk.self()!.problem.set('It is no board');
  assert.equal(desk.comment(['window'], { x: 300, y: 300 }), true);
  desk.closeComments();
  await host.forget(SELF);
  resize(1120);
});

/** Press Create, do this while another window saves, and then let it be made. */
async function late(title: string, meanwhile: () => Promise<unknown> | void) {
  const { change } = host;
  let go = () => {};
  const freed = new Promise<void>((resolve) => (go = resolve));
  desk.go('new');
  await type('new.name', title);
  host.change = async (...all) => {
    await freed;
    return change.apply(host, all);
  };
  await send('new.create', 'Clicked');
  await meanwhile();
  host.change = change;
  go();
  await until('it is made', () => host.board(title.toLowerCase()));
  await desk.edit(() => false);
}

test('a project that is made late is only for the page that it was made on', async () => {
  const is = () => [desk.place.peek(), desk.naming.name.peek(), desk.naming.isolated.peek()];
  await late('Plum', () => {});
  assert.deepEqual(is(), ['appliance:plum', '', false]);
  await late('Fig', () => send('new.isolated', { Toggled: true }));
  assert.deepEqual(is(), ['new', 'Fig', true]);
  desk.go('appliance:p1');
  await late('Lime', async () => {
    desk.go('appliance:p1');
    desk.go('new');
    await type('new.name', 'Lime');
  });
  assert.deepEqual(is(), ['new', 'Lime', false]);
  desk.go('appliance:p1');
  await late('Date', () => desk.open({ part: null, spot: { page: 'new', element: 'p', shows: '' }, about: 'spot' }));
  assert.deepEqual(is(), ['new', '', false], 'only a comment is written there');
  desk.closeComments();
});

test('a project that is made late leaves what is typed by then', async () => {
  await late('Apple', () => type('new.name', 'Pear'));
  assert.equal(desk.place.peek(), 'new');
  await until('the next one can be made', () => drawn.get(named('new.create')!)?.Enabled !== false);
  await send('new.create', 'Clicked');
  await until('the next one', () => host.board('pear'));
});

test('nothing went wrong unseen', () => assert.equal(wrong, 0));
