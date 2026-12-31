// The page about an app is where it rests: how it is, how its opening goes, and
// why it has no page of its own to show.

import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { button, click, finish, fits, focused, has, press, start, ui, until, widgets } from './driver.ts';

const go = new BroadcastChannel('shell-go');
before(() => start(undefined, undefined, './opening-app.ts'));
after(async () => {
  go.close();
  await finish();
});
const heard = (what: string, until: (said: string) => boolean) =>
  new Promise<string>((done) => {
    go.onmessage = ({ data }) => until(data) && done(data);
    go.postMessage(what);
  });
const tell = async (what: string) => {
  await heard(what, (said) => said === 'done');
  await ui.settle();
};
/** How often the app was opened. */
const asked = async () => Number((await heard('asked', (said) => said.startsWith('asked '))).slice(6));
const page = () => widgets().some((w) => w.kind === 'WebView');
const ABOUT = 'About';
/** The page about it, with these ways to go on in the place of the button, and this said of how it is. */
const rests = async (state: string, ...ways: string[]) => {
  await until('the page about it', () => has(ABOUT) && !!button('Back') && !page() && !button('Done'));
  const all = ['Open', 'Stop', 'Cancel', 'Try Again', 'Install Again', 'Get'];
  assert.deepEqual(
    all.filter((label) => button(label)),
    all.filter((label) => ways.includes(label)),
    state
  );
  const says = ['Stopped', 'Starting', 'Running', 'Failed'].filter((word) => has(word));
  assert.deepEqual(says, state ? [state] : []);
};
/** From the page about it. */
const opens = async () => {
  await click('Open');
  await until('that it starts', () => !!button('Cancel'));
};

test('one that is stopped is opened from there, with its page in the window until that is done', async () => {
  await tell('app');
  await tell('app:journal');
  await rests('Stopped', 'Open');
  await opens();
  await rests('Starting', 'Cancel');
  assert.equal(focused(), 'app.cancel');
  assert.ok(!has('Starting Journal…'), 'most are there at once');
  await until('what it waits for', () => has('Starting Journal…'));
  await tell('answer=page');
  await until('its page', page);
  assert.ok(!has(ABOUT) && !button('Back'));
  await click('Done');
  await until('home', () => has('Your Apps') && has('Running'));
});

test('one that is running is opened and stopped from there', async () => {
  await tell('app=running');
  await tell('app:journal');
  await rests('Running', 'Open', 'Stop');
  // It is not said to start, as it runs.
  await opens();
  await rests('Running', 'Cancel');
  await tell('answer=page');
  await until('its page', page);
  await tell('app:journal');
  await until('the page about it', () => has(ABOUT));
  await rests('Running', 'Open', 'Stop');
  await click('Stop');
  await until('that it stopped', () => has('Stopped'));
  await rests('Stopped', 'Open');
  // One thing at a time.
  await tell('app=running');
  await tell('app:journal');
  assert.equal(button('Stop')!.enabled, true);
  await tell('busy');
  assert.equal(button('Stop')!.enabled, false);
});

test('who no longer waits stays there, and sees what became of it', async () => {
  for (const how of ['the button', 'Escape']) {
    await tell('app');
    await tell('open:journal');
    await until('that it starts', () => !!button('Cancel'));
    await (how === 'Escape' ? press('Escape') : click('Cancel'));
    await until('the button again', () => !!button('Open'));
    await rests('Stopped', 'Open');
    // A key that is still down from that may not begin anew.
    await press('Enter');
    await ui.settle();
    assert.equal(await asked(), 1);
    await rests('Stopped', 'Open');
    await tell('answer=page');
    await until('that it runs', () => has('Running'));
    await rests('Running', 'Open', 'Stop');
    // It is at the same place, and is opened all the same.
    await opens();
    await tell('answer=page');
    await until('its page', page);
  }
});

test('what becomes of it once nobody waits is only how it is', async () => {
  await tell('app');
  await tell('open:journal');
  await until('that it starts', () => !!button('Cancel'));
  await click('Cancel');
  await tell('answer=ends');
  await until('that it failed', () => has('Failed'));
  await rests('Failed', 'Open');
  assert.ok(!has('Journal didn’t open'));
});

test('another one is as it is, while one starts', async () => {
  await tell('app');
  await tell('open:journal');
  await rests('Starting', 'Cancel');
  await tell('app:notes-suite');
  await until('the other', () => has('Notes Suite can') || has('Shared notes with search, for a household or a team.'));
  await rests('Stopped', 'Open');
  await tell('answer=page');
});

test('an older one can be opened too, and not by a key that is still down', async () => {
  await tell('app=older');
  await tell('open:journal');
  await until('that it starts', () => !!button('Cancel'));
  await click('Cancel');
  await until('the button again', () => !!button('Open'));
  assert.ok(button('Update'));
  await press('Enter');
  await ui.settle();
  assert.equal(await asked(), 1);
});

test('one that has to be allowed at the computer is not tried again, but opened', async () => {
  await tell('app');
  await tell('open:journal');
  await tell('answer=computer');
  await until('that', () => has('Go on in Appliance on your computer'));
  await rests('Stopped', 'Open');
});

test('one that nothing is known of has a way out, and says why it did not open', async () => {
  await tell('app');
  await tell('open:unheard');
  await until('that it starts', () => !!button('Cancel') && !!button('Back'));
  await tell('answer=fails');
  await until('that', () => has('unheard didn’t open') && !!button('Try Again'));
});

test('one that did not open says why above, and can be tried again', async () => {
  await tell('app');
  await tell('open:journal');
  await until('the way out has the keyboard', () => focused() === 'app.cancel');
  const { id } = button('Cancel')!;
  await tell('answer=fails');
  await until('that', () => has('Journal didn’t open'));
  assert.ok(has('What you have saved in it is still there.'));
  // Another button, or it would have the keyboard, and a key that is still down would press it.
  assert.notEqual(button('Try Again')!.id, id);
  await rests('Stopped', 'Try Again');
  await click('Show Details');
  await until('why', () => has('its page did not answer'));
  await press('Enter');
  await ui.settle();
  assert.equal(await asked(), 1);
  await click('Try Again');
  await until('that it starts', () => !!button('Cancel'));
  await rests('Starting', 'Cancel');
  assert.equal(focused(), 'app.cancel');
  assert.ok(!has('Journal didn’t open'));
  await tell('answer=page');
  await until('its page', page);
});

test('one that lacks what it needs is installed again from there', async () => {
  await tell('app');
  await tell('open:journal');
  await tell('answer=lacks');
  await until('that', () => has('Journal didn’t open'));
  await rests('Stopped', 'Install Again');
  assert.ok(widgets().some((w) => w.text.includes('“Connect to weather.example.com”')));
  await until(
    'what it may do',
    () => has('Journal can') && widgets().some((w) => /^take back: connect/i.test(w.a11yLabel ?? ''))
  );
});

test('the question about its publisher is a view of its own', async () => {
  await tell('app');
  await tell('open:journal');
  await tell('answer=asks');
  await until('the question', () => !!button('Open Once'));
  assert.ok(!has(ABOUT) && !button('Back') && button('Done') && button('Cancel') && !button('Open'));
  await click('Open Once');
  await until('that it starts', () => has(ABOUT) && !!button('Cancel'));
  await tell('answer=page');
  await until('its page', page);
});

test('back goes to where it was opened', async () => {
  for (const [place, there] of [
    ['browse', 'Your Apps'],
    ['installed', 'Add from a File'],
  ]) {
    await tell('app');
    await tell(place);
    await tell('open:journal');
    await tell('answer=fails');
    await until('that', () => has('Journal didn’t open'));
    await click('Back');
    await until(place, () => has(there));
  }
});

test('one without a page says so, and how it is only if it failed', async () => {
  await tell('app=opens');
  await tell('app:journal');
  await rests('');
  assert.ok(widgets().some((w) => w.text.includes('in the background')));
  await tell('app=failed');
  await tell('app:journal');
  await rests('Failed', 'Open');
});

test('all of it fits in a narrow window', async () => {
  await ui.act({ cmd: 'resize', window: 1, width: 380, height: 520 });
  await tell('app');
  await tell('open:journal');
  const inside = (what: string) => {
    fits(520);
    for (const { kind, text, frame } of widgets().filter((w) => w.kind === 'Button' && w.text))
      assert.ok(frame[0] >= 0 && frame[0] + frame[2] <= 380, `${kind} “${text}” with ${what}`);
  };
  await until('that it starts', () => has('Starting Journal…'));
  inside('starting');
  await tell('answer=fails');
  await until('that', () => has('Journal didn’t open'));
  inside('failed');
  await tell('app=running');
  await tell('app:journal');
  inside('running');
  await ui.act({ cmd: 'resize', window: 1, width: 1120, height: 760 });
});

test('nothing went wrong unseen', () => assert.equal(ui.errors, 0));
