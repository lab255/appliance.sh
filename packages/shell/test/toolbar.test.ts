// The search field in the window's toolbar, where there is one.

import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { click, finish, has, start, until, widgets } from './driver.ts';

interface Search {
  id: string;
  text: string;
}
const go = new BroadcastChannel('shell-go');
const typed = new BroadcastChannel('shell-typed');
const told = new BroadcastChannel('shell-toolbar');
/** What the toolbar holds, each time it was set. */
const set: (string | { Command: string } | { Search: Search })[][] = [];
told.onmessage = ({ data }) => set.push(data.items.map(({ role }: { role: string }) => role));
const field = () =>
  set.at(-1)?.flatMap((role) => (typeof role === 'object' && 'Search' in role ? [role.Search] : []))[0];

before(() => start(undefined, undefined, './toolbar-app.ts'));
after(async () => {
  for (const channel of [go, typed, told]) channel.close();
  await finish();
});

test('Browse is searched from the toolbar, and has no field of its own', async () => {
  go.postMessage('browse');
  await until('the list', () => has('Recipe Box') && !!field());
  assert.ok(!widgets().some((w) => w.kind === 'TextInput'));
  const times = set.length;
  typed.postMessage('feed');
  await until('what was searched for', () => has('Feed Reader') && !has('Recipe Box'));
  assert.equal(set.length, times, 'a new field would take the typing away');
});

test('it is empty again once everything is shown, and gone from other pages', async () => {
  typed.postMessage('no such thing');
  await until('that there is none', () => has('Show All Apps'));
  const { id } = field()!;
  await click('Show All Apps');
  await until('everything', () => has('Recipe Box') && field()?.id !== id);
  assert.equal(field()!.text, '');
  typed.postMessage('feed');
  await until('what was searched for', () => !has('Recipe Box'));
  go.postMessage('installed');
  await until('a toolbar without it', () => set.at(-1)?.length === 0);
  go.postMessage('browse');
  await until('it is back, with what it had', () => field()?.text === 'feed');
  assert.ok(!has('Recipe Box'));
});
