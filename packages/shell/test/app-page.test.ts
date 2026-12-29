// The page about an app: how to get there and back, what it says, and taking
// back what the app was allowed.

import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { alert, button, click, finish, has, press, start, ui, until, widgets } from './driver.ts';

const go = new BroadcastChannel('shell-go');
before(() => start(undefined, undefined, './states-app.ts'));
after(async () => {
  go.close();
  await finish();
});
const tell = (what: string) => go.postMessage(what);
const starts = (text: string) => widgets().some((w) => w.text.startsWith(text));
/** Its button, whatever the system writes in capitals. */
const takeBack = (what: string) =>
  widgets().find((w) => w.a11yLabel?.toLowerCase() === `take back: ${what}`.toLowerCase());
const card = (name: string) => widgets().find((w) => w.a11yLabel?.startsWith(`${name}, `));

test('a card opens the page, which says what the app is and asks before it is installed', async () => {
  tell('browse');
  await until('the list', () => !!card('Recipe Box'));
  await ui.act({ cmd: 'clickId', id: card('Recipe Box')!.id });
  await until('its page', () => has('Back') && has('Recipe Box') && !!button('Get'));
  for (const fact of ['Plum & Rye · Known publisher', '1.2.0', 'MIT', 'Home']) assert.ok(has(fact), fact);
  assert.ok(starts('If it needs anything from this computer') && !button('Take Back'));
  assert.ok(!button('Install Again') && !button('Open'));
  await click('Back');
  await until('the list', () => !!card('Journal'));
});

test('Return alone installs nothing and agrees to nothing', async () => {
  tell('app:recipe-box');
  await until('its page', () => has('Back') && !!button('Get'));
  await press('Enter');
  await ui.settle();
  assert.ok(button('Get')?.enabled && !has('Allow and Install'));
  await click('Get');
  await until('what it asks for', () => !!button('Allow and Install'));
  await press('Enter');
  await ui.settle();
  assert.ok(button('Allow and Install')?.enabled);
  await click('Cancel');
  await until('its page again', () => has('Back') && !!button('Get'));
});

test('what an installed app may do is on its page, and is taken back after a question', async () => {
  tell('installed');
  await until('what is installed', () => has('Permissions Journal'));
  await click('Permissions Journal');
  await until('what it can do', () => has('Journal can') && has('Connect to weather.example.com'));
  assert.ok(has('Keep files of its own (data)') && starts('Not used since '));
  assert.equal(widgets().filter((w) => w.text.startsWith('Not used since ')).length, 1);
  // Only what no app can have yet says so, and there is nothing to allow again.
  assert.equal(widgets().filter((w) => w.text === 'Doesn’t work yet').length, 1);
  assert.ok(!button('Install Again') && !starts('To allow something you took back'));

  // What each costs is not the same, and is said first.
  for (const [what, costs] of [
    ['Connect to weather.example.com', /won’t open again until you install it again/],
    ['Keep files of its own (data)', /what it saves from then on is lost/],
    ['Read a folder on this computer (Pictures)', /works without this/],
  ] as const) {
    await ui.act({ cmd: 'clickId', id: takeBack(what)!.id });
    await until('the question', () => !!alert());
    assert.equal(alert()!.title, `Take back “${what}”?`);
    assert.match(alert()!.message, costs);
    await press('Escape');
    await until('no question', () => !alert());
    assert.ok(has(what));
  }
});

test('one that is nowhere says so', async () => {
  tell('app:nothing');
  await until('that it is gone', () => has('This app isn’t here any more'));
  await click('Browse the Catalogue');
  await until('the list', () => !!card('Journal'));
});

test('one that lacks what it needs says what that is, and is installed again', async () => {
  tell('less=yes');
  tell('app:journal');
  await until('its page', () => has('Journal can') && button('Open')?.enabled === true);
  await press('Enter');
  await until('what it needs', () =>
    starts('It needs this, which isn’t allowed now: “Connect to weather.example.com”')
  );
  assert.ok(has('Journal didn’t open') && !button('Try Again'));
  // The Return that opened it may still be held.
  await press('Enter');
  await press('Enter');
  assert.ok(has('Journal didn’t open') && button('Install Again')?.enabled);
  await click('Install Again');
  await until('that it is being installed', () => has('Journal can') && button('Install Again')?.enabled === false);
  await until('that it was', () => button('Install Again')?.enabled === true);
  tell('less=no');
});

test('another file with the same names is not offered as the same app', async () => {
  tell('less=yes');
  tell('store=replaced');
  tell('app:journal');
  await until('what it can do', () => has('Journal can') && button('Open')?.enabled === true);
  await until('no other in its place', () => !button('Install Again'));
  tell('open:journal');
  await until('what it needs', () => has('Journal didn’t open'));
  assert.ok(!button('Install Again'));
  tell('less=no');
  tell('store=works');
});

test('from an old list there is nothing to install, and the page says why', async () => {
  tell('less=yes');
  tell('store=old');
  tell('app:recipe-box');
  await until('why', () => button('Get')?.enabled === false && has('The Catalogue can’t be checked now'));
  tell('app:journal');
  await until('that it still opens', () => button('Open')?.enabled === true);
  await until('what it can do', () => has('Journal can'));
  assert.equal(button('Install Again')?.enabled, false);
  tell('store=works');
});

test('all of it fits in a narrow window', async () => {
  await ui.act({ cmd: 'resize', window: 1, width: 380, height: 760 });
  tell('browse');
  // That nobody vouches for a publisher is the end of the line, so none of that is cut off.
  await until('the list', () => has('R. Someone · Unknown publisher'));
  tell('app:journal');
  await until('its page', () => has('Journal can') && !!button('Install Again'));
  for (const { text, frame } of widgets().filter((w) => w.kind === 'Button'))
    assert.ok(frame[0] >= 0 && frame[0] + frame[2] <= 380, `“${text}” is from ${frame[0]} to ${frame[0] + frame[2]}`);
});

test('nothing went wrong unseen', () => assert.equal(ui.errors, 0));
