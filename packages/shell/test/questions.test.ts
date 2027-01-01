// Every question the shell asks: what Return and Escape answer, and which
// button is drawn as the one that destroys something.

import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { alert, click, DOES_HARM, finish, focused, has, press, start, ui, until } from './driver.ts';

const go = new BroadcastChannel('shell-go');
const told = new BroadcastChannel('shell-did');
let did: string[] = [];
told.onmessage = ({ data }) => did.push(data as string);

before(() => start(undefined, undefined, './questions-app.ts'));
after(async () => {
  go.close();
  told.close();
  await finish();
});

/** Where each is asked, what is pressed there, its title and button, and what a yes does. */
const DESTRUCTIVE = [
  ['appliance:corner-shop', 'Shut Down…', 'Shut down the shared machine?', 'Shut Down', 'shutDown'],
  ['appliance:corner-shop', 'Undo All Changes…', 'Run “Undo All Changes”?', 'Run', 'shell'],
  ['appliance:appliance-desktop', 'Use Original…', 'Go back to the original Appliance?', 'Use Original', 'restore'],
  ['appliance:made-running', 'Set Up', 'Use your existing machine for building too?', 'Add Tools and Restart', 'start'],
  ['agents', 'Remove Key…', 'Remove the key for Claude Code?', 'Remove', 'disconnect'],
  ['plugins', 'Remove Overview', 'Remove “Overview”?', 'Remove', 'remove'],
  ['app:photo-sorter', 'Get', 'Install Photo Sorter from an unknown publisher?', 'Install Anyway', 'install'],
  ['installed', 'Uninstall Journal', 'Uninstall Journal?', 'Uninstall', 'uninstall'],
  [
    'app:journal',
    'Take Back: Connect to weather.example.com',
    'Take back “Connect to weather.example.com”?',
    'Take Back',
    'takeBack',
  ],
] as const;

async function asked(place: string, button: string, title: string): Promise<void> {
  // Whatever became of the one before.
  if (alert()) await press('Escape');
  did = [];
  go.postMessage(place);
  await until(button, () => has(button));
  await click(button);
  await until(title, () => alert()?.title === title);
}
/** Long enough for a yes to have been acted on. */
const settled = async () => {
  await ui.settle();
  await new Promise((r) => setTimeout(r, 50));
};

for (const [place, button, title, action] of DESTRUCTIVE) {
  test(`${title} Return and Escape both cancel`, async () => {
    for (const key of ['Enter', 'Escape']) {
      await asked(place, button, title);
      assert.deepEqual(alert()?.buttons, [
        { title: action, role: DOES_HARM },
        { title: 'Cancel', role: 'Default' },
      ]);
      await press(key);
      assert.equal(alert(), undefined, `${key} answers it`);
      await settled();
      assert.deepEqual(did, [], `${key} is not a yes`);
    }
  });
}

test('adding tools to a machine that is off loses nothing: Return does it, Escape cancels', async () => {
  const title = 'Use your existing machine for building too?';
  await asked('appliance:made-stopped', 'Set Up', title);
  assert.deepEqual(alert()?.buttons, [
    { title: 'Add Tools and Start', role: 'Default' },
    { title: 'Cancel', role: 'Cancel' },
  ]);
  await press('Escape');
  assert.equal(alert(), undefined);
  await settled();
  assert.deepEqual(did, []);
  await click('Set Up');
  await until(title, () => alert()?.title === title);
  await press('Enter');
  await until('it starts', () => did.join() === 'start');
});

test('after a question the keyboard is where it was', async () => {
  go.postMessage('agents');
  await until('the agents', () => has('Add API Key'));
  await click('Add API Key');
  await until('a place for the key, which has the keyboard', () => focused() === 'agents.codex.key');
  for (const answer of ['Enter', 'Escape']) {
    await click('Remove Key…');
    await until('the question', () => !!alert());
    await press(answer);
    await settled();
    assert.equal(alert(), undefined);
    assert.equal(focused(), 'agents.codex.key', `after ${answer}`);
  }
});

test('using changes to Appliance ends what is running too: Return puts it off', async () => {
  did = [];
  go.postMessage('appliance:appliance-desktop');
  await until('its board', () => has('Use Original…'));
  go.postMessage('edits');
  await until('the changes', () => has('Use and Restart'));
  await press('Enter');
  await until('its board again', () => !has('Use and Restart'));
  await settled();
  assert.deepEqual(did, []);
});

test('nothing went wrong unseen', () => assert.equal(ui.errors, 0));
