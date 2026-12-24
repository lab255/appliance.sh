import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  addAction,
  addBlock,
  addNote,
  boardJson,
  isWebUrl,
  newBoard,
  parseBoard,
  removeItem,
  shiftItem,
  titleFor,
} from '../src/model.ts';
import { changes, partAt } from '../src/feedback.ts';
import { Framer, Plain, Transcript, type Piece } from '../src/output.ts';

test('a board survives its file', () => {
  const board = newBoard('Shop');
  addAction(board, 'Deploy', 'make deploy');
  board.toolbar[0].confirm = true;
  addBlock(board, 'Tests', 'command', 'npm test');
  addBlock(board, 'Server', 'service', 'npm run dev');
  addBlock(board, 'Site', 'preview', 'http://localhost:3000');
  addBlock(board, 'Notes', 'note', 'hi');
  addNote(board, 'run.deploy', 'Ask twice\nor three times');
  assert.deepEqual(parseBoard(boardJson(board)), board);
  board.isolation = 'vm';
  assert.deepEqual(parseBoard(boardJson(board)), board);
});

test('a board that would be lost or misread is refused', () => {
  const button = '{"id":"a","title":"A","run":"x"}';
  const bad = [
    '[]',
    '{"version":2,"name":"x"}',
    '{"version":1}',
    '{"version":1,"name":"x","theme":"y"}',
    '{"version":1,"name":"x","isolation":"none"}',
    '{"version":1,"name":"x","toolbar":{}}',
    '{"version":1,"name":"x","toolbar":[{"id":"a","title":"A","run":"x","on":"open"}]}',
    '{"version":1,"name":"x","toolbar":[{"id":"a","title":"A","run":"x","confirm":"no"}]}',
    '{"version":1,"name":"x","blocks":[null]}',
    '{"version":1,"name":"x","blocks":[{"id":"a","title":"A","kind":"toString"}]}',
    '{"version":1,"name":"x","blocks":[{"id":"a","title":"A","kind":"command","run":"x","auto":true}]}',
    '{"version":1,"name":"x","blocks":[{"id":"a","title":"A","kind":"preview","url":"file:///etc/passwd"}]}',
    `{"version":1,"name":"x","toolbar":[${button}],"blocks":[{"id":"a","title":"A","kind":"note","text":""}]}`,
  ];
  for (const json of bad) assert.throws(() => parseBoard(json), json);
});

test('ids stay unique and items move within their own list', () => {
  const board = newBoard('x');
  assert.equal(addAction(board, 'Build!', 'a'), 'build');
  assert.equal(addBlock(board, 'Build', 'note', ''), 'build-2');
  assert.equal(addAction(board, '构建', 'b'), 'item');
  shiftItem(board, 'item', -1);
  shiftItem(board, 'item', -1);
  assert.deepEqual(
    board.toolbar.map((a) => a.id),
    ['item', 'build']
  );
  removeItem(board, 'item');
  assert.equal(board.toolbar.length, 1);
});

test('a press finds its part, and notes go with it', () => {
  assert.equal(partAt(['block.tests.run', 'block.tests', 'board']), 'block.tests');
  assert.equal(partAt(['run.dev', 'toolbar']), 'run.dev');
  assert.equal(partAt(['shell.pin', 'shell']), 'shell');
  assert.equal(partAt(['new.name']), null);
  const board = newBoard('x');
  addNote(board, `run.${addAction(board, 'Dev', 'a')}`, 'one');
  addNote(board, 'board', 'two');
  removeItem(board, 'dev');
  assert.deepEqual(
    board.notes.map((n) => n.text),
    ['two']
  );
});

test('every change to what runs is listed', () => {
  const before = newBoard('x');
  addAction(before, 'Dev', 'dev');
  addAction(before, 'Drop', 'drop');
  before.toolbar[1].confirm = true;
  addBlock(before, 'Tests', 'command', 'test');
  assert.deepEqual(changes(before, structuredClone(before)), []);
  const after = structuredClone(before);
  after.toolbar.reverse();
  delete after.toolbar[0].confirm;
  after.blocks[0].kind = 'service';
  addBlock(after, 'Site', 'preview', 'http://localhost:1');
  assert.deepEqual(changes(before, after), [
    'Change button “Drop” to: drop',
    'Reorder the buttons',
    'Change card “Tests” to: service, run test',
    'Add card “Site”: preview, url http://localhost:1',
  ]);
});

test('titles and addresses', () => {
  assert.equal(titleFor('pnpm run build --watch'), 'Build');
  assert.equal(titleFor('./scripts/seed.sh now'), 'Seed.sh');
  assert.equal(titleFor('cd .. && git status'), 'Status');
  assert.equal(titleFor('cd src'), 'Cd');
  assert.ok(isWebUrl('http://localhost:3000/a'));
  for (const url of ['', 'http://', 'javascript:alert(1)', 'http:// x']) assert.ok(!isWebUrl(url), url);
});

test('plain text comes out the same however it is split', () => {
  const raw = 'a\x1b[1;32mgreen\x1b[0m é\r\nb\x1b]0;title\x07c\rd\x1b]8;;x\x1b\\e';
  for (let size = 1; size <= raw.length; size++) {
    const plain = new Plain();
    let out = '';
    for (let i = 0; i < raw.length; i += size) out += plain.push(raw.slice(i, i + size));
    assert.equal(out, 'agreen é\nbc\nde', `pieces of ${size}`);
  }
});

test('prompts are found however they are split, and only ours', () => {
  const raw = 'hi\x1enot:0:x\x1e\x1eT1:3:/tmp/a:b\x1emore';
  for (let size = 1; size <= raw.length; size++) {
    const framer = new Framer('T1');
    const pieces: Piece[] = [];
    for (let i = 0; i < raw.length; i += size) pieces.push(...framer.push(raw.slice(i, i + size)));
    const text = pieces.map((p) => ('text' in p ? p.text : '')).join('');
    assert.equal(text, 'hi\x1enot:0:x\x1emore', `pieces of ${size}`);
    assert.deepEqual(
      pieces.filter((p) => 'code' in p),
      [{ code: 3, folder: '/tmp/a:b' }]
    );
  }
});

test('a transcript keeps the newest and fills each new view', () => {
  const transcript = new Transcript();
  for (let n = 0; n < 60_000; n++) transcript.write(`line number ${n}\n`);
  assert.ok(transcript.text.length <= 512 * 1024);
  assert.ok(transcript.text.startsWith('line') && transcript.text.endsWith('59999\n'));
  transcript.clear();
  transcript.write('before ');
  let [first, second] = ['', ''];
  const leave = transcript.attach((text) => (first += text));
  leave();
  transcript.attach((text) => (second += text));
  transcript.write('after');
  assert.deepEqual([first, second], ['before ', 'before after']);
});
