// What can be pressed is large enough for the system: 20 points on a Mac, 32 on
// Windows and 34 on Linux. Aluminium does it for its own buttons. These are ours.

import assert from 'node:assert/strict';
import { BroadcastChannel } from 'node:worker_threads';
import { after, before, test } from 'node:test';
import { target, TARGETS } from '../src/tokens.ts';
import { click, finish, start, ui, until, widgets } from './driver.ts';

const go = new BroadcastChannel('shell-go');
before(() => start(undefined, undefined, './fixed-app.ts'));
after(() => (go.close(), finish()));

const there = (name: RegExp) => widgets().filter((w) => w.kind === 'Surface' && name.test(w.a11yLabel ?? ''));
function large(...names: RegExp[]): void {
  for (const name of names) {
    const found = there(name);
    assert.ok(found.length > 0, `no ${name}`);
    for (const { a11yLabel, frame } of found)
      assert.ok(Math.min(frame[2], frame[3]) >= target, `${a11yLabel} is ${frame[2]} by ${frame[3]}, not ${target}`);
  }
}

test('each system has the size that it asks for', () => {
  assert.deepEqual(TARGETS, { mac: 20, windows: 32, linux: 34 });
});

test('the buttons over the board, a mark of comments, and those of the panels', async () => {
  go.postMessage('appliance:corner-shop');
  await until('the board', () => there(/^All comments/i).length > 0);
  large(/^Comment$/, /^All comments/i, /^Customize board$/i);
  await click('Comment');
  await ui.act({ cmd: 'clickId', id: widgets().find((w) => w.text === 'Lint')!.parent.surface });
  await until('the box', () => widgets().some((w) => w.kind === 'TextArea'));
  large(/^Close$/, /^Edit it yourself$/i, /^Add comment$/i);
  const area = widgets().find((w) => w.kind === 'TextArea')!;
  await ui.act({ cmd: 'type', id: area.id, text: 'Say how long it took' });
  await ui.act({ cmd: 'clickId', id: there(/^Add comment$/i)[0].id });
  await until('its mark', () => there(/^1 comment on /).length > 0);
  large(/^1 comment on /);
  await ui.act({ cmd: 'clickId', id: there(/^All comments/i)[0].id });
  await until('the list', () => there(/^Resolve: /).length > 0);
  large(/^Resolve: /, /^Check for changes$/i, /^Agents…$/, /^Close$/);
});
