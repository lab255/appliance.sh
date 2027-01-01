// Comments on the page of an installed app are typed in Appliance's own box.

import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import {
  addBlock,
  addNote,
  boardJson,
  claimNote,
  newBoard,
  parseBoard,
  removeItem,
  writer,
  type Note,
} from '../src/model.ts';
import { systemOf } from '../src/tokens.ts';
import { button, click, finish, focused, has, input, says, start, ui, until, widgets } from './driver.ts';

const page = new BroadcastChannel('shell-page');
interface Said {
  kept: unknown;
  told: Record<string, Note[]>;
  task: string;
  notes: Note[];
  /** What the first card is by now. */
  card: string;
  can: string[][];
}
/** The page in the card does this. */
const does = (what: object) =>
  new Promise<Said>((resolve, reject) => {
    setTimeout(() => reject(new Error(`no answer to ${JSON.stringify(what)}`)), 10_000).unref();
    page.onmessage = ({ data }) => resolve(data as Said);
    page.postMessage(what);
  });
const point = async (element = 'main > p') => (await does({ point: element })).kept;
const asks = () => has('What should change?') || has('What should change in Appliance?');
const type = async (text: string) => {
  await until('the box', asks);
  const area = widgets().find((w) => w.kind === 'TextArea')!;
  await ui.act({ cmd: 'type', id: area.id, text });
};
/** Of the panel, or of what a card says: the card has a button that says the same. */
const closePanel = () => ui.act({ cmd: 'clickId', id: widgets().find((w) => w.a11yLabel === 'Close')!.id });
const close = async () => {
  await until('the box', asks);
  await closePanel();
  await until('it is closed', () => !asks());
};
const pause = () => new Promise((r) => setTimeout(r, 2100));

before(() => start(undefined, undefined, './page-app.ts'));
after(async () => {
  page.close();
  await finish();
});

test('the page points, and the person writes in Appliance’s box', async () => {
  await until('the projects', () => has('Tide Clock'));
  await does({ go: 'appliance:tide-clock' });
  await until('its board', () => has('Load Journal'));
  await click('Load Journal');
  await click('Load Site');
  await until('both pages', () => widgets().filter((w) => w.kind === 'WebView').length === 2);
  // Larger is the page itself, not only the card around it.
  const tall = () => widgets().flatMap((w) => (w.kind === 'WebView' ? [w.frame[3]] : []));
  assert.deepEqual(tall(), [264, 264]);
  assert.ok(
    has('Previews of different projects share their cookies. An agent in one project can read and change another’s.')
  );
  await click('Hide Terminal');
  for (const card of [0, 1]) {
    await ui.act({ cmd: 'clickId', id: widgets().filter((w) => says(w.text, 'Enlarge'))[card].id });
    await until('one page, larger', () => tall().length === 1);
    assert.ok(tall()[0] > 400, `it is ${tall()[0]} high`);
    await click('Shrink');
    await until('both pages again', () => tall().length === 2);
    assert.deepEqual(tall(), [264, 264]);
  }
  await click('Show Terminal');
  // A part that is empty is not so without a word, for as long as that document is there.
  const site = widgets().filter((w) => w.kind === 'WebView')[1].id;
  const follow = (url: string, newWindow = false) =>
    ui.command({ cmd: 'follow', id: site, url, newWindow }) as unknown as boolean;
  const ids = () => widgets().flatMap((w) => (w.kind === 'WebView' ? [w.id] : []));
  const same = ids();
  const empty = 'A part of this page is empty. It comes from localhost:5174, and a card shows only its own server.';
  const framed = (...framed: [string, string | null][]) => does({ framed });
  await framed(['/start?a=1', null], ['/start?a=1', 'localhost:5174']);
  assert.ok(!has(empty), 'it is not there yet');
  assert.equal(follow('http://[::1]:5173/start?a=1#top'), true);
  await until('that it is said', () => has(empty));
  assert.deepEqual([ids(), tall()], [same, [264, 264]], 'the page is not loaded again for it');
  await framed(['/basket', null]);
  assert.ok(has(empty), 'the next one is not there yet');
  assert.equal(follow('http://[::1]:5173/basket'), true);
  await until('another page', () => !has(empty));
  await framed(['/start?a=1', 'localhost:5174']);
  await ui.settle();
  assert.ok(!has(empty), 'a late word of the one before');
  await framed(['/basket', 'localhost:5174']);
  await until('that it is said of this one', () => has(empty));
  await framed(['/basket', null]);
  await until('it is loaded again', () => !has(empty));
  await framed(['/basket', 'localhost:5174']);
  await until('that it is said', () => has(empty));
  await closePanel();
  await until('it is closed', () => !has(empty));
  // Nor does a link or a script of it lead to another project or app in the card, or to the web.
  const web = 'https://example.com/';
  const linux = systemOf(navigator.platform) === 'linux';
  if (linux) {
    // There a page may go on to the web, as what it has in a frame is asked about in the same way.
    await framed(['/basket', 'localhost:5174']);
    await until('that it is said', () => has(empty));
    for (const path of ['another', 'basket']) {
      assert.equal(follow(web + path), true);
      await until('the page of the web, of which it is not so', () => !has(empty));
      assert.equal(follow('http://[::1]:5173/basket'), true);
      await until('the same page again', () => has(empty));
    }
    await closePanel();
    await until('it is closed', () => !has(empty));
  }
  const others = ['http://[::1]:5174/', 'http://127.0.0.1:5173/', 'http://localhost:43103/'];
  for (const url of linux ? others : [...others, web]) {
    assert.equal(follow(url), false, url);
    await until('that it is said', () => has('This page leads to another address'));
    assert.equal(follow(url, true), false, `${url}, in a new window`);
    await ui.settle();
    assert.equal(tall().length, 2, 'the page stays');
    await closePanel();
    await until('it is gone', () => !has('This page leads to another address'));
  }
  // Nor does a page have one of them in a frame, however deep it is.
  const frame = (url: string) => ui.command({ cmd: 'follow', id: site, url, frame: true }) as unknown as boolean;
  const part = 'A part of this page is empty. It comes from 127.0.0.1:5173, another server on this computer.';
  assert.equal(frame('http://[::1]:5173/own'), true);
  assert.equal(frame(web), true);
  assert.equal(frame('http://127.0.0.1:5173/'), false);
  await until('that it is said', () => has(part));
  assert.equal(tall().length, 2, 'the page stays');
  await closePanel();
  await until('it is closed', () => !has(part));
  const { can } = await does({});
  assert.deepEqual(can, [
    ['journal', 'point', 'watch'],
    ['site', 'add', 'watch'],
  ]);
  assert.equal(await point(), true);
  await type('Larger');
  assert.ok(has('The page in “Journal”') && has('On /, at main > p'));
  assert.equal(await point('main > h1'), false, 'one that is open stays');
  await click('Add Comment');
  await until('it is kept', () => !asks());
  const { notes, told } = await does({});
  assert.deepEqual(notes.at(-1), {
    id: 'note',
    on: 'app.journal',
    spot: { page: '/', element: 'main > p', shows: '' },
    text: 'Larger',
  });
  // The page hears where it is, and not what was written.
  assert.deepEqual(told.journal, [{ ...notes.at(-1), text: '' }]);
});

test('the page’s box does not take the keyboard, nor what was begun in another box', async () => {
  const area = () => widgets().find((w) => w.kind === 'TextArea')!;
  const comment = async () => {
    await click('Comment');
    await click('Stop');
    await until('a box of ours', asks);
    // A press after this one is used as ever.
    await click('Comment');
  };
  await comment();
  assert.equal(focused(), 'comments.text');
  await type('Half a comm');
  await close();
  await pause();
  const customize = () => button('Customize')!.enabled;
  await does({ review: true });
  await until('nothing else is to be had', () => !customize());
  assert.equal(await point(), false, 'nor does it open one behind what is to be read');
  await does({ review: false });
  await until('the board again', customize);
  // The button of the list has it, once a person closes that.
  await click('All Comments (2)');
  await until('the list', () => has('May be written by the page'));
  assert.equal(await point(), false, 'nor does it close the list');
  await closePanel();
  await until('the button has it', () => focused() === 'comments.list');
  // And something is being typed in the terminal.
  await ui.act({ cmd: 'type', id: input().id, text: 'ls' });
  assert.equal(await point(), true);
  await until('the box', asks);
  assert.equal(focused(), 'comments.list');
  assert.equal(input().text, 'ls');
  assert.equal(area().text, '');
  await type('Of the page');
  await close();
  await comment();
  assert.equal(area().text, 'Half a comm');
  await type('');
  await close();
});

test('what is written stays with the person when the card has gone or shows another app', async () => {
  await pause();
  assert.equal(await point(), true);
  await type('Mine');
  assert.equal((await does({ elsewhere: 'app:other' })).kept, true);
  await click('Add Comment');
  await until('why', () => widgets().some((w) => w.text?.startsWith('The card shows something else now')));
  assert.equal(widgets().find((w) => w.kind === 'TextArea')!.text, 'Mine');
  assert.ok((await does({})).notes.every((n) => n.text !== 'Mine'));
  await type('');
  await close();
  await does({ source: 'app:journal' });
  await click('Load Journal');
});

test('only the comment that is shown can be claimed', () => {
  const read = (text: string) => {
    const board = newBoard('Tide Clock');
    addBlock(board, 'Journal', 'preview', 'app:journal');
    addNote(board, 'block.journal', text, { page: '/', element: 'p', shows: '' });
    return parseBoard(boardJson(board));
  };
  const [first, other] = [read('First'), read('Different')];
  claimNote(other, first.notes[0]);
  assert.deepEqual(other.notes.map(writer), ['unknown']);
  claimNote(first, structuredClone(first.notes[0]));
  assert.deepEqual(first.notes.map(writer), ['person']);
});

test('nobody can say who wrote one from before, whatever its card shows by now', () => {
  const board = newBoard('Tide Clock');
  const id = addBlock(board, 'Journal', 'preview', 'app:journal');
  const spot = { page: '/', element: 'p#old', shows: '<p>Old' };
  addNote(board, `block.${id}`, 'On its page', spot);
  addNote(board, `block.${id}`, 'On the card');
  const read = parseBoard(boardJson(board));
  assert.deepEqual(read.notes.map(writer), ['unknown', 'person']);
  read.blocks[0].source = 'http://localhost:5173/';
  const again = parseBoard(boardJson(read));
  assert.deepEqual(again.notes.map(writer), ['unknown', 'person']);
  removeItem(again, id);
  assert.deepEqual(again.notes, []);
});

test('one from before, on such a page, is sent only once a person says it is theirs', async () => {
  assert.equal((await does({ add: 'Smaller' })).kept, true);
  // The card shows something else now, and nothing of who wrote it has changed.
  assert.equal((await does({ source: 'http://localhost:1/' })).kept, true);
  await does({ source: 'app:journal' });
  await until('three comments', () => has('All Comments (3)'));
  await click('All Comments (3)');
  await until('the list', () => has('Send All 2'));
  assert.ok(has('May be written by the page') && has('Written by the page'));
  assert.ok(widgets().some((w) => w.text?.startsWith('1 comment may be written by the page. It isn’t sent')));
  await click('Send All 2');
  await until('it was sent', () => has('bb has your comments'));
  const { task } = await does({});
  assert.ok(task.includes('> Larger') && task.includes('> Smaller') && !task.includes('From before'));
  assert.match(task, /Element, given by the page: `main > p`\n(?!- It was)/);
  assert.match(task, /- Written by the page, or on it\n\n> Smaller/);
  await click('I wrote this: From before');
  await until('it is theirs', () => has('Send All 3') || !has('May be written by the page'));
  const { notes } = await does({});
  assert.deepEqual(
    notes.find((n) => n.id === 'old'),
    { id: 'old', on: 'app.journal', text: 'From before' }
  );
  await closePanel();
});

test('a page that keeps asking for the box is not answered for ever', async () => {
  await click('Load Journal');
  await until('the page', () => widgets().filter((w) => w.kind === 'WebView').length === 2);
  for (let n = 1; n <= 3; n++) {
    await pause();
    assert.equal(await point(), true, `time ${n}`);
    await close();
    assert.equal(await point(), false, 'not at once again');
  }
  await pause();
  assert.equal(await point(), false);
  assert.ok(!asks());
  // A person has the card load it again.
  await click('Close Journal');
  await click('Load Journal');
  await until('the page', () => widgets().filter((w) => w.kind === 'WebView').length === 2);
  assert.equal(await point(), true);
  await close();
});

test('nothing went wrong unseen', () => assert.equal(ui.errors, 0));

test('a page has no comment on its card once another window took that away', async () => {
  const { notes } = await does({});
  const after = await does({ without: 'site' });
  assert.equal(after.kept, false);
  assert.deepEqual(after.notes, notes);
});

const title = () => widgets().find((w) => w.kind === 'TextInput' && w.a11yLabel === 'Title')!;
const typeTitle = (text: string) => ui.act({ cmd: 'type', id: title().id, text });
const details = async (card: string) => {
  await until('its cards', () => has(`Edit ${card}`));
  await click(`Edit ${card}`);
  await until('its details', () => has('Edit Card'));
};
const edit = async (text: string) => {
  await click('Customize');
  await details('Journal');
  await typeTitle(text);
};

test('the details of a card stay as they are typed, and are saved only on the card that was shown', async () => {
  await edit('Diary');
  // A comment from a page changes the board.
  assert.equal((await does({ add: 'On this site' })).kept, true);
  await ui.settle();
  assert.equal(title().text, 'Diary');
  await does({ elsewhere: 'app:other' });
  await click('Save');
  await until('why', () => widgets().some((w) => w.text?.startsWith('It was changed in another window')));
  assert.equal(title().text, 'Diary');
  assert.equal((await does({})).card, 'Journal app:other');
  await click('Cancel');
  await until('its cards', () => has('Edit Journal'));
  await click('Customize');
  // Now it is about the one that is there.
  await edit('Diary');
  await click('Save');
  await until('it is saved', () => has('Edit Diary'));
  assert.equal((await does({})).card, 'Diary app:other');
  await click('Customize');
});

test('a save that ends late closes only what it was about, and not once more was typed', async () => {
  await click('Customize');
  await details('Diary');
  await typeTitle('First');
  await does({ hold: true });
  await click('Save');
  await click('Cancel');
  await details('Site');
  await typeTitle('Second');
  await does({ hold: false });
  await until('the first is saved', () => has('First'));
  assert.equal((await does({})).card, 'First app:other');
  assert.equal(title().text, 'Second');
  // Typed on in the same one.
  await does({ hold: true });
  await click('Save');
  await click('Save');
  await typeTitle('Second one');
  await does({ hold: false });
  await until('that is saved too', () => has('Second'));
  // By then all that waited has had its turn.
  await does({ add: 'After it' });
  await ui.settle();
  assert.equal(title().text, 'Second one');
  assert.ok(!widgets().some((w) => w.text?.startsWith('It was changed in another window')));
  await click('Save');
  await until('and what was typed since', () => has('Edit Second one'));
  // A card that is added late leaves the one that is open.
  await does({ hold: true });
  await click('Add');
  await details('First');
  await typeTitle('Third');
  await does({ hold: false });
  await does({ add: 'After it' });
  await ui.settle();
  assert.equal(title().text, 'Third');
  await click('Cancel');
  await click('Customize');
});

test('nothing went wrong unseen', () => assert.equal(ui.errors, 0));
