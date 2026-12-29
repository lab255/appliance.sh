// What a page shows when it can't show what it is for: each of the five
// states, and the way out of it. And how a state is said.

import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { button, click, finish, has, start, ui, until, widgets } from './driver.ts';

const go = new BroadcastChannel('shell-go');
before(() => start(undefined, undefined, './states-app.ts'));
after(async () => {
  go.close();
  await finish();
});

const tell = (what: string) => go.postMessage(what);
const tree = () => ui.command({ cmd: 'a11y' }) as unknown as string;
const starts = (text: string) => widgets().some((w) => w.text.startsWith(text));
const bar = () => widgets().some((w) => w.kind === 'ProgressBar');
const listed = () => has('Journal') && has('Recipe Box');

test('loading: nothing at first, then what is on its way, then a way out', async () => {
  tell('browse');
  await until('the list', listed);
  tell('store=waits');
  await until('the list is gone', () => !has('Recipe Box'));
  assert.ok(!bar() && !has('Looking for apps…'), 'most of it is there at once');
  await until('what it waits for', () => bar() && has('Looking for apps…'));
  assert.ok(!button('Cancel'));
  await until('that it is slow', () => has('This is taking longer than usual.'));
  tell('now=works');
  await click('Cancel');
  await until('that it was cancelled', () => has('You cancelled it.') && !bar());
  await click('Try Again');
  await until('the list again', listed);
});

test('failed: it says what happened and what is safe, and in the program’s own words', async () => {
  tell('store=fails');
  await until('what happened', () => has('The Catalogue can’t be shown'));
  assert.ok(starts('It may be down, or this computer may be offline. What you have installed still works.'));
  assert.ok(has('What it said') && has('catalogue request failed (503)'));
  tell('installed');
  await until('the same there', () => has('Your apps can’t be listed'));
  tell('now=works');
  await click('Try Again');
  await until('what is installed', () => has('Stopped'));
  tell('browse');
  await until('the Catalogue, which was not tried again', () => has('The Catalogue can’t be shown'));
  await click('Try Again');
  await until('the list', listed);
});

test('offline: the last list stays, and only getting from it is off', async () => {
  tell('store=old');
  await until('the old list', () => listed() && has('The Catalogue can’t be checked now'));
  const day = new Date(2026, 11, 1).toLocaleDateString(undefined, { dateStyle: 'long' });
  assert.ok(widgets().some((w) => w.text.endsWith(`Last checked ${day}.`)));
  assert.equal(button('Get')?.enabled, false);
  assert.equal(button('Open')?.enabled, true);
  // Another try that fails takes nothing away.
  tell('now=fails');
  await click('Try Again');
  await until('it was tried', () => button('Try Again')?.enabled === true);
  assert.ok(listed() && !has('What it said'));
  tell('now=works');
  await click('Try Again');
  await until('a new list', () => !has('The Catalogue can’t be checked now'));
  assert.equal(button('Get')?.enabled, true);
});

test('not available: it says so, and what to do', async () => {
  tell('store=lacks');
  await until('why', () => has('Apps can’t be used on this computer yet'));
  assert.ok(button('Try Again') && !has('What it said'));
  tell('installed');
  await until('the same there', () => has('Apps can’t be used on this computer yet'));
});

test('empty: what belongs there, and where it comes from', async () => {
  tell('store=empty');
  await until('that there is nothing', () => has('No apps yet'));
  await click('Browse the Catalogue');
  await until('the list', listed);
  const search = widgets().find((w) => w.kind === 'TextInput')!;
  await ui.act({ cmd: 'type', id: search.id, text: 'zzz' });
  await until('that nothing matches', () => has('No apps match your search'));
  await click('Show All Apps');
  await until('all of them', listed);
});

test('a Catalogue with no apps yet is not a search that found none', async () => {
  tell('browse');
  tell('store=none');
  await until('that there is nothing yet', () => has('The Catalogue has no apps yet'));
  assert.ok(!has('No apps match your search') && !button('Show All Apps'));
  assert.ok(!widgets().some((w) => w.kind === 'TextInput'), 'there is nothing to search in');
  // It was not reached the next time, and was empty the last.
  tell('now=fails');
  await click('Check Again');
  await until('that it can’t be checked', () => has('The Catalogue can’t be checked now'));
  assert.ok(starts('It had no apps when it was last checked.') && !has('No apps match your search'));
  tell('now=works');
  await click('Try Again');
  await until('the list', listed);
  tell('store=none');
  await until('nothing again', () => has('The Catalogue has no apps yet'));
  await click('Add from a File');
  await until('where that is', () => widgets().some((w) => w.kind === 'TextInput'));
  assert.ok(has('Installed'));
});

test('a project that did not start says so on its page and in the sidebar', async () => {
  tell('store=works');
  tell('appliance:field-notes');
  await until('its page', () => !!button('Set Up') || !!button('Start'));
  await click(button('Set Up') ? 'Set Up' : 'Start');
  await until('what happened', () => has('Field Notes didn’t start'));
  assert.ok(has('registry.example.org did not answer') && !!button('Try Again'));
  // Once by the title, and once in its row.
  assert.equal(widgets().filter((w) => w.text === 'Failed').length, 2);
  assert.match(tree(), /"Field Notes, failed"/);
});

test('a state is read with what is in it', async () => {
  tell('installed');
  await until('an app', () => has('Journal'));
  await until('its state', () => has('Stopped'));
  assert.match(tree(), /"Journal, stopped"/);
  tell('appliance:corner-shop');
  await until('its cards', () => has('Not run yet'));
  assert.match(tree(), /"Tests, not run yet"/);
  await click('Run Tests');
  await until('how it went', () => tree().includes('"Tests, done"'));
  assert.match(tree(), /"Terminal, ready"/);
});

test('the terminal names the project, not where that is on its machine', async () => {
  tell('appliance:corner-shop');
  await until('its folder', () => has('corner-shop'));
  assert.ok(!widgets().some((w) => w.text.includes('/persist')));
});

test('nothing went wrong unseen', () => assert.equal(ui.errors, 0));
