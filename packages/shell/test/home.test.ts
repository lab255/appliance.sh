// The first page of the Catalogue: which apps are in which part of it, with
// none, one and five of them, and with a list that is old or can't be had.

import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { button, click, finish, fits, focused, has, start, ui, until, widgets } from './driver.ts';
import type { HomeCase } from './homes.ts';

const go = new BroadcastChannel('shell-go');
before(() => start(undefined, undefined, './home-app.ts'));
after(async () => {
  go.close();
  await finish();
});
const tell = async (what: string) => {
  const done = new Promise<void>((done) => (go.onmessage = ({ data }) => data === 'done' && done()));
  go.postMessage(what);
  await done;
  await ui.settle();
};
const wide = (width: number) => ui.act({ cmd: 'resize', window: 1, width, height: 760 });
const show = async (what: HomeCase, width = 1120) => {
  await wide(width);
  go.postMessage('browse');
  await tell(what);
};

/** What the page has, from the top: the parts and what says how it is, each with the apps that are in it. */
const PARTS = /^(home\.(yours|ours|more|every|build)|browse\.(welcome|offline|trouble|empty|none))$/;
const APPS =
  /^(?:home\.yours|home\.ours|browse)\.(openbook|notes-suite|recipe-box|feed-reader|photo-sorter|journal|garden-log)$/;
function page(): string[] {
  const tree = ui.command({ cmd: 'a11y' }) as unknown as string;
  const all: string[] = [];
  for (const [, id] of tree.slice(tree.indexOf('id="page.browse"')).matchAll(/ id="([^"]*)"/g)) {
    if (PARTS.test(id)) all.push(id);
    const app = APPS.exec(id)?.[1];
    if (app) all[all.length - 1] += ` ${app}`;
  }
  return all;
}
/** How the card is called by a screen reader. */
const called = (id: string) => {
  const tree = ui.command({ cmd: 'a11y' }) as unknown as string;
  return tree
    .split('\n')
    .find((line) => line.includes(` id="${id}"`))
    ?.match(/"([^"]*)"/)?.[1];
};
const there = (id: string) => (ui.command({ cmd: 'a11y' }) as unknown as string).includes(` id="${id}"`);
const chooses = () => there('browse.category');

test('with none, one and five apps, each is in the part that it belongs in, once', async () => {
  const holds: [HomeCase, string[]][] = [
    ['none', ['browse.empty']],
    ['one listed', ['home.ours openbook']],
    ['one other listed', ['home.more feed-reader']],
    ['one installed', ['home.yours openbook', 'home.more', 'home.every']],
    ['from files', ['home.yours garden-log journal', 'browse.empty']],
    ['five listed', ['home.yours openbook', 'home.ours notes-suite', 'home.more recipe-box feed-reader photo-sorter']],
    ['five of Appliance', ['home.ours notes-suite openbook', 'home.more journal recipe-box feed-reader']],
    [
      'five installed',
      ['home.yours garden-log openbook journal recipe-box', 'home.ours notes-suite', 'home.more photo-sorter'],
    ],
    ['not reached', ['home.yours openbook journal', 'browse.trouble']],
    [
      'old',
      [
        'home.yours openbook',
        'browse.offline',
        'home.ours notes-suite',
        'home.more recipe-box feed-reader photo-sorter',
      ],
    ],
  ];
  for (const [what, parts] of holds) {
    await show(what);
    assert.deepEqual(page(), parts, what);
    // The categories choose between apps to get, so not where there is one or none.
    const toGet = parts.find((part) => part.startsWith('home.more'))?.split(' ').length ?? 0;
    assert.equal(chooses(), toGet > 2, `categories with ${what}`);
    if (parts.includes('home.every')) assert.ok(has('You have every app in the Catalogue.'));
  }
});

test('when the list was read is said once, wherever there is one', async () => {
  const times = () => widgets().filter(({ text }) => /^Checked at /.test(text)).length;
  for (const width of [380, 1120])
    for (const what of ['one listed', 'one other listed', 'one installed', 'five listed', 'five installed'] as const) {
      await show(what, width);
      assert.equal(times(), 1, `${what}, ${width} wide`);
    }
  // An old one has its day in the note, and none is said to be empty.
  for (const what of ['old', 'none', 'not reached'] as const) {
    await show(what);
    assert.equal(times(), 0, what);
  }
});

test('a large card is as wide as the page if there is one, and half of it if there are two', async () => {
  const about = () => widgets().find((w) => w.text.startsWith('Keep notes, plans'))!.frame[2];
  const card = (name: string) => widgets().find((w) => w.a11yLabel?.startsWith(`${name}, By Appliance.`))!.frame[2];
  const end = () => widgets().find((w) => w.a11yLabel === 'Get started with apps of your own')!;
  await tell('workspace=no');
  await show('one listed', 1600);
  const page = Math.max(...widgets().flatMap((w) => (w.kind === 'Scroll' ? [w.frame[2]] : []))) - 40;
  assert.ok(end());
  assert.equal(card('OpenBook'), page);
  assert.ok(about() <= 520, `a line of it is ${about()} long`);
  await show('five of Appliance', 1600);
  for (const name of ['OpenBook', 'Notes Suite']) assert.ok(Math.abs(card(name) - (page - 12) / 2) < 1, name);
  await tell('workspace=yes');
});

test('until it is known what is here, nothing is offered as if it were not', async () => {
  await show('not known yet');
  await until('that it looks', () => has('Looking for apps…'));
  assert.deepEqual(page(), []);
});

test('those that are here are in two rows, or three below each other, and the rest is in Installed', async () => {
  for (const [width, count] of [
    [1300, 5],
    [1120, 4],
    [380, 3],
  ]) {
    await show('five installed', width);
    assert.equal(page()[0].split(' ').length - 1, count, `${width} wide`);
    assert.equal(there('home.yours.all'), count < 5, `${width} wide`);
  }
  // What failed is not left out, though it is the last of Installed.
  assert.ok(page()[0].startsWith('home.yours garden-log '));
  await click('All 5');
  await until('what is installed', () => !there('home.yours') && has('Garden Log'));
});

test('a card says how its app is, and has a button only if there is a page to open', async () => {
  await show('five installed', 1300);
  assert.deepEqual(
    ['openbook', 'journal', 'recipe-box', 'feed-reader', 'garden-log'].map((id) => called(`home.yours.${id}`)),
    [
      'OpenBook, running',
      'Journal, stopped',
      'Recipe Box, stopped, update available',
      'Feed Reader, works in the background',
      'Garden Log, failed',
    ]
  );
  assert.deepEqual(
    ['openbook', 'journal', 'recipe-box', 'feed-reader', 'garden-log'].map((id) => there(`home.yours.${id}.open`)),
    [true, true, true, false, true]
  );
  // To be seen as it is to be heard.
  for (const said of ['Running', 'Stopped', 'Failed', 'Works in the background', 'Update available'])
    assert.ok(has(said), said);
  // Also of one that would else be said to work in the background.
  await show('from files');
  assert.equal(called('home.yours.garden-log'), 'Garden Log, failed');
  assert.ok(!there('home.yours.garden-log.open') && has('Failed'));
  await show('five installed', 1300);
  // In one line where the card has the room.
  await wide(1120);
  await until('one line', () => has('Stopped · Update available') && !has('Update available'));
  await click('OpenBook, running');
  await until('its page', () => has('Back'));
});

test('a search or a category is of all apps, and gives the parts back at the end', async () => {
  await show('five listed');
  const parts = page();
  const search = widgets().find((w) => w.kind === 'TextInput')!;
  await ui.act({ cmd: 'type', id: search.id, text: 'plans' });
  await until('one that is here', () => page().join() === 'home.more openbook');
  assert.ok(called('browse.openbook')?.startsWith('OpenBook, By Appliance.') && there('browse.openbook.get'));
  await ui.act({ cmd: 'type', id: search.id, text: 'zzz' });
  await until('that there is none', () => page().join() === 'home.more,browse.none');
  await click('Show All Apps');
  await until('all of it again', () => page().join() === parts.join());

  /** What is pressed to choose this category. */
  const choice = (name: string) => widgets().findLast((w) => w.text === name)!.parent.surface!;
  const [writing, all] = [choice('Writing'), choice('All')];
  await ui.act({ cmd: 'clickId', id: writing });
  await until('those of it', () => page().join() === 'home.more notes-suite openbook');
  // It is the same control all the while, or who chose by the keyboard would have lost it.
  assert.deepEqual([choice('Writing'), choice('All')], [writing, all]);
  await ui.act({ cmd: 'clickId', id: all });
  await until('all of it once more', () => page().join() === parts.join());
  assert.deepEqual([choice('Writing'), choice('All')], [writing, all]);
});

test('a category that is no longer offered is no longer chosen, and what was typed stays', async () => {
  const choose = async (name: string) => {
    await ui.act({ cmd: 'clickId', id: widgets().findLast((w) => w.text === name)!.parent.surface! });
    await until(name, () => !page().some((part) => part.startsWith('home.ours')));
  };
  const search = () => widgets().find((w) => w.kind === 'TextInput')!;
  for (const [what, found] of [
    ['one category left', 'openbook recipe-box'],
    ['no Writing', 'recipe-box'],
  ] as const) {
    await show('old');
    await choose('Writing');
    await tell(`again: ${what}`);
    await until('the parts again', () => page().join().includes('home.more recipe-box feed-reader photo-sorter'));
    assert.equal(page()[0], 'home.yours openbook', what);
    assert.equal(chooses(), what === 'no Writing', what);

    await show('old');
    await choose('Writing');
    await ui.act({ cmd: 'type', id: search().id, text: 'and' });
    await until('one of Writing', () => page().join() === 'browse.offline,home.more openbook');
    await tell(`again: ${what}`);
    // Of all apps, and no longer only of Writing.
    await until('what was typed is searched for', () => page().join() === `home.more ${found}`);
    assert.equal(search().text, 'and', what);
  }
  // One that is still offered stays.
  await show('old');
  await choose('Writing');
  await tell('again: five listed');
  assert.deepEqual(page(), ['home.more notes-suite openbook']);
});

test('a card has the keyboard also after the window got another size, or the list was read again', async () => {
  await show('five installed');
  const card = 'home.yours.journal';
  await tell('focus: journal');
  for (const width of [380, 1120]) {
    await wide(width);
    await until(`it has it at ${width}`, () => focused() === card);
  }
  await tell('again: old');
  assert.equal(focused(), card);
  // A search takes the card away. When it is back, it leaves the keyboard where that is by then.
  const search = widgets().find((w) => w.kind === 'TextInput')!;
  await ui.act({ cmd: 'type', id: search.id, text: 'feed' });
  await until('what was found', () => page().join().includes('home.more feed-reader'));
  await tell('all');
  await until('the card again', () => there(card));
  assert.notEqual(focused(), card);
});

test('who only uses apps can find out how to make some, unless something was searched for', async () => {
  await tell('workspace=no');
  for (const what of ['none', 'one installed', 'five listed', 'not reached'] as const) {
    await show(what);
    assert.equal(page().at(-1), 'home.build', what);
  }
  await show('five listed');
  await ui.act({ cmd: 'type', id: widgets().find((w) => w.kind === 'TextInput')!.id, text: 'feed' });
  await until('what was found', () => page().join() === 'home.more feed-reader');
  await show('five listed');
  await ui.act({ cmd: 'clickId', id: button('Get Started')!.id });
  await until('how to', () => !!button('Turn On the Workspace'));
  await tell('workspace=yes');
  await show('none');
  assert.deepEqual(page(), ['browse.empty']);
});

test('nothing can be got from an old list, however large it is shown', async () => {
  const get = () => widgets().find((w) => w.a11yLabel === 'Get: Notes Suite')!.enabled;
  await show('old');
  assert.equal(get(), false);
  await show('five listed');
  assert.equal(get(), true);
});

test('all of it fits in a narrow window', async () => {
  await tell('workspace=no');
  for (const what of ['none', 'one listed', 'one installed', 'five listed', 'five installed', 'old'] as const) {
    await show(what, 380);
    fits(760);
    const sticksOut = widgets().filter((w) => w.kind !== 'Shape' && w.frame[2] > 380);
    assert.deepEqual(sticksOut, [], what);
    // A name that is cut short says nothing.
    for (const { text, frame } of widgets().filter((w) => w.kind === 'Button' && w.text))
      assert.ok(frame[2] >= 40, `“${text}” is ${frame[2]} wide with ${what}`);
  }
  await tell('workspace=yes');
});

test('nothing went wrong unseen', () => assert.equal(ui.errors, 0));

test('the switch for comments is above every page, at one place, and says whether it is on', async () => {
  const it = () => widgets().find((w) => w.kind === 'Switch' && w.a11yLabel === 'Comment')!;
  for (const width of [1120, 380]) {
    await show('one installed', width);
    const { frame } = it();
    assert.equal(it().checked, false);
    await click('Comment');
    assert.equal(it().checked, true);
    for (const place of ['installed', 'settings', 'app:openbook', 'browse']) {
      go.postMessage(place);
      await until(place, () => there(`page.${place.split(':')[0]}`));
      assert.deepEqual([it().frame, it().checked], [frame, true], place);
    }
    // A press comments on the button, and does not open the app.
    await click('Open');
    await until('a place to write', () => has('What should change in Appliance?'));
    assert.ok(there('page.browse'));
    await click('Close');
    assert.equal(it().checked, true);
    await click('Done');
    assert.equal(it().checked, false);
    // The word is a part of it.
    const word = widgets().find((w) => w.kind === 'Label' && w.text === 'Comment')!.parent.surface!;
    for (const on of [true, false]) {
      await ui.act({ cmd: 'clickId', id: word });
      await ui.settle();
      assert.equal(it().checked, on);
    }
  }
  await wide(1120);
});

test('turning it on moves nothing on any page, an app’s own among them', async () => {
  // By id, as one that is drawn anew would be another.
  const places = () =>
    new Map(widgets().map(({ id, kind, text, a11yLabel, frame }) => [id, `${kind} ${text || a11yLabel}: ${frame}`]));
  for (const width of [1120, 700, 380]) {
    await show('five installed', width);
    for (const place of ['open:openbook', 'browse', 'installed', 'settings', 'app:openbook']) {
      go.postMessage(place);
      const own = place.startsWith('open:');
      // The tip comes with the first app that is opened, so it is there from then on.
      const web = () => widgets().some(({ kind }) => /web/i.test(kind));
      await until(place, () => (own ? web() && there('comments.how.close') : there(`page.${place.split(':')[0]}`)));
      await ui.settle();
      const before = places();
      await click('Comment');
      assert.equal(has(`Choose what to comment on${own ? ', outside the app’s own page' : ''}`), true, place);
      const after = places();
      for (const [id, is] of before) {
        // An app's name gives way to the line beside it.
        if (own && is.startsWith('Label OpenBook')) continue;
        assert.equal(after.get(id), is, `${place} ${width}`);
      }
      await click('Comment');
    }
  }
  await wide(1120);
});
