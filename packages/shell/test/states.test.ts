// What a page shows when it can't show what it is for: each of the five
// states, and the way out of it. And how a state is said.

import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { systemOf } from '../src/tokens.ts';
import { button, click, finish, has, says, seen, start, ui, until, widgets } from './driver.ts';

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
/** What fails its check, or for a reason nobody knows, may not read like a bad connection. */
const NETWORK = /reach|offline|down|connect|network|internet|checked now/i;
/** How far down a button is, in what it is in. */
const row = (label: string) => widgets().find((w) => says(w.text, label) || says(w.a11yLabel, label))?.frame[1];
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
  await until('that it was cancelled', () => has('Cancelled.') && !bar());
  await click('Try Again');
  await until('the list again', listed);
});

test('failed: it says what happened and what is safe, and the program’s own words on request', async () => {
  tell('store=unreached');
  await until('what happened', () => has('The Catalogue can’t be reached'));
  assert.ok(starts('It may be down, or this computer may be offline. What you have installed still works.'));
  assert.ok(!has('catalogue request failed (503)'), 'folded');
  await click('Show Details');
  await until('what it said', () => has('catalogue request failed (503)'));
  await click('Hide Details');
  await until('that it is folded', () => !has('catalogue request failed (503)'));
  tell('installed');
  await until('the same there', () => has('Your apps can’t be listed'));
  // It is not known what is wrong, so nothing is said about it.
  tell('browse');
  tell('store=fails');
  await until('that it can’t be shown', () => has('The Catalogue can’t be shown'));
  assert.ok(!has('The Catalogue couldn’t be verified') && !widgets().some((w) => NETWORK.test(w.text)));
  tell('installed');
  tell('now=works');
  await until('its own page', () => has('Your apps can’t be listed'));
  await click('Try Again');
  await until('what is installed', () => has('Stopped'));
  tell('browse');
  await until('the Catalogue, which was not tried again', () => has('The Catalogue can’t be shown'));
  await click('Try Again');
  await until('the list', listed);
});

test('a list that can’t be verified is not used, and is no matter of the network', async () => {
  tell('store=forged');
  await until('what happened', () => has('The Catalogue couldn’t be verified'));
  assert.ok(starts('Appliance didn’t use this list, because it may have been changed by someone else.'));
  assert.ok(!widgets().some((w) => NETWORK.test(w.text)));
  assert.ok(!button('Get') && !has('Recipe Box'));
  tell('now=works');
  await click('Try Again');
  await until('the list', listed);

  // With a list from before, whether it was kept here or by the command.
  for (const how of ['store=refused', 'now=forged']) {
    tell(how);
    if (how.startsWith('now')) await click('Try Again');
    await until(`that ${how} was refused`, () => has('The Catalogue couldn’t be verified') && listed());
    await until('that it was tried', () => button('Try Again')?.enabled === true);
    assert.ok(starts('Appliance didn’t use the new list, because it may have been changed by someone else.'));
    assert.ok(!widgets().some((w) => NETWORK.test(w.text)));
    assert.equal(button('Get')?.enabled, false);
    assert.equal(button('Open')?.enabled, true);
  }
  // The saved list again, or none at all, is no new one.
  for (const how of ['now=saved', 'now=unreached', 'now=saved']) {
    tell(how);
    await click('Try Again');
    await ui.settle();
    await until('that it was tried', () => button('Try Again')?.enabled === true);
    assert.ok(has('The Catalogue couldn’t be verified') && listed(), how);
    assert.equal(button('Get')?.enabled, false, how);
  }
  tell('now=works');
  await click('Try Again');
  await until('a new list', () => !has('The Catalogue couldn’t be verified'));
  assert.equal(button('Get')?.enabled, true);
  // Without a failed check, a saved list that is still good can be used.
  tell('store=waits');
  await until('that the list is gone', () => !has('Recipe Box'));
  tell('store=saved');
  await until('the saved list', listed);
  assert.equal(button('Get')?.enabled, true);
});

test('a yes to an earlier question gets nothing from a list that was refused since', async () => {
  tell('browse');
  await until('the list', listed);
  await click('Get: Recipe Box');
  await until('its page', () => has('Back') && !!button('Get'));
  await click('Get');
  await until('what it asks for', () => has('Allow and Install'));
  tell('now=refused');
  tell('look');
  await ui.settle();
  await click('Allow and Install');
  await until('why not', () => has('Recipe Box wasn’t installed') && has('The Catalogue couldn’t be verified.'));
  await until('its page again, and why it can’t be installed', () => {
    return button('Get')?.enabled === false && has('The Catalogue couldn’t be verified');
  });
  tell('now=works');
  await click('Back');
  await until('the list', listed);
  assert.equal(button('Get')?.enabled, false);
  await click('Try Again');
  await until('a new list', () => button('Get')?.enabled === true);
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
  assert.ok(listed() && !button('Show Details'));
  tell('now=works');
  await click('Try Again');
  await until('a new list', () => !has('The Catalogue can’t be checked now'));
  assert.equal(button('Get')?.enabled, true);
});

test('not available: it says so, and what to do', async () => {
  tell('store=lacks');
  await until('why', () => has('Apps can’t be used on this computer yet'));
  assert.ok(button('Try Again') && !button('Show Details'));
  tell('installed');
  await until('the same there', () => has('Apps can’t be used on this computer yet'));
  // What a packaged app needs is inside it.
  tell('packaged=yes');
  tell('browse');
  await until('what to do', () => has('Appliance needs to be installed again'));
  assert.ok(starts('Part of it is missing. What you have saved is still there.'));
  assert.ok(button('Show Details'));
  assert.ok(!widgets().some((w) => w.text.includes('“appliance” command')));
  tell('packaged=no');
});

test('an app that stopped unexpectedly says so, with its code beside that', async () => {
  tell('installed');
  tell('store=crashed');
  await until('that it did', () => has('It stopped unexpectedly') && has('Failed'));
  assert.ok(!has('Exit code: 137'));
  const place = (label: string) => seen(widgets().find((w) => w.text === label || says(w.a11yLabel, label))!);
  const [top, bottom] = place('It stopped unexpectedly');
  const [from, to] = place('Show Details: Journal');
  assert.ok(from < bottom && top < to && place('Open Journal')[1] <= from);
  await click('Show Details: Journal');
  await until('the code', () => has('Exit code: 137'));
  assert.ok(has('Hide Details: Journal'));
});

test('the ways out are side by side, on more rows where there is no room', async () => {
  const last = ['Try Again', 'Remove from List', 'Show Details'];
  tell('missing=field-notes');
  tell('appliance:field-notes');
  await until('its page', () => !!button('Set Up'));
  await click('Set Up');
  await until('that it did not start', () => has('Field Notes didn’t start') && last.every(has));
  assert.equal(new Set(last.map(row)).size, 1);
  await ui.act({ cmd: 'resize', window: 1, width: 380, height: 760 });
  await until('more rows', () => new Set(last.map(row)).size > 1);
  for (const label of last) {
    const [x, , width] = button(label)!.frame;
    assert.ok(x >= 0 && x + width <= 380, `“${label}” is from ${x} to ${x + width}`);
  }
  await click('Show Details');
  await until('what it said', () => has('registry.example.org did not answer'));
  await ui.act({ cmd: 'resize', window: 1, width: 1120, height: 760 });
  await until('one row, and still open', () => new Set(['Try Again', 'Hide Details'].map(row)).size === 1);
  assert.ok(has('registry.example.org did not answer'));
  tell('installed');
  tell('stopped=field-notes');
});

test('empty: what belongs there, and where it comes from', async () => {
  tell('installed');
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

test('a card says who made it, and cards go beside each other where they can be read', async () => {
  tell('browse');
  tell('store=works');
  await until('the list', listed);
  for (const by of ['By Appliance', 'Lantern · Known publisher', 'R. Someone · Unknown publisher'])
    assert.ok(has(by), by);
  const about = () =>
    widgets().find((w) => w.text === 'Keep recipes, scale them, and print a shopping list.')?.frame[2];
  const beside = about();
  // As wide as the page, and then no longer as wide as half of it.
  await ui.act({ cmd: 'resize', window: 1, width: 700, height: 760 });
  await until('one on each row', () => about() !== undefined && about() !== beside);
  await ui.act({ cmd: 'resize', window: 1, width: 1120, height: 760 });
  await until('two again', () => about() === beside);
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
  assert.ok(!!button('Try Again'));
  await click('Show Details');
  await until('what it said', () => has('registry.example.org did not answer'));
  // Once by the title, and once in its row.
  assert.equal(widgets().filter((w) => w.text === 'Failed').length, 2);
  assert.match(tree(), /"Field Notes, failed"/);
});

test('why a project did not start scrolls where there is little room, and is not drawn over the terminal', async () => {
  const terminal = () => widgets().find((w) => w.kind === 'TextInput')!;
  // The line under the page, over the buttons of the project.
  const end = () => seen(widgets().find((w) => w.kind === 'Divider' && w.parent.split !== undefined)!)[0];
  for (const height of [620, 520]) {
    await ui.act({ cmd: 'resize', window: 1, width: 380, height });
    await until('the narrow window', () => terminal().frame[2] < 380 && end() < height - 220);
    for (const text of [
      'Field Notes didn’t start',
      'Hide Details',
      'registry.example.org did not answer',
      'Fetching tools…',
    ]) {
      const what = widgets().find((w) => says(w.text.trim(), text))!;
      assert.ok(what.frame[3] > 10, `there is no “${text}” to scroll to`);
      const [, bottom] = seen(what);
      assert.ok(bottom <= end(), `“${text}” is down to ${bottom}, and the page to ${end()}`);
    }
  }
  await ui.act({ cmd: 'resize', window: 1, width: 1120, height: 760 });
  await until('all of it', () => end() > 400);
  const [top, bottom] = seen(widgets().find((w) => w.text === 'registry.example.org did not answer')!);
  assert.ok(bottom - top > 10);
  // What led to it has the rest.
  const [from, to] = seen(widgets().find((w) => w.text.trim() === 'Fetching tools…')!);
  assert.ok(to - from > 100 && to <= end(), `it is from ${from} to ${to}`);
});

// The letters of these tests are wider than a Mac's own.
const skip = systemOf(navigator.platform) === 'mac';
test('the categories fit beside each other, or are in a list', { skip }, async () => {
  tell('store=works');
  tell('browse');
  await until('the list', () => has('Journal'));
  for (const width of [380, 400, 420, 560]) {
    await ui.act({ cmd: 'resize', window: 1, width, height: 760 });
    await ui.settle();
    const [x, , wide] = widgets().find((w) => w.a11yLabel === 'Category')!.frame;
    assert.ok(x + wide <= width - 20, `it ends at ${x + wide} of ${width}`);
  }
  await ui.act({ cmd: 'resize', window: 1, width: 1120, height: 760 });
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
  // Nothing of the sign, only that it is a status.
  assert.match(tree(), /text "Tests"\n +status\n +text "Tests, done"/);
  assert.match(tree(), /"Terminal, ready"/);
});

test('of the sign of a note, only its name is read', async () => {
  tell('browse');
  tell('store=fails');
  await until('that it failed', () => has('Problem'));
  assert.match(tree(), /\n +status id="[^"]+"\n +image "Problem"\n +text /);
  tell('store=works');
  await until('the list', () => !has('Problem'));
});

test('the terminal names the project, not where that is on its machine', async () => {
  tell('appliance:corner-shop');
  await until('its folder', () => has('corner-shop'));
  assert.ok(!widgets().some((w) => w.text.includes('/persist')));
});

test('nothing went wrong unseen', () => assert.equal(ui.errors, 0));
