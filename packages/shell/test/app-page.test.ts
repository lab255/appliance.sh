// The page about an app: how to get there and back, what it says, and taking
// back what the app was allowed.

import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { alert, button, click, finish, focused, has, input, press, seen, start, ui, until, widgets } from './driver.ts';

const go = new BroadcastChannel('shell-go');
before(() => start(undefined, undefined, './states-app.ts'));
after(async () => {
  go.close();
  await finish();
});
const tell = (what: string) => go.postMessage(what);
/** The same for what can't be seen: it waits until that is so. */
const told = (what: string) =>
  new Promise((done) => {
    go.addEventListener('message', done, { once: true });
    tell(what);
  });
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

/** The box beside what it asks for: whether it is ticked, and can be changed. */
const box = (what: string) => {
  const found = widgets().find((w) => w.kind === 'Checkbox' && w.a11yLabel?.startsWith(what));
  return found && [found.checked, found.enabled];
};
const NET = 'Connect to recipe-box.example.com';
const [OWN, FOLDER] = ['Keep files of its own (data)', 'Read a folder on this computer (Pictures)'];
/** A press on the words beside a box. */
const pressWords = (what: string) =>
  ui.act({ cmd: 'clickId', id: widgets().find((w) => w.text === what)!.parent.surface });

test('what it asks for is on its page, and only what it can do without is up to you', async () => {
  tell('app:recipe-box');
  await until('its page', () => has('Back') && !!button('Get'));
  await click('Get');
  await until('what it asks for', () => has('Recipe Box asks to'));
  assert.ok(has('1.2.0') && has('Plum & Rye · Known publisher') && !button('Get'));
  assert.deepEqual(
    [box(NET), box(OWN), box(FOLDER)],
    [
      [true, false],
      [false, true],
      [false, false],
    ]
  );
  assert.equal(focused(), 'consent.cancel');
  // A press on its words does the same as one on the box, and what has to be stays.
  await pressWords(OWN);
  assert.deepEqual(box(OWN), [true, true]);
  // What does nothing yet can't be allowed, and its box says why.
  assert.ok(widgets().some((w) => w.kind === 'Checkbox' && w.a11yLabel === `${FOLDER}. Doesn’t work yet.`));
  await pressWords(FOLDER).catch(() => undefined);
  assert.deepEqual(box(FOLDER), [false, false]);
  // Leaving the page answers nothing.
  await click('Back');
  await until('the list', () => !!card('Journal'));
  tell('app:recipe-box');
  await until('the same question', () => has('Recipe Box asks to'));
  assert.deepEqual(box(OWN), [true, true]);
  await click('Cancel');
  await until('no question', () => !!button('Get') && !has('Recipe Box asks to'));
});

/** One Escape is one step: what is open of the comments, then Comment, then the question, which it leaves as it was. */
async function escapes(question: () => boolean, comment: () => Promise<unknown>) {
  const on = () => has('Choose what to comment on');
  const writes = () => widgets().some((w) => w.kind === 'TextArea');
  const now = () => [question(), on(), writes()];
  await click('Comment');
  await until('Comment is on', on);
  await comment();
  await until('the box', writes);
  for (const [what, left] of [
    ['the box is closed', [true, true, false]],
    ['Comment is off', [true, false, false]],
    ['the question is answered', [false, false, false]],
  ] as const) {
    await press('Escape');
    await until(what, () => String(now()) === String(left));
  }
}

test('Escape ends Comment before it cancels what an app asks for', async () => {
  tell('app:recipe-box');
  await until('its page', () => has('Back') && !!button('Get'));
  await click('Get');
  const asks = () => !!button('Allow and Install');
  await until('what it asks for', asks);
  // The keyboard is on Cancel then, and stays there without a comment.
  await click('Comment');
  await press('Escape');
  await ui.settle();
  assert.deepEqual([asks(), has('Choose what to comment on')], [true, false]);
  await escapes(asks, () => click('Allow and Install'));
  assert.ok(button('Get') && !button('Open'), 'nothing was agreed to');
});

test('Escape ends Comment before it cancels the opening of an app', async () => {
  await told('now=unvouched');
  tell('open:journal');
  const asks = () => !!button('Open Once');
  await until('the question', asks);
  await escapes(asks, () => click('Cancel'));
  await until('what is installed', () => !!card('Journal'));
  await told('now=works');
});

test('one that nobody vouches for says so before and after Get', async () => {
  tell('app:photo-sorter');
  await until('its page', () => has('Back') && starts('Nobody vouches for R. Someone.'));
  await click('Get');
  await until('the question', () => alert()?.title === 'Install Photo Sorter from an unknown publisher?');
  assert.ok(!has('Allow and Install'));
  await press('Escape');
  await until('no question', () => !alert() && button('Get')?.enabled === true);
  assert.ok(!has('Photo Sorter asks to'));
});

test('one from a file is asked about where it was added', async () => {
  tell('installed');
  await until('a place for its path', () => widgets().some((w) => w.kind === 'TextInput'));
  await ui.act({ cmd: 'type', id: widgets().find((w) => w.kind === 'TextInput')!.id, text: '/own.zip' });
  await click('Install');
  await until('what it asks for', () => has('own asks to'));
  assert.deepEqual(box(NET), [true, false]);
  // In view: above what is installed, however much that is.
  assert.ok(seen(button('Allow and Install')!)[1] <= seen(card('Journal')!)[0]);
  // Its path is above the question, and can't become another's.
  const path = () => [input().text, input().enabled, button('Install')?.enabled];
  assert.deepEqual(path(), ['/own.zip', false, false]);
  tell('app:recipe-box');
  await until('another page, without that', () => has('Back') && !!button('Get') && !has('own asks to'));
  tell('installed');
  await until('the question', () => has('own asks to'));
  assert.deepEqual(path(), ['/own.zip', false, false]);
  await click('Cancel');
  await until('no question', () => !has('own asks to'));
  assert.deepEqual(path(), ['/own.zip', true, true]);
});

test('a question about another file at the same path says that it is a new one', async () => {
  tell('installed');
  await until('a place for its path', () => input()?.enabled);
  await ui.act({ cmd: 'type', id: input().id, text: '/own.zip' });
  await click('Install');
  await until('what it asks for', () => has('own asks to'));
  const isNew = () => has('The file changed after you were asked, so this is a new question.');
  assert.ok(!isNew());
  await told('file=two');
  await click('Allow and Install');
  await until('what the other asks for', isNew);
  assert.ok(has('own asks to') && button('Allow and Install'));
  await click('Cancel');
  await until('no question', () => !has('own asks to') && !isNew());
});

test('what another app asks for is not under the path of a file', async () => {
  tell('app:recipe-box');
  await until('its page', () => has('Back') && button('Get')?.enabled === true);
  await click('Get');
  await until('what it asks for', () => has('Recipe Box asks to'));
  tell('installed');
  await until('a place for a path', () => input()?.enabled);
  await ui.act({ cmd: 'type', id: input().id, text: '/slow.zip' });
  await click('Install');
  await until('that it is being read', () => !input().enabled);
  assert.ok(!has('Recipe Box asks to') && !button('Allow and Install'));
  tell('slow=done');
  await until('its own question', () => has('own asks to'));
  await click('Cancel');
  await until('no question', () => !has('own asks to'));
});

test('Return leaves a question about a file where it is, also with nothing installed', async () => {
  tell('store=empty');
  tell('installed');
  await until('that there is nothing', () => !!button('Browse the Catalogue') && input()?.enabled);
  await ui.act({ cmd: 'type', id: input().id, text: '/own.zip' });
  await click('Install');
  await until('what it asks for', () => has('own asks to'));
  await press('Enter');
  await ui.settle();
  assert.ok(button('Browse the Catalogue') && !button('Back') && !card('Journal'));
  if (has('own asks to')) await click('Cancel');
  tell('store=works');
});

test('what can be done with an app that is installed is beside it, or below where there is no room', async () => {
  tell('installed');
  await until('what is installed', () => !!button('Uninstall…'));
  const lines = () => [seen(card('Journal')!), seen(button('Uninstall…')!)];
  for (const [width, beside] of [
    [1120, true],
    [380, false],
  ] as const) {
    await ui.act({ cmd: 'resize', window: 1, width, height: 760 });
    await until(`its place at ${width}`, () => {
      const [[, bottom], [top]] = lines();
      return top < bottom === beside;
    });
  }
  await ui.act({ cmd: 'resize', window: 1, width: 1120, height: 760 });
});

test('the states of installed apps are below each other, whatever can be done with each', async () => {
  tell('store=several');
  tell('installed');
  await until('several', () => !!card('Has failed'));
  const states = widgets().filter((w) => ['Running', 'Stopped', 'Failed'].includes(w.text));
  assert.equal(states.length, 4);
  assert.equal(new Set(states.map((w) => Math.round(w.frame[0]))).size, 1, 'at more than one place');
  // And what can be done ends at the same place.
  const last = widgets().filter((w) => w.a11yLabel?.startsWith('Uninstall Has '));
  assert.equal(last.length, 4);
  // They are in a part of the row, which is as wide as they are.
  const all = new Map(widgets().map((w) => [w.id, w]));
  const ends = (w: (typeof last)[number]) => w.frame[0] + all.get(w.parent.surface!)!.frame[0] + w.frame[2];
  const details = widgets().filter((w) => /^show details$/i.test(w.text));
  assert.equal(details.length, 1);
  assert.equal(new Set([...last, ...details].map((w) => Math.round(ends(w)))).size, 1);
  // In a narrow window they are below the name, and each row is below the one before.
  await ui.act({ cmd: 'resize', window: 1, width: 380, height: 760 });
  const tops = () => {
    const now = new Map(widgets().map((w) => [w.id, w]));
    const those = [...now.values()].filter((w) => w.a11yLabel?.startsWith('Uninstall Has '));
    return those.map((w) => now.get(w.parent.surface!)!.frame[1]);
  };
  await until('each in a row of its own', () => tops().every((top, n, all) => !n || top - all[n - 1] > 60));
  await ui.act({ cmd: 'resize', window: 1, width: 1120, height: 760 });
  tell('store=works');
  await until('the one there was', () => !!card('Journal'));
});

test('what an installed app may do is on its page, and is taken back after a question', async () => {
  tell('installed');
  await until('what is installed', () => !!card('Journal'));
  await ui.act({ cmd: 'clickId', id: card('Journal')!.id });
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

for (const read of [false, true])
  test(`one that changed while it was asked about is not installed${read ? ', also once the list says so' : ''}`, async () => {
    tell('store=works');
    tell('app:recipe-box');
    await until('its page', () => has('1.2.0') && button('Get')?.enabled === true);
    await click('Get');
    await until('what it asks for', () => !!button('Allow and Install'));
    await told('now=next');
    // What was asked is not about what the page shows by then, so it is asked no more.
    if (read) await told('look');
    else await click('Allow and Install');
    await until('that it changed', () =>
      has('This app changed while you were looking at it. Look again before you install it.')
    );
    assert.ok(has('Back') && has('1.3.0') && !has('1.2.0') && !button('Allow and Install'));
    assert.ok(button('Get')?.enabled && !button('Open'));
    // Not a word of it on another page, or once it is looked at again.
    tell('app:journal');
    await until(
      'another page',
      () => has('A private diary that stays on your computer.') && !starts('This app changed')
    );
    tell('app:recipe-box');
    await until('its page again', () => has('1.3.0') && button('Get')?.enabled === true);
    assert.ok(!starts('This app changed'));
    tell('store=works');
  });

test('with a command that can’t check what it installs, nothing is installed', async () => {
  tell('packaged=yes');
  tell('app:feed-reader');
  await until(
    'its page',
    () => has('Follow blogs and newsletters without an account.') && button('Get')?.enabled === true
  );
  await told('now=old command');
  await click('Get');
  await until('that a part is missing', () => has('Appliance needs to be installed again'));
  assert.ok(starts('Part of it is missing.') && !has('Allow and Install') && !button('Open'));
  tell('packaged=no');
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

test('one that is there already says what it asks for besides', async () => {
  tell('app:recipe-box');
  await until('its page', () => has('Keep recipes, scale them, and print a shopping list.') && !!button('Get'));
  await click('Get');
  await until('what it asks for', () => has('Recipe Box asks to'));
  await pressWords(OWN);
  await click('Allow and Install');
  await until('that it is there', () => has('Recipe Box can') && button('Open')?.enabled === true);
  // What was agreed to is allowed, and nothing else.
  assert.ok(has(NET) && has(OWN) && !has(FOLDER));
  tell('less=yes');
  tell('app:journal');
  await until('another page', () => has('Journal can'));
  tell('app:recipe-box');
  await until(
    'that it can be installed again',
    () => has('Recipe Box can') && button('Install Again')?.enabled === true
  );
  await click('Install Again');
  await until('what it asks for', () => has('Recipe Box also asks to'));
  // What it may do now stays in sight.
  assert.ok(has('Recipe Box can') && !!button('Allow and Install'));
  await click('Cancel');
  await until('no question', () => !has('Recipe Box also asks to'));
  // The same for another version is an update.
  tell('less=no');
  tell('store=next');
  await until('that it can be updated', () => button('Update')?.enabled === true);
  await click('Update');
  await until('what it asks for', () => has('Recipe Box also asks to'));
  assert.ok(!!button('Allow and Update') && !button('Allow and Install'));
  await click('Cancel');
  tell('store=works');
  await until('no question', () => !has('Recipe Box also asks to') && !button('Update'));
});

test('all of it fits in a narrow window', async () => {
  await ui.act({ cmd: 'resize', window: 1, width: 380, height: 760 });
  tell('less=yes');
  tell('browse');
  // That nobody vouches for a publisher is the end of the line, so none of that is cut off.
  await until('the list', () => has('R. Someone · Unknown publisher'));
  tell('app:journal');
  await until('its page', () => has('Journal can') && !!button('Install Again'));
  const fit = () => {
    for (const { kind, text, frame } of widgets().filter((w) => ['Button', 'Checkbox'].includes(w.kind)))
      assert.ok(
        frame[0] >= 0 && frame[0] + frame[2] <= 380,
        `${kind} “${text}”: ${frame[0]} to ${frame[0] + frame[2]}`
      );
  };
  fit();
  tell('app:feed-reader');
  await until('another page', () => has('Follow blogs and newsletters without an account.') && !!button('Get'));
  await click('Get');
  await until('what it asks for', () => has('Feed Reader asks to'));
  fit();
  // The question comes before the rest of the page.
  const top = (text: string) => widgets().find((w) => w.text === text)!.frame[1];
  const agree = button('Allow and Install')!.frame[1];
  assert.ok(top('Feed Reader') < agree && agree < top('About'));
  await click('Cancel');
});

test('the welcome is not above another note', async () => {
  tell('welcome=yes');
  tell('store=works');
  tell('browse');
  const welcomes = () => has('Welcome to Appliance');
  await until('the welcome', welcomes);
  for (const [store, says] of [
    ['old', 'The Catalogue can’t be checked now'],
    ['unreached', 'The Catalogue can’t be reached'],
  ]) {
    tell(`store=${store}`);
    await until(says, () => has(says));
    assert.ok(!welcomes(), store);
  }
  tell('welcome=no');
  tell('store=works');
});

test('the row of its list says that it failed, and opens it, also where that row is chosen already', async () => {
  const row = (name: string) => widgets().find((w) => w.a11yLabel === name);
  const choose = async (name: string) => {
    const { id } = row(name)!;
    for (const phase of ['down', 'up']) await ui.act({ cmd: 'pointer', id, phase });
  };
  /** On its page something fails, but not before one is back at the list. */
  const missed = async () => {
    await until('its page', () => has('Back') && !!button('Get'));
    await click('Get');
    await click('Back');
    await until('the list', () => !!card('Feed Reader'));
    tell('slow');
    await until('that it failed', () => !!row('Home, 1 failed'));
  };
  await ui.act({ cmd: 'resize', window: 1, width: 1120, height: 760 });
  await told('now=full');
  tell('browse');
  tell('app:feed-reader');
  await missed();
  // It is heard with the row, and not once more beside it.
  const tree = ui.command({ cmd: 'a11y' }) as unknown as string;
  assert.equal(tree.split('1 failed').length, 2);
  await choose('Home, 1 failed');
  await until('its page', () => has('Feed Reader wasn’t installed') && has('Back'));
  assert.ok(row('Home') && !row('Home, 1 failed'));
  // The row that is chosen does nothing without a mark.
  await choose('Home');
  await ui.settle();
  assert.ok(has('Back'));

  // By the keyboard it is gone to like any other, and the next key is still for the sidebar.
  await missed();
  await choose('Installed');
  await until('what is installed', () => !card('Feed Reader'));
  await press('ArrowUp');
  await until('its page', () => has('Feed Reader wasn’t installed') && has('Back'));
  await press('ArrowDown');
  await until('what is installed', () => !has('Back'));
  await told('now=works');
});

test('the sidebar of a narrow window says it too, also of what failed after it was closed', async () => {
  const row = (name: string) => widgets().find((w) => w.a11yLabel === name);
  /** A press beside it. */
  const close = async () => {
    const beside = widgets().filter(({ kind, frame }) => kind === 'Surface' && frame[2] === 380 && frame[3] === 760);
    await ui.act({ cmd: 'clickId', id: beside.at(-1)!.id });
    await until('that it is closed', () => !row('Installed'));
  };
  await ui.act({ cmd: 'resize', window: 1, width: 380, height: 760 });
  await told('now=full');
  tell('installed');
  tell('browse');
  tell('app:feed-reader');
  // The page on the way there has buttons of that name too.
  await until('its page', () => has('Back') && !!button('Get'));
  await click('Get');
  tell('installed');
  await until('what is installed', () => !button('Get'));
  await click('Show Sidebar');
  await until('the sidebar', () => !!row('Home'));
  await close();
  tell('slow');
  await ui.settle();
  await click('Show Sidebar');
  await until('that it failed', () => !!row('Home, 1 failed'));
  await close();
  tell('app:feed-reader');
  await until('its page', () => has('Feed Reader wasn’t installed'));
  await click('Show Sidebar');
  await until('that it was seen', () => !!row('Home'));
  await close();
  await told('now=works');
});

test('nothing went wrong unseen', () => assert.equal(ui.errors, 0));
