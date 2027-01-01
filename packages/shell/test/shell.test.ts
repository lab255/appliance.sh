// Building something, from the first appliance to an agent's new board.

import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import {
  around,
  click,
  COMMAND,
  finish,
  has,
  home,
  input,
  log,
  press,
  run,
  start,
  ui,
  until,
  widgets,
} from './driver.ts';

before(() => start());
after(finish);

test('build something: a new appliance first, then everything inside it', async () => {
  await until('the page for a first project', () => has('Create Project'));
  await ui.act({ cmd: 'type', id: input().id, text: 'Tide Clock' });
  await click('Create Project');
  await until('its empty board', () => has('Build This Board'));
  assert.equal(ui.command({ cmd: 'dump' }).windows[0].title, 'Tide Clock');

  await run('touch made-inside; basename "$PWD"');
  await until('the command ran inside it', () => log().includes('\ntide-clock\n'));
  await readFile(join(home, '.appliance/vm/appliance/workspace/appliances/tide-clock/made-inside'));
});

test('a command becomes a button, a button runs in the shell', async () => {
  await run('echo pinned $((6 * 7))');
  await until('its output', () => log().includes('pinned 42'));
  await click('Pin to Toolbar');
  await until('the button', () => has('Echo'));
  const board = async () => JSON.parse(await readFile(join(home, '.appliance/shell/tide-clock.json'), 'utf8'));
  assert.deepEqual((await board()).toolbar, [{ id: 'echo', title: 'Echo', run: 'echo pinned $((6 * 7))' }]);
  await click('Echo');
  await until('it ran again', () => log().split('\npinned 42').length === 3);
});

test('a block asks for its command, then runs it and says how it went', async () => {
  await click('Add Cards');
  const add = () => widgets().filter((w) => w.kind === 'Button' && w.text === 'Add');
  await until('the panel', () => add().length === 4);
  await ui.act({ cmd: 'clickId', id: add()[0].id });
  await until('its settings', () => has('Edit Card'));
  await click('Save');
  assert.ok(has('Enter the command to run.'));
  await ui.act({ cmd: 'type', id: input(2).id, text: 'echo checked; exit 3' });
  await click('Save');
  await until('the panel again', () => widgets().some((w) => w.kind === 'Button' && w.text === 'Done'));
  await click('Done');
  await click('Run');
  await until('how it went', () => has('Failed · exit 3') && log().includes('checked'));
});

test('with Comment on, what a card says is under what is pressed, and the card is as high as before', async () => {
  const output = () => widgets().find((w) => w.kind === 'LogView' && w.text.includes('checked'))!;
  const card = () => widgets().find((w) => w.id === output().parent.surface)!;
  const over = () =>
    widgets().filter(
      (w) => w.kind === 'Surface' && w.parent.surface === card().id && `${w.frame}` === `${output().frame}`
    );
  const before = [card().frame, output().frame];
  assert.equal(over().length, 0);
  await click('Comment');
  await until('it waits for a press', () => has('Choose what to comment on'));
  assert.deepEqual([card().frame, output().frame], before);
  assert.equal(over().length, 1);
  await click('Comment');
  await until('it can be selected again', () => over().length === 0);
  assert.deepEqual([card().frame, output().frame], before);
});

test('a cleared terminal is empty, and has what comes next once', async () => {
  await press({ Character: 'k' }, COMMAND);
  await until('it is empty', () => !log().includes('pinned 42'));
  assert.ok(log().includes('checked'), 'what a card printed stays');
  await run('echo and $((40 + 1))');
  await until('what comes next', () => log().split('\nand 41').length === 2);
  await run('echo pinned $((6 * 7))');
  await until('its output', () => log().includes('pinned 42'));
});

test('comment on a part, have an agent answer, and choose whether to use what it made', async () => {
  const file = join(home, '.appliance/shell/tide-clock.json');
  const board = async () => JSON.parse(await readFile(file, 'utf8'));
  const ran = log().split('\npinned 42').length;
  await click('Comment');
  await until('it waits for a press', () => has('Choose what to comment on'));
  await click('Echo');
  await until('a comment on the button, not a run of it', () => has('Button “Echo”'));
  assert.equal(log().split('\npinned 42').length, ran);
  const area = widgets().find((w) => w.kind === 'TextArea')!;
  await ui.act({ cmd: 'type', id: area.id, text: 'Call it Answer' });
  // Pressed while the panel closes, a button that is drawn anew would do nothing.
  const all = () => widgets().find((w) => w.a11yLabel?.startsWith('All '))!.id;
  const before = all();
  // Return alone is a new line, and Command with Return adds the comment.
  await press('Enter');
  await ui.settle();
  assert.ok(
    widgets().some((w) => w.kind === 'TextArea'),
    'still being written'
  );
  await press('Enter', COMMAND);
  await until('its count', () => has('All Comments (1)'));
  assert.equal(all(), before);
  await click('Comment');
  assert.deepEqual((await board()).notes, [{ id: 'note', on: 'run.echo', text: 'Call it Answer' }]);

  await click('All Comments (1)');
  await click('Send');
  await until('why not', () => has('Claude Code did not finish: claude-code is not connected'));

  await click('Agents…');
  await until('the agents', () => has('Not connected'));
  await click('Add API Key');
  const key = widgets().find((w) => w.kind === 'SecureInput')!;
  await ui.act({ cmd: 'type', id: key.id, text: 'sk-secret' });
  await click('Save');
  await until('it is connected', () => has('Connected with an API key'));
  assert.equal(await readFile(join(home, 'keys/claude-code'), 'utf8'), 'sk-secret');

  await click('Done');
  await until('the board', () => has('All Comments (1)'));
  await click('All Comments (1)');
  await click('Send');
  await until(
    'the changes',
    () => has('Rename button “Echo” to “Answer”') && has('Change button “Answer” to: echo 42')
  );
  assert.ok(!log().includes('sk-secret'));
  assert.equal((await board()).toolbar[0].title, 'Echo', 'not used yet');
  await click('Use This Board');
  await until('the new button, and no comments', () => has('Answer') && has('All Comments'));
  assert.equal((await board()).notes, undefined);
  await click('Answer');
  await until('buttons work', () => log().includes('\n42\n'));
});

test('a long list of comments scrolls inside the window, however small', async () => {
  await click('Comment');
  await until('it waits for a press', () => has('Choose what to comment on'));
  for (let n = 1; n <= 6; n++) {
    await click('Answer');
    await until('a comment on the button', () => has('Button “Answer”'));
    await ui.act({ cmd: 'type', id: widgets().find((w) => w.kind === 'TextArea')!.id, text: `Thought ${n}` });
    await press('Enter', COMMAND);
    // The count is there a little before the comment closes.
    await until('its count', () => has(`All Comments (${n})`) && !widgets().some((w) => w.kind === 'TextArea'));
  }
  await click('Comment');
  await click('All Comments (6)');
  for (const [width, height] of [
    [1120, 760],
    [1120, 520],
    [380, 760],
    [380, 560],
    [380, 300],
  ]) {
    await ui.act({ cmd: 'resize', window: 1, width, height });
    const [top, bottom] = around('Close');
    assert.ok(top >= 0 && bottom <= height, `from ${top} to ${bottom} in a window ${width} by ${height}`);
    assert.deepEqual(around('Send All 6'), [top, bottom], 'what sends them is in it too');
    const [from, to] = around('Resolve: Thought 1');
    assert.ok(from > top && to < bottom && to - from > 56, `the comments are from ${from} to ${to} of it`);
  }
  await ui.act({ cmd: 'resize', window: 1, width: 1120, height: 760 });
  await click('Close');
});

test('nothing went wrong unseen', () => assert.equal(ui.errors, 0));
