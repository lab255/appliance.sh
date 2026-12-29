// An app's file is chosen in the system's dialog, which only windows of its own have.

import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { test } from 'node:test';
import { DemoHost } from '../src/demo-host.ts';
import type { Consent } from '../src/shelf.ts';

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- what Aluminium is sent, of which each test looks at a part
type Op = Record<string, any>;
const ops: Op[] = [];
let runtime: { loaded(): number; start(): void; dispatch(events: object[]): void };
// Without a window: what one would be told is kept.
(globalThis as Record<symbol, unknown>)[Symbol.for('aluminium.host')] = {
  send: (some: string) => ops.push(...(JSON.parse(some) as Op[])),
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
const asked: [source: string, consent: Consent][] = [];
host.store.install = async (source, consent) => {
  asked.push([source, consent]);
  return { about: 'needs', name: 'packing-list', needs: [{ id: 'net', text: 'Connect', required: true }] };
};
const desk = app(host, { mac: true });
runtime!.loaded();
runtime!.start();
const settle = () => new Promise((done) => setTimeout(done, 20));
/** The dialogs that were opened since the last time. */
const dialogs = () => ops.splice(0).flatMap((op) => (op.ShowFileDialog ? [op.ShowFileDialog] : []));
const answer = (id: number, ...paths: object[]) => runtime.dispatch([{ FileDialog: { id, paths } }]);

test('a file is chosen in the system’s dialog, and asked about', async () => {
  await settle();
  desk.go('installed');
  await settle();
  const button = ops.findLast((op) => op.SetProp?.prop.AccessibilityIdentifier === 'installed.open-file')!;
  assert.ok(!ops.some((op) => op.SetProp?.prop.AccessibilityIdentifier === 'installed.file'), 'there is a field too');
  dialogs();
  runtime.dispatch([{ Node: { id: button.SetProp.id, seq: 0, kind: 'Clicked' } }]);
  const [dialog, ...more] = dialogs();
  assert.equal(more.length, 0);
  assert.equal(dialog.kind, 'Open');
  const { allowed_extensions, multiple, directories } = dialog.options;
  assert.deepEqual([allowed_extensions, multiple, directories], [['zip'], false, false]);

  answer(dialog.id);
  await settle();
  assert.deepEqual(asked, [], 'Cancel installs nothing');

  runtime.dispatch([{ Node: { id: button.SetProp.id, seq: 0, kind: 'Clicked' } }]);
  answer(dialogs()[0].id, { Utf8: '/home/you/packing list.zip' });
  await settle();
  // From nobody the Catalogue knows, and with nothing agreed to.
  assert.deepEqual(asked, [['/home/you/packing list.zip', { digest: undefined }]]);
  assert.equal(desk.shelf.asking.peek()?.name, 'packing-list');
  assert.ok(ops.some((op) => op.SetProp?.prop.Text === 'packing-list asks to'));
  desk.shelf.asking.set(null);
});

test('with nothing installed, Browse is what Return does, and a file is the other way', async () => {
  desk.shelf.owned.set([]);
  await settle();
  const role = (called: string) => {
    const { id } = ops.findLast((op) => op.SetProp?.prop.AccessibilityIdentifier === called)!.SetProp;
    return ops.findLast((op) => op.SetProp?.id === id && 'ButtonRole' in op.SetProp.prop)?.SetProp.prop.ButtonRole;
  };
  assert.deepEqual([role('installed.browse'), role('installed.open-file')], ['Default', 'Normal']);
});

test('it is in the menu from everywhere in the Catalogue, and not in that of the Workspace', async () => {
  const menu = () => ops.findLast((op) => op.SetCommands)?.SetCommands.commands.map(({ id }: { id: string }) => id);
  desk.switchTo('workspace');
  await settle();
  assert.ok(menu() && !menu().includes('open-file'));
  desk.go('browse');
  await settle();
  assert.ok(menu().includes('open-file'));
  dialogs();
  runtime.dispatch([{ Command: { id: 'open-file', callback: 0, window: 1 } }]);
  assert.equal(desk.place.peek(), 'installed');
  const [{ id }] = dialogs();
  asked.length = 0;
  // Not all paths are text.
  answer(id, { Windows: [...'C:\\app.zip'].map((letter) => letter.charCodeAt(0)) });
  await settle();
  assert.equal(asked[0][0], 'C:\\app.zip');
  desk.close();
});
