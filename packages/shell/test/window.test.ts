// What a native window has and the page does not: a search field in its toolbar,
// and questions.

import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { systemOf } from '../src/tokens.ts';
import { alert, button, click, finish, has, start, ui, until, widgets } from './driver.ts';

interface Search {
  id: string;
  text: string;
}
const go = new BroadcastChannel('shell-go');
const events = new BroadcastChannel('shell-events');
const told = new BroadcastChannel('shell-toolbar');
/** What the toolbar holds, each time it was set. */
const set: (string | { Command: string } | { Search: Search })[][] = [];
told.onmessage = ({ data }) => set.push(data.items.map(({ role }: { role: string }) => role));
const field = () =>
  set.at(-1)?.flatMap((role) => (typeof role === 'object' && 'Search' in role ? [role.Search] : []))[0];

const type = (text: string) => events.postMessage({ ToolbarSearch: { window: 1, item: 'search', text } });

before(() => start(undefined, undefined, './window-app.ts'));
after(async () => {
  for (const channel of [go, events, told]) channel.close();
  await finish();
});

test('Browse is searched from the toolbar, and has no field of its own', async () => {
  go.postMessage('browse');
  await until('the list', () => has('Recipe Box') && !!field());
  assert.ok(!widgets().some((w) => w.kind === 'TextInput'));
  const times = set.length;
  type('feed');
  await until('what was searched for', () => has('Feed Reader') && !has('Recipe Box'));
  assert.equal(set.length, times, 'a new field would take the typing away');
});

test('it is empty again once everything is shown, and gone from other pages', async () => {
  type('no such thing');
  await until('that there is none', () => has('Show All Apps'));
  const { id } = field()!;
  await click('Show All Apps');
  await until('everything', () => has('Recipe Box') && field()?.id !== id);
  assert.equal(field()!.text, '');
  type('feed');
  await until('what was searched for', () => !has('Recipe Box'));
  go.postMessage('installed');
  await until('a toolbar without it', () => !!set.length && !field());
  go.postMessage('browse');
  await until('it is back, with what it had', () => field()?.text === 'feed');
  assert.ok(!has('Recipe Box'));
});

test('in a narrow window the button for the sidebar has one place on a Mac and Windows, whatever else the toolbar holds', async () => {
  const places = () => [
    ...(ui.command({ cmd: 'toolbar', window: 1 }) as unknown as { title: string }[])
      .filter(({ title }) => title === 'Show Sidebar')
      .map(() => 'toolbar'),
    ...widgets()
      .filter((w) => w.a11yLabel === 'Show Sidebar')
      .map(() => 'page'),
  ];
  await ui.act({ cmd: 'resize', window: 1, width: 380, height: 760 });
  go.postMessage('browse');
  await until('Browse with its field', () => !!field() && has('Feed Reader'));
  assert.deepEqual(places(), ['toolbar']);
  go.postMessage('installed');
  await until('a page without one', () => !field() && has('Uninstall…'));
  assert.deepEqual(places(), [systemOf(navigator.platform) === 'linux' ? 'page' : 'toolbar']);
  await ui.act({ cmd: 'resize', window: 1, width: 1120, height: 760 });
  assert.deepEqual(places(), []);
});

test('the button for the terminal says what it does, in the toolbar and the menu, and is never one that is on', async () => {
  interface Entry {
    title: string;
    checked: boolean | null;
    items?: (Entry | null)[];
  }
  const all = (cmd: string) => ui.command({ cmd, window: 1 }) as unknown as Entry[];
  const terminal = (of: (Entry | null)[]) => of.filter((one) => /^(show|hide) terminal$/i.test(one?.title ?? ''));
  const both = () => {
    const inMenus = terminal(all('menus').flatMap(({ items }) => items ?? []));
    assert.deepEqual(
      inMenus.map((one) => one!.checked),
      [null]
    );
    return [...terminal(all('toolbar')), ...inMenus].map((one) => one!.title.toLowerCase());
  };
  go.postMessage('appliance:corner-shop');
  await until('its board', () => has('pnpm run lint'));
  assert.deepEqual(both(), ['hide terminal', 'hide terminal']);
  await ui.act({ cmd: 'toolbarClick', window: 1, title: terminal(all('toolbar'))[0]!.title });
  assert.deepEqual(both(), ['show terminal', 'show terminal']);
  await ui.act({ cmd: 'toolbarClick', window: 1, title: terminal(all('toolbar'))[0]!.title });
  assert.deepEqual(both(), ['hide terminal', 'hide terminal']);
});

test('what is taken back is gone, and the rest stays', async () => {
  go.postMessage('app:journal');
  await until('what it can do', () => has('Connect to weather.example.com'));
  const left = () => widgets().filter((w) => w.kind === 'Button' && /^take back: /i.test(w.a11yLabel ?? '')).length;
  const before = left();
  assert.ok(!button('Install Again'));
  await click('Take Back: Connect to weather.example.com');
  await until('the question', () => !!alert());
  events.postMessage({ Alert: { button: 0 } });
  await until('it is gone', () => !has('Connect to weather.example.com') && left() === before - 1);
  assert.ok(has('Keep files of its own (data)') && button('Install Again')?.enabled);
});
