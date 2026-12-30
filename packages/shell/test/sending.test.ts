// What an agent was sent is what its answer settles, whatever was written since.

import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { test } from 'node:test';
import { DemoHost } from '../src/demo-host.ts';
import { SELF } from '../src/host.ts';
import { addNote, newBoard } from '../src/model.ts';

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

const SPOT = { page: 'board', element: 'shell', shows: '' };

test('a comment that the agent never saw stays, also under the id of one that it did', async () => {
  const host = new DemoHost();
  const own = newBoard('Appliance Desktop');
  addNote(own, 'desktop', 'Seen', SPOT);
  addNote(own, 'desktop', 'Seen, too', SPOT);
  await host.change(SELF, () => own);
  const desk = new Desk(host);
  await desk.begin();
  desk.go(`appliance:${SELF}`);
  const live = desk.current()!;
  await desk.send(live);
  const shown = live.sending.peek()!;
  // While that is read, the first one is resolved and another written.
  await desk.resolve(live, shown.notes[0]);
  await desk.edit((board) => void addNote(board, 'desktop', 'New', SPOT), live);
  assert.equal(live.board.peek().notes.at(-1)!.id, shown.notes[0].id, 'it has the free id');
  await desk.send(live, shown);
  assert.equal(await desk.useEdits(live), null);
  assert.deepEqual(
    live.board.peek().notes.map(({ text }) => text),
    ['New']
  );
  desk.close();
});

test('a command that changed while it was read is shown before it runs', async () => {
  const host = new DemoHost();
  const own = newBoard('Appliance Desktop');
  addNote(own, 'desktop', 'Larger', SPOT);
  await host.change(SELF, () => own);
  const desk = new Desk(host);
  await desk.begin();
  const plugin = (run: string) => {
    const agents = [{ id: 'scribe', name: 'Scribe', about: '', run }];
    desk.plugins.set([
      { id: 'tools', on: true, plugin: { id: 'tools', name: 'Tools', about: '', buttons: [], blocks: [], agents } },
    ]);
  };
  plugin('echo {task}');
  desk.settings.set({ use: 'tools/scribe', picks: {} });
  desk.go(`appliance:${SELF}`);
  const live = desk.current()!;
  await desk.send(live);
  assert.equal(live.sending.peek()!.run, 'echo {task}');
  plugin('other {task}');
  await desk.send(live, live.sending.peek()!);
  assert.deepEqual([live.sending.peek()?.run, live.asked.peek(), live.sent], ['other {task}', null, []]);
  await desk.send(live, live.sending.peek()!);
  assert.equal(live.sent.length, 1);
  desk.close();
});
