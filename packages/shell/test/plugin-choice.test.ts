// What is chosen on the Plugins page stays chosen. The page is read when it opens and
// after each change, so two readings can overlap, and either may be the slow one.

import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { test } from 'node:test';
import { DemoHost } from '../src/demo-host.ts';
import { parsePlugin } from '../src/plugins.ts';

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
const { effect } = await import('aluminium');

const settle = () => new Promise((done) => setTimeout(done, 5));
const named = (id: string, code: string) => parsePlugin(JSON.stringify({ version: 1, id, name: id }), code);

/** A window with one plugin, which draws boards. */
async function open() {
  const host = new DemoHost();
  const { plugins } = host;
  for (const { id } of await plugins.list()) await plugins.remove(id);
  await plugins.save(named('focus', `export default (shell) => shell.replace('board', (original) => original());`));
  const desk = new Desk(host);
  await desk.findPlugins();
  assert.equal(desk.extensions.drawer('board')?.id, 'focus');
  return { desk, plugins };
}
/** The next answer is of now, and comes when what this returns is called. Those after it come at once. */
function late<K extends 'list' | 'picks'>(plugins: DemoHost['plugins'], what: K): () => void {
  const read = plugins[what];
  let answer = () => {};
  const wait = new Promise<void>((done) => (answer = done));
  plugins[what] = (async () => {
    plugins[what] = read;
    const old = await read();
    await wait;
    return old;
  }) as typeof read;
  return answer;
}

test('an answer from before the choice does not undo it', async () => {
  const { desk, plugins } = await open();
  const answer = late(plugins, 'picks');
  const opening = desk.findPlugins();
  await settle();
  const choosing = desk.pickPart('board', '');
  await settle();
  answer();
  await Promise.all([opening, choosing]);
  assert.deepEqual(await plugins.picks(), { board: '' });
  assert.equal(desk.extensions.drawer('board'), null);
});

test('nor does it start a plugin again that was just turned off', async () => {
  const { desk, plugins } = await open();
  const answer = late(plugins, 'list');
  const opening = desk.findPlugins();
  await settle();
  const turning = desk.turnPlugin('focus', false);
  await settle();
  answer();
  await Promise.all([opening, turning]);
  assert.deepEqual(
    desk.plugins.peek()!.map(({ id, on }) => [id, on]),
    [['focus', false]]
  );
  assert.deepEqual(desk.extensions.able('board'), []);
});

test('the lists to choose from are drawn anew only for another choice, or one that was not saved', async () => {
  const { desk, plugins } = await open();
  let drawn = 0;
  const stop = effect(() => {
    desk.extensions.drawer('board');
    drawn++;
  });
  // Each reading is an object of its own, as from the file.
  const { picks } = plugins;
  plugins.picks = async () => ({ ...(await picks()) });
  await desk.findPlugins();
  assert.equal(drawn, 1);
  await desk.pickPart('board', '');
  assert.equal(drawn, 2);
  // The list shows the choice already, and has to go back.
  plugins.savePicks = async () => {
    throw new Error('the disk is full');
  };
  assert.equal(await desk.pickPart('board', 'focus'), false);
  assert.equal(drawn, 3);
  assert.equal(desk.extensions.drawer('board'), null);
  stop();
});

test('one that is never done with its start does not hold up the page', async () => {
  const { desk, plugins } = await open();
  await plugins.save(named('slow', 'export default () => new Promise(() => {});'));
  void desk.findPlugins();
  await settle();
  void desk.turnPlugin('slow', false);
  await settle();
  assert.deepEqual(
    desk.plugins.peek()!.map(({ id, on }) => [id, on]),
    [
      ['focus', true],
      ['slow', false],
    ]
  );
});
