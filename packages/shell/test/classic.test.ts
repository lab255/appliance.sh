// The way to Appliance Classic, the earlier desktop, where the app has it too.

import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { test } from 'node:test';
import { DemoHost } from '../src/demo-host.ts';
import { DesktopHost } from '../src/desktop-host.ts';

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- what Aluminium is sent, of which this looks at a part
type Op = Record<string, any>;
const ops: Op[] = [];
let runtime: { loaded(): number; capabilities(json: string): void; start(): void; dispatch(events: object[]): void };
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
const { BROWSE, SETTINGS } = await import('../src/applets.ts');

const settle = () => new Promise((done) => setTimeout(done, 20));
const host: { -readonly [K in keyof DemoHost]: DemoHost[K] } & { openClassic?: () => boolean } = new DemoHost(
  undefined,
  undefined,
  'asked'
);
Object.assign(host, { release: { name: 'Appliance', version: '1.2.3' } });
const desk = app(host, { mac: true });
runtime!.loaded();
runtime!.capabilities('{"announcements":true}');
runtime!.start();
await settle();

/** Open Settings anew, and return the test ids in it, from the top. */
async function settings(): Promise<string[]> {
  desk.go(BROWSE);
  await settle();
  ops.length = 0;
  desk.go(SETTINGS);
  await settle();
  return ops.flatMap((op) => op.SetProp?.prop.AccessibilityIdentifier ?? []).filter((id) => id.startsWith('settings.'));
}
async function press(name: string): Promise<void> {
  const { id } = ops.findLast((op) => op.SetProp?.prop.AccessibilityIdentifier === name)!.SetProp;
  runtime.dispatch([{ Node: { id, seq: 0, kind: 'Clicked' } }]);
  await settle();
}

test('Settings has it only where there is one, after all the rest', async () => {
  assert.ok(!(await settings()).some((id) => id.startsWith('settings.classic')));
  host.openClassic = () => true;
  const all = (await settings()).filter((id) => id.endsWith('.card'));
  assert.deepEqual(all.slice(-2), ['settings.changes.card', 'settings.classic.card']);
  assert.equal(all[0], 'settings.about.card');
});

test('it asks once and has no question of its own, and says so if nobody is there to ask', async () => {
  const failure = () => {
    const now = desk.failures.at(SETTINGS);
    return now && [now.title, now.why];
  };
  let asked = 0;
  let there = false;
  host.openClassic = () => (asked++, there);
  await settings();
  await press('settings.classic');
  assert.equal(asked, 1);
  assert.deepEqual(failure(), ['Appliance Classic didn’t open', 'Nothing was changed.']);
  // Now somebody is, and the window stays as it is while the person is asked.
  there = true;
  desk.failures.at(SETTINGS)!.again!();
  await settle();
  assert.deepEqual([asked, failure(), desk.place.peek()], [2, undefined, SETTINGS]);
  assert.ok(!ops.some((op) => op.ShowAlert));
  // It could not even be asked.
  host.openClassic = () => {
    throw Object.assign(new Error('ENOSPC: no space left on device, write'), { code: 'ENOSPC' });
  };
  await settings();
  await press('settings.classic');
  assert.deepEqual(failure(), ['Appliance Classic didn’t open', 'The disk is full. Free some space, then try again.']);
});

test('an app that has both is told so by the program that opened it', () => {
  const { APPLIANCE_SHELL_KEEPER: keeper, APPLIANCE_SHELL_SWITCH: both } = process.env;
  try {
    const has = () => new DesktopHost({ packaged: true }).openClassic !== undefined;
    process.env.APPLIANCE_SHELL_KEEPER = String(process.ppid);
    process.env.APPLIANCE_SHELL_SWITCH = '1';
    assert.equal(has(), true);
    delete process.env.APPLIANCE_SHELL_SWITCH;
    assert.equal(has(), false);
  } finally {
    for (const [name, was] of Object.entries({ APPLIANCE_SHELL_KEEPER: keeper, APPLIANCE_SHELL_SWITCH: both }))
      if (was === undefined) delete process.env[name];
      else process.env[name] = was;
  }
});
