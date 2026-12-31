// What did not work is said on the page where it was done, and stays there.

import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { readdir, readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { DemoHost } from '../src/demo-host.ts';
import { Changed, Unavailable } from '../src/host.ts';
import type { Browsed, Consent } from '../src/shelf.ts';

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- what Aluminium is sent, of which each test looks at a part
type Op = Record<string, any>;
const ops: Op[] = [];
let runtime: { loaded(): number; capabilities(json: string): void; start(): void; dispatch(events: object[]): void };
// Without a window: what one would be told is kept.
(globalThis as Record<symbol, unknown>)[Symbol.for('aluminium.host')] = {
  send: (some: string) => ops.push(...(JSON.parse(some) as Op[])),
  report: (what: string, error: unknown) => assert.fail(`${what}: ${error}`),
  attach: (its: typeof runtime) => (runtime = its),
  teardown() {},
};
const aluminium = new URL('../.aluminium/packages/aluminium-ts/index.js', import.meta.url).href;
registerHooks({
  resolve: (name, context, next) =>
    name === 'aluminium' ? { url: aluminium, shortCircuit: true } : next(name, context),
});
const { app } = await import('../src/ui.ts');
const { Failures } = await import('../src/failures.ts');
const { BROWSE, INSTALLED, PLUGINS, SETTINGS } = await import('../src/applets.ts');
const { words } = await import('../src/words.ts');

const host = new DemoHost();
const desk = app(host, { mac: true });
runtime!.loaded();
runtime!.capabilities('{"announcements":true}');
runtime!.start();
const settle = () => new Promise((done) => setTimeout(done, 20));
await settle();
/** What was sent since the last time, which is a moment later. */
const toasts = async () =>
  (await settle(), ops.splice(0)).flatMap((op) => (op.ShowToast ? [op.ShowToast.toast.message as string] : []));
const now = () => desk.failures.at(desk.place.peek());
const breaks = (why: string, code?: string) => () => Promise.reject(Object.assign(new Error(why), code && { code }));

test('it is of one page, and stays until it is closed or something is done there again', () => {
  let here = 'a';
  const all = new Failures(() => here);
  const fail = all.attempt();
  // Wherever the person is by then.
  here = 'b';
  fail('Not saved', new Error('disk is full'));
  assert.equal(all.at('b'), undefined);
  assert.equal(all.at('a')?.title, 'Not saved');
  all.attempt();
  assert.equal(all.at('a')?.title, 'Not saved', 'something else was done, on another page');
  all.attempt('a', 'Not sent');
  assert.equal(all.at('a')?.title, 'Not saved', 'something else was saved along the way');
  all.attempt('a', 'Not saved');
  assert.equal(all.at('a'), undefined);
  fail('Not saved', 'why');
  all.clear('a');
  assert.equal(all.at('a'), undefined);
});

test('a reason is a sentence, but a name and what a program said stay as they are', () => {
  const all = new Failures(() => '');
  const why = (error: string) => {
    all.attempt()('', new Error(error));
    return all.at('')!.why;
  };
  assert.equal(why('the disk is full'), 'The disk is full.');
  assert.equal(why('Choose another.'), 'Choose another.');
  assert.equal(why('claude-code is not connected'), 'claude-code is not connected.');
  assert.equal(why('app.zip can’t be read'), 'app.zip can’t be read.');
  assert.equal(why('it failed\n  at line 4\n'), 'It failed.');
  assert.equal(all.at('')?.said, 'it failed\n  at line 4');
});

test('it says what to do next, and offers no try that says the same again', () => {
  const all = new Failures(() => '');
  const again = () => {};
  const instead = { title: 'Another', run: () => {} };
  const about = (error: unknown, next?: string) => {
    all.attempt()('Not installed', error, { again, instead, next });
    const { title: _, ...rest } = all.at('')!;
    return rest;
  };
  const coded = (code: string, said: string) => Object.assign(new Error(said), { code });
  const full = 'The disk is full. Free some space, then try again.';
  // What the system said is kept, for who wants to read it.
  const said = 'ENOSPC: no space left on device, write';
  assert.deepEqual(about(coded('ENOSPC', said)), { why: full, said, again });
  assert.deepEqual(about(coded('disk-full', said)), { why: full, said, again });
  assert.match(about(coded('EACCES', 'EACCES: permission denied, open')).why, /permissions, then try again\.$/);
  for (const code of ['no-file', 'not-an-app', 'too-large', 'blocked']) {
    const now = about(coded(code, 'Invalid ZIP'));
    assert.deepEqual([now.again, now.instead, now.said], [undefined, instead, 'Invalid ZIP'], code);
  }
  assert.equal(about(new Changed('It changed')).again, undefined);
  // One that nobody knows may work the next time.
  assert.deepEqual(about(coded('toString', 'it is odd')), { why: 'It is odd.', again });
  assert.equal(about('it is odd', 'Do this.').why, 'It is odd. Do this.');
});

test('without its command, the app that has it inside is to be installed again', () => {
  const why = (packaged: boolean) => {
    const all = new Failures(() => '', packaged);
    all.attempt()('', new Unavailable('It was not found. Install it.'), { again: () => {} });
    return [all.at('')!.why, !!all.at('')!.again];
  };
  assert.deepEqual(why(false), ['It was not found. Install it.', true]);
  assert.match(String(why(true)[0]), /^Appliance needs to be installed again\./);
  assert.equal(why(true)[1], false);
});

test('a setting that was not saved says so on that page, and what is saved later ends it', async () => {
  desk.go(SETTINGS);
  await toasts();
  const { savePrefs } = host;
  host.savePrefs = breaks('the disk is full');
  await desk.setWorkspace(true);
  assert.deepEqual(now(), { title: 'Your change wasn’t saved', why: 'The disk is full.' });
  assert.equal((await toasts()).length, 0);
  desk.go(BROWSE);
  assert.equal(now(), undefined);
  desk.go(SETTINGS);
  assert.ok(now(), 'it is still there');
  host.savePrefs = breaks('/settings: null', 'settings-damaged');
  await desk.setWorkspace(true);
  assert.equal(now()?.title, 'Your change wasn’t saved');
  assert.match(now()!.why, /^Appliance’s settings file can’t be read\. .* then restart Appliance\.$/);
  assert.equal(now()?.said, '/settings: null');
  host.savePrefs = savePrefs;
  await desk.setWorkspace(true);
  assert.equal(now(), undefined);
  await desk.setWorkspace(false);
});

test('Try Again installs the same file, and asks everything that was asked before', async () => {
  desk.go(INSTALLED);
  await toasts();
  const { install } = host.store;
  const got: [string, Consent][] = [];
  host.store.install = async (source, consent) => {
    got.push([source, consent]);
    throw new Error('it is no app');
  };
  const agreed = { digest: 'sha256:1', publisher: 'anyone', needs: ['net'] } as Consent;
  await desk.shelf.install('/tmp/own.zip', agreed);
  assert.equal(now()?.title, '“own.zip” wasn’t installed');
  assert.equal(now()?.why, 'It is no app.');
  assert.equal((await toasts()).length, 0);
  now()!.again!();
  await settle();
  assert.deepEqual(got[1], ['/tmp/own.zip', { digest: 'sha256:1' }]);
  assert.ok(now(), 'it failed again');
  host.store.install = async () => null;
  now()!.again!();
  await settle();
  assert.equal(now(), undefined);
  assert.deepEqual(await toasts(), ['“own.zip” is installed']);
  host.store.install = install;
});

test('what a person wrote and nothing else has is there beside it, until that is closed by itself', async () => {
  desk.go(BROWSE);
  const drawn = async () => (await settle(), JSON.stringify(ops.splice(0)));
  await drawn();
  const here = desk.failures.from();
  for (const text of ['One', 'Two\nwith a second line']) desk.failures.lose(here, 'Not kept', `You wrote: “${text}”`);
  desk.failures.attempt()('Not saved', new Error('disk is full'));
  const all = await drawn();
  for (const text of ['Not saved', 'Disk is full.', 'You wrote: “One”', 'with a second line”']) {
    assert.ok(all.includes(text), `${text}: ${all}`);
  }
  // Something is done here again, and works.
  desk.failures.attempt();
  assert.deepEqual([now(), desk.failures.lostAt(BROWSE).length], [undefined, 2]);
  assert.ok((await drawn()).includes('You wrote: “One”'));
  const [one, two] = desk.failures.lostAt(BROWSE);
  assert.equal(two.why, 'You wrote: “Two\nwith a second line”');
  desk.failures.letGo(BROWSE, two);
  assert.deepEqual(desk.failures.lostAt(BROWSE), [one]);
  assert.ok(!(await drawn()).includes('with a second line”'));
  desk.failures.letGo(BROWSE, one);
  assert.deepEqual(desk.failures.lostAt(BROWSE), []);
});

test('for a file that is no app another can be chosen, in the same dialog', async () => {
  desk.go(INSTALLED);
  const { install } = host.store;
  host.store.install = () => Promise.reject(Object.assign(new Error('Invalid ZIP'), { code: 'not-an-app' }));
  await desk.shelf.install('/tmp/own.zip');
  assert.equal(now()?.again, undefined);
  assert.equal(now()?.instead?.title, words.installed.another);
  ops.length = 0;
  now()!.instead!.run();
  await settle();
  const dialog = ops.find((op) => op.ShowFileDialog)!.ShowFileDialog;
  runtime.dispatch([{ FileDialog: { id: dialog.id, paths: [] } }]);
  // What is from the Catalogue is no file that was chosen.
  desk.failures.clear(INSTALLED);
  await desk.shelf.install(desk.shelf.listings.peek()![0].source);
  assert.deepEqual([now()?.again, now()?.instead], [undefined, undefined]);
  desk.failures.clear(INSTALLED);
  // A browser has no such dialog.
  desk.shelf.picks = false;
  await desk.shelf.install('/tmp/own.zip');
  assert.equal(now()?.instead, undefined);
  desk.shelf.picks = true;
  desk.failures.clear(INSTALLED);
  host.store.install = install;
});

test('an agent that is not connected is to be connected first', async () => {
  await desk.load();
  const live = desk.all.peek().find(({ name }) => name === 'corner-shop')!;
  const place = `appliance:${live.name}`;
  desk.go(place);
  await desk.edit((board) => void (board.notes = [{ id: 'note', on: 'board', text: 'Hello' }]), live);
  const { agents, prepare } = host;
  desk.settings.set({ ...desk.settings.peek(), use: 'claude-code' });
  host.prepare = breaks('it is not connected');
  let ready = false;
  host.agents = async () => [{ id: 'claude-code', ready, detail: '' }];
  await desk.send(live);
  assert.match(now()!.title, /didn’t finish$/);
  assert.match(now()!.why, /^It is not connected\. Connect it in Agents/);
  assert.deepEqual([now()!.again, now()!.instead?.title], [undefined, 'Agents…']);
  ready = true;
  await desk.send(live);
  assert.ok(now()!.again && !now()!.instead);
  Object.assign(host, { agents, prepare });
  desk.failures.clear(place);
});

test('from a list that is old by now, Try Again looks for a new one first', async () => {
  const { shelf } = desk;
  desk.go(BROWSE);
  await shelf.browse();
  const item = shelf.listings.peek()!.find(({ id }) => !shelf.owned.peek()!.some((o) => o.id === id))!;
  const { install, browse } = host.store;
  const calls: string[] = [];
  host.store.install = async () => (calls.push('install'), null);
  host.store.browse = async () => (calls.push('browse'), browse.call(host.store));
  shelf.stale.set(true);
  await shelf.install(item.source);
  assert.equal(now()?.title, `${item.name} wasn’t installed`);
  assert.equal(calls.length, 0);
  now()!.again!();
  await settle();
  assert.deepEqual(calls, ['browse', 'install']);
  assert.equal(now(), undefined);
  Object.assign(host.store, { install, browse });
});

test('trying again agrees to nothing that was agreed to before, also when that fails', async () => {
  const { shelf } = desk;
  desk.go(INSTALLED);
  const { install } = host.store;
  const got: Consent[] = [];
  let broken = false;
  host.store.install = async (_source, consent) => {
    got.push(consent);
    if (broken) throw new Error('it could not be read');
    if (!consent.unknown) return { about: 'publisher', name: 'Own', publisher: 'Someone', signed: false };
    return { about: 'needs', name: 'own', needs: [{ id: 'data', text: 'Data', required: false }] };
  };
  const alerts = async () => (await settle(), ops.splice(0)).flatMap((op) => (op.ShowAlert ? [op.ShowAlert] : []));
  const anyway = async () => {
    const [{ id }] = await alerts();
    runtime.dispatch([{ Alert: { id, button: 0 } }]);
    await settle();
  };
  await alerts();
  await shelf.install('/tmp/own.zip');
  await anyway();
  shelf.asking.peek()!.needs[0].chosen.set(true);
  broken = true;
  shelf.agree();
  await settle();
  assert.deepEqual([got[2].unknown, got[2].needs], [true, ['data']]);
  now()!.again!();
  await settle();
  assert.deepEqual([got[3].unknown, got[3].needs], [undefined, undefined]);
  assert.ok(now(), 'it failed again');
  assert.ok(!shelf.asking.peek(), 'the question is gone');
  shelf.agree();
  await settle();
  assert.equal(got.length, 4, 'there is nothing left to agree to');
  broken = false;
  now()!.again!();
  await anyway();
  assert.equal(shelf.asking.peek()!.needs[0].chosen.peek(), false);
  shelf.asking.set(null);
  host.store.install = install;
});

test('what was allowed does not count after a question about the publisher', async () => {
  const { shelf } = desk;
  desk.go(INSTALLED);
  const { install } = host.store;
  const got: Consent[] = [];
  host.store.install = async (_source, consent) => {
    got.push(consent);
    // Someone else's is at the same address by the time of the answer.
    if (consent.needs) return { about: 'publisher', name: 'Own', publisher: 'Someone', signed: false };
    return { about: 'needs', name: 'own', needs: [{ id: 'net', text: 'Connect', required: true }] };
  };
  ops.length = 0;
  await shelf.install('/tmp/own.zip');
  shelf.agree();
  await settle();
  assert.deepEqual(got[1].needs, ['net']);
  const { id } = ops.find((op) => op.ShowAlert)!.ShowAlert;
  runtime.dispatch([{ Alert: { id, button: 0 } }]);
  await settle();
  assert.deepEqual([got[2].unknown, got[2].needs], [true, undefined]);
  assert.ok(shelf.asking.peek(), 'it is asked again');
  shelf.asking.set(null);
  host.store.install = install;
});

test('trying again is about the same file, whatever the Catalogue has by now', async () => {
  const { shelf } = desk;
  desk.go(BROWSE);
  const { install, browse, refused } = host.store;
  const listings = shelf.listings.peek()!;
  const [item] = listings;
  const got: (string | undefined)[] = [];
  let browsed = 0;
  let next: Partial<Pick<Browsed, 'listings' | 'stale'>> = {};
  host.store.install = async (_source, { digest }) => {
    got.push(digest);
    throw new Error('it could not be read');
  };
  host.store.browse = async () => (browsed++, { listings, stale: false, checked: new Date(), ...next });
  // By its address alone, as in a browser.
  await shelf.install(item.source);
  shelf.listings.set(listings.map((each) => ({ ...each, digest: `${each.digest}-next` })));
  now()!.again!();
  await settle();
  assert.deepEqual(got, [item.digest, item.digest]);

  // The Catalogue is old, and the list that comes has nothing of it.
  next = { listings: [], stale: true };
  shelf.stale.set(true);
  now()!.again!();
  await settle();
  assert.equal(got.length, 2);
  assert.match(now()!.title, new RegExp(`^${item.name} `));

  // Another window was told that it can't be trusted: one press looks again.
  next = {};
  await shelf.browse();
  let forged = true;
  host.store.refused = () => forged;
  host.store.browse = async () => (browsed++, (forged = false), { listings, stale: false, checked: new Date() });
  const before = browsed;
  now()!.again!();
  await settle();
  assert.deepEqual([browsed - before, got.length], [1, 3]);
  Object.assign(host.store, { install, browse, refused });
  desk.failures.clear(BROWSE);
  await shelf.browse();
});

test('trying again belongs to its page, also if that is left in the meantime', async () => {
  const { shelf } = desk;
  desk.go(BROWSE);
  const { install, browse } = host.store;
  const item = shelf.listings.peek()![0];
  host.store.install = breaks('it could not be read');
  await shelf.get(item);
  let answer = () => {};
  host.store.browse = async () => {
    await new Promise<void>((done) => (answer = done));
    return browse.call(host.store);
  };
  for (const works of [false, true]) {
    if (works) host.store.install = async () => null;
    desk.go(BROWSE);
    shelf.stale.set(true);
    now()!.again!();
    desk.go(SETTINGS);
    desk.failures.attempt()('Not saved', 'the disk is full');
    answer();
    await settle();
    assert.equal(now()?.title, 'Not saved');
    assert.equal(desk.failures.at(BROWSE) === undefined, works);
  }
  Object.assign(host.store, { install, browse });
  desk.failures.clear(SETTINGS);

  // So does what comes of the dialog for files.
  desk.go(INSTALLED);
  ops.length = 0;
  shelf.choose();
  await settle();
  const { id } = ops.find((op) => op.ShowFileDialog)!.ShowFileDialog;
  desk.go(SETTINGS);
  runtime.dispatch([{ FileDialog: { id, paths: [{ Unix: [0xff] }] } }]);
  await settle();
  assert.equal(now(), undefined);
  assert.equal(desk.failures.at(INSTALLED)?.title, words.installed.noFile);
  desk.failures.clear(INSTALLED);
});

test('reading the plugins again ends no other failure there', async () => {
  desk.go(PLUGINS);
  await settle();
  const { turn, list } = host.plugins;
  host.plugins.turn = breaks('the disk is full');
  assert.equal(await desk.turnPlugin('tools', false), false);
  desk.go('agents');
  await settle();
  desk.go(PLUGINS);
  await settle();
  assert.equal(now()?.title, 'Your change wasn’t saved');
  host.plugins.turn = async () => {};
  assert.equal(await desk.turnPlugin('tools', false), true);
  assert.equal(now(), undefined);
  // What it could not read is over once it can.
  host.plugins.list = breaks('it could not be read');
  await desk.findPlugins();
  assert.equal(now()?.title, 'Your plugins can’t be read');
  Object.assign(host.plugins, { turn, list });
  await desk.findPlugins();
  assert.equal(now(), undefined);
});

test('a change that was lost is told, also if the next one is saved', async () => {
  const live = desk.all.peek().find(({ name }) => name === 'corner-shop')!;
  desk.go(`appliance:${live.name}`);
  const { change: write } = host;
  let first = true;
  host.change = async (...all) => {
    if (first) {
      first = false;
      throw new Error('it was busy');
    }
    return write.apply(host, all);
  };
  const change = () => desk.edit(() => undefined, live);
  assert.deepEqual(await Promise.all([change(), change()]), [false, true]);
  assert.equal(now()?.title, 'Your change wasn’t saved');
  assert.equal(await change(), true);
  assert.equal(now(), undefined);
  host.change = write;
});

test('what is asked first is asked again', async () => {
  const { shelf } = desk;
  desk.go(INSTALLED);
  const { uninstall } = host.store;
  host.store.uninstall = breaks('it is in use');
  const alerts = async () => (await settle(), ops.splice(0)).flatMap((op) => (op.ShowAlert ? [op.ShowAlert] : []));
  await alerts();
  const owned = shelf.owned.peek()![0];
  shelf.uninstall(owned);
  const [{ id }] = await alerts();
  runtime.dispatch([{ Alert: { id, button: 0 } }]);
  await settle();
  assert.equal(now()?.title, `${owned.name} wasn’t uninstalled`);
  now()!.again!();
  assert.equal((await alerts()).length, 1);
  host.store.uninstall = uninstall;
  desk.failures.clear(INSTALLED);
});

test('no toast has a reason why something did not work', async () => {
  const src = new URL('../src/', import.meta.url);
  for (const name of await readdir(src)) {
    if (!name.endsWith('.ts')) continue;
    const text = await readFile(new URL(name, src), 'utf8');
    assert.doesNotMatch(text, /toast\([^;]*(?:error|why|problem)\b[^;]*\);/i, name);
  }
});
