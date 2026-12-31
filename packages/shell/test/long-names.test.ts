// Who made something, and what it may do, is asked with its name. However long
// that is, all of the question is there to read, also in the narrowest window.

import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { button, click, finish, has, start, ui, until, widgets } from './driver.ts';

const go = new BroadcastChannel('shell-go');
before(() => start(undefined, undefined, './long-names-app.ts'));
after(async () => {
  go.close();
  await finish();
});
const tell = async (what: string) => {
  await new Promise((done) => {
    go.onmessage = done;
    go.postMessage(what);
  });
  await ui.settle();
};
const NAMES = {
  'many words': 'A Rather Long Name That Goes On And On For Sixty Letters Yes',
  'one word': `Long${'name'.repeat(14)}`,
};
/** The least height of two lines, by the size of its letters. */
const TWO = { title: 48, heading: 30 };

test('a question about trust is there to read, whatever the name in it', async () => {
  await ui.act({ cmd: 'resize', window: 1, width: 380, height: 600 });
  for (const [kind, name] of Object.entries(NAMES)) {
    assert.equal(name.length, 60);
    const reads = async (question: string, two: number) => {
      await until(question, () => has(question));
      const all = widgets();
      const { frame, parent } = all.find((w) => w.kind === 'Label' && w.text === question)!;
      const within = all.find((w) => w.id === (parent.surface ?? parent.scroll))!;
      assert.ok(frame[3] >= two, `${question}: ${frame[3]} high is one line, with ${kind}`);
      assert.ok(frame[0] >= 0 && frame[0] + frame[2] <= within.frame[2], `${question}: too wide, with ${kind}`);
      assert.ok(within.frame[2] <= 380);
    };
    await tell(`open:long=${name}`);
    await reads(`Open ${name} from an unknown publisher?`, TWO.title);
    await tell(`app:long=${name}`);
    await reads(`${name} also asks to`, TWO.heading);
    await tell(`send=${name}`);
    await reads(`Send this to ${name}?`, TWO.title);
    await tell(`plugins=${name}`);
    const plugin = { version: 1, id: 'long', name, buttons: [{ title: 'Test', run: 'true' }] };
    const box = () => widgets().find((w) => w.kind === 'TextArea');
    await until('the page of plugins', () => !!box());
    await ui.act({ cmd: 'type', id: box()!.id, text: JSON.stringify(plugin) });
    await click('Review…');
    await until('the question', () => !!button('Add'));
    await reads(`Add “${name}”?`, TWO.heading);
  }
});

test('nothing went wrong unseen', () => assert.equal(ui.errors, 0));
