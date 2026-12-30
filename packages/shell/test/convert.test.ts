// The question before an existing machine is changed, answered as a person
// would. The test driver can't click an alert's buttons, so this plays the window's part.

import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { registerHooks } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';

interface Op {
  SetProp?: { id: number; prop: Record<string, unknown> };
  ShowAlert?: { id: number; options: { message: string } };
}
const ops: Op[] = [];
let runtime: { loaded(): number; capabilities(json: string): void; start(): void; dispatch(events: object[]): void };
const home = await mkdtemp(join(tmpdir(), 'appliance-shell-convert-'));
process.env.HOME = process.env.USERPROFILE = home;
process.env.APPLIANCE_CLI = JSON.stringify([
  process.execPath,
  fileURLToPath(new URL('./appliance-stand-in.mjs', import.meta.url)),
]);
const spec = join(home, '.appliance/vm/appliance/vm.json');
const machine = async () => JSON.parse(await readFile(spec, 'utf8'));
await mkdir(join(home, '.appliance/vm/appliance'), { recursive: true });
await writeFile(join(home, '.appliance/shell-window.json'), JSON.stringify({ workspace: true, together: true }));
await writeFile(spec, JSON.stringify({ dev: false, running: true }));

(globalThis as Record<symbol, unknown>)[Symbol.for('aluminium.host')] = {
  send: (batch: string) => ops.push(...JSON.parse(batch)),
  report: (what: string, error: unknown) => assert.fail(`${what}: ${error}`),
  attach: (r: typeof runtime) => (runtime = r),
  teardown() {},
};
const aluminium = new URL('../.aluminium/packages/aluminium-ts/index.js', import.meta.url).href;
registerHooks({
  resolve: (name, context, next) =>
    name === 'aluminium' ? { url: aluminium, shortCircuit: true } : next(name, context),
});
after(() => rm(home, { recursive: true, force: true }));

/** Windows won't open a file while it is being replaced: that is only not yet. */
const busy = (error: NodeJS.ErrnoException) => {
  if (!['EPERM', 'EACCES', 'EBUSY'].includes(error.code ?? '')) throw error;
  return false;
};
const until = async (what: string, ready: () => boolean | Promise<boolean>) => {
  for (const end = Date.now() + 20_000; Date.now() < end; ) {
    if (await Promise.resolve(ready()).catch(busy)) return;
    await new Promise((r) => setTimeout(r, 10));
  }
  assert.fail(`never: ${what}`);
};
const named = (id: string) => ops.findLast((op) => op.SetProp?.prop.AccessibilityIdentifier === id)?.SetProp?.id;
const send = (id: string, kind: object | string) => runtime.dispatch([{ Node: { id: named(id), seq: 1, kind } }]);
const alerts = () => ops.flatMap((op) => op.ShowAlert ?? []);
const answer = (button: number) => runtime.dispatch([{ Alert: { id: alerts().at(-1)!.id, button } }]);

test('a machine made for something else is only changed after asking', async () => {
  await import('./app.ts');
  runtime.loaded();
  runtime.capabilities('{"announcements":true}');
  runtime.start();
  await until('the first page', () => named('new.create') !== undefined);
  send('new.name', { TextChanged: { text: 'Tide Clock' } });
  send('new.create', 'Clicked');
  await until('the question', () => alerts().length === 1);
  assert.match(alerts()[0].options.message, /for good.*running now, so it restarts/);
  answer(1);
  await new Promise((r) => setTimeout(r, 300));
  assert.deepEqual(await machine(), { dev: false, running: true }, 'untouched after Cancel');
});

test('one that starts while it is asked about is not taken down on that answer', async () => {
  await writeFile(spec, JSON.stringify({ dev: false, running: false }));
  send('power.start', 'Clicked');
  await until('the question', () => alerts().length === 2);
  assert.doesNotMatch(alerts()[1].options.message, /restarts/);
  await writeFile(spec, JSON.stringify({ dev: false, running: true }));
  answer(0);
  await until('the question about how it is now', () => alerts().length === 3);
  assert.match(alerts()[2].options.message, /running now, so it restarts/);
  await new Promise((r) => setTimeout(r, 500));
  assert.deepEqual(await machine(), { dev: false, running: true }, 'untouched so far');
  answer(0);
  await until('it went down', async () => !(await machine()).running);
  await until('it came back with tools', async () => (await machine()).dev && (await machine()).running);
});

test('a right click comments on what is under it, where it was', async () => {
  await until('the board', () => named('toolbar') !== undefined && named('comments.pick') !== undefined);
  send('toolbar', { ContextMenu: { x: 300, y: 500 } });
  await until('a place to write', () => named('comments.text') !== undefined);
  assert.ok(ops.some((op) => op.SetProp?.prop.Text === 'The toolbar'));
  send('comments.text', { TextChanged: { text: 'Bigger' } });
  send('comments.add', 'Clicked');
  await until('it is kept', async () => {
    const board = JSON.parse(await readFile(join(home, '.appliance/shell/tide-clock.json'), 'utf8'));
    return board.notes?.[0].on === 'toolbar' && board.notes[0].text === 'Bigger';
  });
});
