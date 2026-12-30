// Appliance used from a browser, as the window on the computer shows it and asks about it.

import assert from 'node:assert/strict';
import { after, before, beforeEach, test } from 'node:test';
import type { Shows, State } from '../src/browser-asks.ts';
import { alert, button, click, finish, has, press, start, ui, until, widgets } from './driver.ts';

/** After so long an Allow counts: READ in src/parts.ts. */
const READ = 1000;
/** See browsers-app.ts. */
const LATE = 100;
const ADDRESS = 'http://localhost:43105/?open=AAAAAAAAAAAAAAAAAAAAAA';
const question = { browser: 'Chrome', code: 'K7QM-2XTR' } as const;
const since = new Date().toISOString();
const chrome = { ...question, since };
const firefox = { browser: 'Firefox', code: 'AAAA-BBBB', since } as const;
const OFF: State = { on: false, isTooOld: false, use: 'off', guests: [], problems: [] };
const ON: State = { ...OFF, on: true, use: 'on' };

const go = new BroadcastChannel('shell-go');
const door = new BroadcastChannel('shell-door');
const ops = new BroadcastChannel('shell-ops');
/** What the window asked for, and what it asked the system for. */
let did: unknown[][] = [];
let asked: Record<string, object>[] = [];
const said = new Map<number, unknown>();
door.onmessage = ({ data }: MessageEvent<{ did?: unknown[]; said?: number; value?: unknown }>) => {
  if (data.did) did.push(data.did);
  if (data.said) said.set(data.said, data.value);
};
ops.onmessage = ({ data }) => asked.push(data as (typeof asked)[0]);

let last = 0;
/** Ask the window, as the program that opened it. */
function ask<N extends keyof Shows>(ask: N, its: Parameters<Shows[N]>[0], isOver = false) {
  const id = ++last;
  door.postMessage({ ask, id, its, isOver });
  return {
    over: () => door.postMessage({ over: id }),
    isSaid: () => said.has(id),
    async answer() {
      await until(`an answer to ${ask}`, () => said.has(id));
      return said.get(id);
    },
  };
}
const answers = (its: object) => door.postMessage({ answers: its });
let shown = OFF;
const now = async (state: State) => void (await ask('now', (shown = state)).answer());
const names = () => did.map(([name]) => name);
/** All of it until now: an answer comes after what was sent before it. */
const asks = async () => {
  await ask('now', shown).answer();
  return names();
};
type Dump = { urls: { id: number; url: string }[]; clipboard: string | null };
const dump = () => ui.command({ cmd: 'dump' }) as unknown as Dump;
type Asked = { id: number; title: string; onScreen: boolean };
const onScreen = () => (ui.command({ cmd: 'alerts' }) as unknown as Asked[]).filter((one) => one.onScreen);
const wait = (time: number) => new Promise((done) => setTimeout(done, time));

const seen = () => ui.act({ cmd: 'showAlert', title: alert()!.title });
/** Click its first button. */
const first = () => ui.act({ cmd: 'alert', title: alert()!.title, button: 0 });

before(() => start(undefined, undefined, './browsers-app.ts'));
after(async () => {
  for (const channel of [go, door, ops]) channel.close();
  await finish();
});
beforeEach(async () => {
  while (alert()) await press('Escape');
  answers({ address: ADDRESS, isSignedIn: true, choose: undefined, signIn: undefined, end: undefined });
  await now(OFF);
  go.postMessage('settings');
  await until('the settings', () => has('Use from a Browser'));
  [did, asked] = [[], []];
});

test('the person is asked whether a browser may come in, by its name and code', async () => {
  const yes = ask('yes', question);
  await until('the question', () => !!alert());
  const { title, message, buttons } = alert()!;
  assert.equal(title, 'Let this browser use Appliance?');
  assert.equal(
    message,
    'Chrome, through this computer’s own address, signed in to your account. Check that it shows the same code: K7QM-2XTR'
  );
  assert.deepEqual(buttons, [
    { title: 'Allow', role: 'Destructive' },
    { title: 'Cancel', role: 'Default' },
  ]);
  const order = asked.flatMap((op) => Object.keys(op)).filter((name) => /Focus|Alert/.test(name));
  assert.deepEqual(order, ['FocusWindow', 'ShowAlert'], 'the window comes to the front for it');
  await seen();
  await wait(READ);
  await first();
  assert.equal(await yes.answer(), true);
});

test('Return and Escape are a no', async () => {
  for (const key of ['Enter', 'Escape']) {
    const yes = ask('yes', question);
    await until('the question', () => !!alert());
    await seen();
    await press(key);
    assert.equal(await yes.answer(), false);
  }
});

test('an Allow counts only once the question can have been read', async () => {
  const early = async (before: () => Promise<unknown>) => {
    const yes = ask('yes', question);
    await until('the question', () => !!alert());
    await before();
    await first();
    return yes.answer();
  };
  assert.equal(await early(seen), 'early', 'at once');
  assert.equal(await early(async () => (await seen(), await wait(READ / 2))), 'early', 'after half of the time');
  assert.equal(await early(() => wait(READ)), 'early', 'nobody said that it is on the screen');
  const back = async () => {
    await seen();
    await wait(READ);
    await ui.act({ cmd: 'activate' });
  };
  assert.equal(await early(back), 'early', 'Appliance came to the front just now');
  assert.equal(await early(async () => (await back(), await wait(READ))), true);
  // Cancel counts at once.
  const no = ask('yes', question);
  await until('the question', () => !!alert());
  await press('Escape');
  assert.equal(await no.answer(), false);
});

test('a question that is over goes from the screen, and the next is another one', async () => {
  const one = ask('yes', question);
  await until('the question', () => !!alert());
  await seen();
  await wait(READ);
  const [{ id }] = onScreen();
  one.over();
  await until('that it is gone', () => !alert());
  assert.equal(await one.answer(), false);
  const other = ask('yes', { browser: 'Firefox', code: 'AAAA-BBBB' });
  await until('the next', () => !!alert());
  assert.notEqual(onScreen()[0].id, id);
  await first();
  assert.equal(await other.answer(), 'early', 'with a second of its own');
  // One that was over on its way here is not shown.
  assert.equal(await ask('yes', question, true).answer(), false);
  assert.ok(!alert());
});

test('it waits while Appliance asks something else, and can end while it does', async () => {
  const notice = ask('tell', 'Safari');
  await until('the first', () => !!alert());
  const [yes, over] = [ask('yes', question), ask('yes', question)];
  await wait(50);
  assert.equal(onScreen().length, 1);
  over.over();
  assert.equal(await over.answer(), false);
  assert.match(alert()!.title, /Another program/);
  await press('Enter');
  await notice.answer();
  await until('its turn', () => alert()?.title === 'Let this browser use Appliance?');
  await first();
  assert.equal(await yes.answer(), 'early', 'nobody could see it before');
});

test('that another program was in a browser is said until the person has seen it', async () => {
  const told = ask('tell', 'Safari');
  await until('the notice', () => !!alert());
  const { title, message, buttons } = alert()!;
  assert.equal(title, 'Another program was in your browser');
  assert.match(message, /^It had left something in Safari where /);
  assert.deepEqual(buttons, [{ title: 'Done', role: 'Default' }], 'there is nothing to open while it is off');
  told.over();
  await wait(50);
  assert.ok(alert() && !told.isSaid());
  await press('Enter');
  await told.answer();
  assert.deepEqual(await asks(), []);
});

test('from there the browser is opened again, with a new address, after it was seen', async () => {
  await now(ON);
  const told = ask('tell', 'Safari');
  await until('the notice', () => !!alert());
  assert.deepEqual(alert()!.buttons, [
    { title: 'Open in Browser', role: 'Normal' },
    { title: 'Done', role: 'Default' },
  ]);
  assert.ok(!(await asks()).includes('address'));
  await first();
  await told.answer();
  await until('the address', () => dump().urls.length === 1);
  await ui.act({ cmd: 'answerUrl', id: dump().urls[0].id, opened: true });
  // Escape opens nothing.
  did = [];
  const other = ask('tell', 'Safari');
  await until('the notice', () => !!alert());
  await press('Escape');
  await other.answer();
  await wait(50);
  assert.ok(!(await asks()).includes('address'));
});

test('it is turned on only on a computer that is signed in', async () => {
  answers({ isSignedIn: false, signIn: 'wait' });
  await click('Turn on use from a browser');
  await until(
    'that it waits for the person',
    () => has('Finish signing in in your browser.') && names().includes('signIn')
  );
  assert.deepEqual(await asks(), ['isSignedIn', 'signIn']);
  await click('Cancel');
  await until('that it is stopped', () => names().includes('stopSignIn'));
  answers({ signIn: new Error('Sign-in cancelled') });
  await until('the end', () => !has('Finish signing in in your browser.'));
  assert.ok(!has('You weren’t signed in'), 'they know that');

  // It can have worked just before they stopped it.
  answers({ signIn: 'wait' });
  did = [];
  await click('Turn on use from a browser');
  await until('the sign-in', () => names().includes('signIn'));
  await click('Cancel');
  await until('that it is stopped', () => names().includes('stopSignIn'));
  answers({ signIn: undefined });
  await until('the end', () => !has('Finish signing in in your browser.'));
  assert.ok(!(await asks()).includes('choose'));

  answers({ signIn: new Error('The sign-in timed out') });
  await click('Turn on use from a browser');
  await until('why not', () => has('You weren’t signed in') && has('The sign-in timed out.'));
  assert.ok(!(await asks()).includes('choose'));

  answers({ signIn: undefined });
  await click('Turn on use from a browser');
  await until('that it is turned on', () => names().includes('choose'));
  assert.deepEqual(did.at(-1)!.slice(0, 2), ['choose', true]);
  assert.ok(!has('You weren’t signed in'));
});

test('pressed twice it is one sign-in, and off is off if that is pressed in between', async () => {
  answers({ isSignedIn: 'wait' });
  await click('Turn on use from a browser');
  await click('Turn on use from a browser');
  answers({ isSignedIn: false, signIn: 'wait' });
  await until('the sign-in', () => names().includes('signIn'));
  await wait(50);
  assert.deepEqual(await asks(), ['isSignedIn', 'isSignedIn', 'signIn']);
  answers({ isSignedIn: true, signIn: undefined });
  await until('that it is turned on', () => names().includes('choose'));

  await now({ ...ON, use: 'taken' });
  await until('that it is taken', () => !!button('Try Again'));
  await wait(50);
  answers({ isSignedIn: 'wait' });
  did = [];
  await click('Try Again');
  await click('Turn off use from a browser');
  answers({ isSignedIn: true });
  await wait(50);
  await asks();
  assert.deepEqual(
    did.filter(([name]) => name === 'choose').map(([, on]) => on),
    [false]
  );
});

test('an answer that comes late does not take the place of a later one', async () => {
  const isOut = () => has('This computer is signed out');
  const late = async () => {
    did = [];
    answers({ isSignedIn: { late: false } });
    await ui.act({ cmd: 'activate' });
    await until('that it is asked', () => names().includes('isSignedIn'));
    answers({ isSignedIn: true });
  };
  await now(ON);
  await until('the button', () => !!button('Open in Browser'));
  await late();
  await ui.act({ cmd: 'activate' });
  await wait(2 * LATE);
  await ui.settle();
  assert.ok(!isOut());
  // Nor of what is known after a sign-in.
  answers({ isSignedIn: false });
  await ui.act({ cmd: 'activate' });
  await until('that it is signed out', isOut);
  await late();
  await click('Sign In');
  await until('that it is signed in', () => !isOut());
  await wait(2 * LATE);
  await ui.settle();
  assert.ok(!isOut());
});

test('if it went off as the command is too old, that is beside the switch', async () => {
  const why = 'The appliance command on this computer is too old for this. Update it, then try again.';
  await now(ON);
  await until('that it is on', () => !!button('Open in Browser'));
  assert.ok(!has(why));
  await now({ ...OFF, isTooOld: true });
  await until('why', () => has(why));
  assert.ok(has('Turn on use from a browser') && !button('Open in Browser'));
  await now(OFF);
  await until('that it is gone', () => !has(why));
});

test('it is not turned on with a command that is too old, and that is said there, too', async () => {
  const why = 'The appliance command on this computer is too old for this. Update it, then try again.';
  const again = async (its: object) => {
    answers({ isSignedIn: true });
    await click('Turn on use from a browser');
    await until('that it is gone', () => names().includes('choose') && !has(why));
    did = [];
    answers(its);
  };
  const isRefused = async () => {
    await until('why', () => has(why));
    assert.ok(!(await asks()).includes('choose'));
    assert.ok(!has('Use from a browser wasn’t turned on') && !has('You weren’t signed in'), 'it is said once');
  };
  await again({ isSignedIn: 'too old' });
  await click('Turn on use from a browser');
  await isRefused();
  // Nobody is signed in, so there is nothing to say yet. After the sign-in there is.
  await again({ isSignedIn: false, signIn: 'wait' });
  await click('Turn on use from a browser');
  await until('the sign-in', () => names().includes('signIn'));
  assert.ok(!has(why));
  answers({ isSignedIn: 'too old', signIn: undefined });
  await isRefused();
});

test('a window that finds the command too old turns it off', async () => {
  const why = 'The appliance command on this computer is too old for this. Update it, then try again.';
  await now(ON);
  await until('that it is on', () => !!button('Open in Browser'));
  answers({ isSignedIn: 'too old' });
  await ui.act({ cmd: 'activate' });
  await until('that it is turned off', () => names().includes('choose'));
  assert.deepEqual(did.at(-1)!.slice(0, 2), ['choose', false]);
  await now(OFF);
  await until('why', () => has(why));
  // The command was updated, and another window turned it on, and off again.
  answers({ isSignedIn: true });
  await now(ON);
  await until('that it is gone', () => !has(why));
  await now(OFF);
  await until('that it is off', () => has('Turn on use from a browser'));
  assert.ok(!has(why));
});

test('what can’t be kept is said', async () => {
  await now(ON);
  answers({ choose: new Error('the disk is full') });
  await click('Turn off use from a browser');
  await until('why not', () => has('Your choice wasn’t kept') && has('The disk is full.'));
});

test('if another program has the port that is said, and it can be tried again', async () => {
  await now({ ...ON, use: 'starting' });
  await until('that it starts', () => has('Starting…'));
  assert.ok(!button('Open in Browser'));
  await now({ ...ON, use: 'taken' });
  await until('that it is taken', () => has('The port is taken'));
  assert.ok(!button('Open in Browser') && !button('Copy Address'));
  await click('Try Again');
  await until('another try', () => names().includes('choose'));
  await now({ ...ON, use: 'failed', problems: [{ why: 'files.json is not there', at: since }] });
  await until('that it failed', () => has('Browsers can’t be let in'));
  await click('Show Details');
  await until('why', () => widgets().some(({ text }) => text.includes('files.json is not there')));
});

test('a browser is opened at an address of its own, that is worth nothing if this fails', async () => {
  await now(ON);
  await until('the button', () => !!button('Open in Browser'));
  const open = async (opened: boolean) => {
    await click('Open in Browser');
    await until('the address', () => dump().urls.length === 1);
    const [{ id, url }] = dump().urls;
    assert.equal(url, ADDRESS);
    await ui.act({ cmd: 'answerUrl', id, opened });
  };
  await open(true);
  await wait(50);
  assert.ok(!(await asks()).includes('takeBack'));
  await open(false);
  await until('that it did not work', () => has('Your browser wasn’t opened') && names().includes('takeBack'));
  assert.deepEqual(did.at(-1), ['takeBack', ADDRESS]);
  assert.ok(!widgets().some(({ text }) => text.includes('open=')), 'and nobody can read it');
});

test('nothing is opened or copied where it is not sure that Appliance answers', async () => {
  answers({ address: null });
  await now(ON);
  for (const what of ['Open in Browser', 'Copy Address']) {
    await until('the button', () => !!button(what));
    asked = [];
    await click(what);
    await until('that it is taken', () => has('The port is taken'));
    assert.deepEqual([dump().urls, asked], [[], []]);
    assert.ok(!button(what));
    // It is as before for the program that opened the window, so that says nothing new.
    await click('Try Again');
  }
});

test('the address can be copied, for a way of their own to get here', async () => {
  await now(ON);
  await until('the button', () => !!button('Copy Address'));
  await click('Copy Address');
  await until('that it is copied', () => dump().clipboard === ADDRESS);
  await until('for how long', () => has('The address is copied. It works for one browser, within ten minutes.'));
});

test('those that are let in are listed, and can be sent away', async () => {
  await now({ ...ON, guests: [chrome, firefox] });
  await until('both', () => has('Chrome') && has('Firefox'));
  assert.ok(widgets().some(({ text }) => text.startsWith('K7QM-2XTR, since ')));
  await click('End Firefox, AAAA-BBBB');
  await click('End All');
  await until('that they go', () => names().filter((name) => name === 'end').length === 2);
  assert.deepEqual(
    did.filter(([name]) => name === 'end').map(([, code]) => code),
    ['AAAA-BBBB', null]
  );
  const mark = () => JSON.stringify(ui.command({ cmd: 'a11y' }));
  assert.match(mark(), /list-item ."Settings \(2 browsers\)/);
  await now(ON);
  await until('that they are gone', () => !has('Chrome') && !button('End All'));
  assert.doesNotMatch(mark(), /list-item ."Settings \(2 browsers\)/);
});

test('what went wrong is beside the browser that it was for', async () => {
  const call = { ...question, name: 'catalogue.open', told: 'failed' } as const;
  const problems = [
    { why: 'an older one', at: since, call },
    { why: 'the page did not answer', at: since, call },
    { why: 'the account site answered 500', at: since },
  ];
  await now({ ...ON, guests: [firefox, chrome], problems });
  await until('both', () => has('Chrome') && has('Firefox'));
  const says = widgets().flatMap(({ text }) => (/^(Firefox|Chrome|Last problem.*)$/.test(text) ? [text] : []));
  assert.deepEqual(
    says.map((text) => text.replace(/ at .*?: /, ': ')),
    ['Firefox', 'Chrome', 'Last problem: the page did not answer', 'Last problem: the account site answered 500']
  );
});

test('a computer that is signed out says so, and offers to sign in', async () => {
  await now({ ...ON, guests: [chrome] });
  await until('the browser', () => has('Chrome'));
  answers({ isSignedIn: false });
  await now(ON);
  await until('that it is signed out', () => has('This computer is signed out'));
  assert.ok(!button('Open in Browser'));
  answers({ isSignedIn: true });
  await click('Sign In');
  await until('that it is signed in', () => !!button('Open in Browser'));
  assert.ok((await asks()).includes('signIn') && !(await asks()).includes('choose'));
  // Elsewhere, and then they come back here.
  answers({ isSignedIn: false });
  await ui.act({ cmd: 'activate' });
  await until('that it is signed out', () => has('This computer is signed out'));
  answers({ isSignedIn: new Error('no answer') });
  await ui.act({ cmd: 'activate' });
  await until('that nobody knows', () => !has('This computer is signed out'));
});

test('with the page of an app open, the question is above it and an Allow reaches it', async () => {
  go.postMessage('browse');
  await until('what there is to get', () => has('Journal') && !!button('Get'));
  await click('Get');
  await until('the page of an app', () => has('Back') && !!button('Get') && has('MIT'));
  await click('Get');
  await until('that it is installed', () => !!button('Open'));
  await click('Open');
  const isOpen = () => widgets().some(({ kind }) => kind === 'WebView');
  await until('the app', isOpen);
  const yes = ask('yes', question);
  await until('the question', () => !!alert());
  await seen();
  await wait(READ);
  await first();
  assert.equal(await yes.answer(), true);
  assert.ok(isOpen(), 'the app is still open');
});
