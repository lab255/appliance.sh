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
import { click, finish, focused, has, input, start, ui, until, widgets } from './driver.ts';

const page = new BroadcastChannel('shell-page');
interface Said {
  kept: unknown;
  told: Record<string, Note[]>;
  task: string;
  notes: Note[];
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
/** The panel's own button: a card has one that says the same. */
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
  };
  await comment();
  assert.equal(focused(), 'comments.text');
  await type('Half a comm');
  await close();
  await pause();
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
