import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Changed, Unavailable, Unreachable, Unverified } from '../src/host.ts';
import { check, fits, calls as shapes, type Call, type CallName } from '../src/serve/api.ts';
import { Calls, isApp, LISTED, MAX_WAITING, type CallsOptions } from '../src/serve/calls.ts';
import { KEPT, MOST_KEPT } from '../src/serve/ops.ts';
import type { Owned } from '../src/shelf.ts';
import { op, journal, own, Recorder } from './serving.ts';

const PORT = 43105;
const error = (code: string, more = {}) => ({ error: { code, ...more } });
const { source, ...listing } = journal;
const { digest } = journal;
/** As a page sees it. */
const seen = ({ license: _license, digest: _digest, ...its }: Owned) => its;
const install = { id: journal.id, version: journal.version, digest };

function start(store = new Recorder(), sure: CallsOptions['sure'] = async () => undefined) {
  const told: unknown[][] = [];
  const broken: unknown[][] = [];
  const clock = { now: 0 };
  const calls = new Calls({
    store,
    port: PORT,
    sure,
    tell: (...its) => void told.push(its),
    now: () => clock.now,
  });
  let id = 0;
  const ask = async (name: CallName, args: object = {}, its?: number, session = 'one') => {
    const call: Call = { is: 'call', id: ++id, name, args, ...(its !== undefined && { op: op(its) }) };
    const answer = await calls.answer(session, check(call), (...its) => broken.push(its));
    if ('value' in answer)
      assert.ok(fits(shapes[name].returns as never, answer.value), `${name} returns another shape`);
    return answer;
  };
  return { store, told, broken, clock, calls, ask };
}
/** Something to wait for, and how to let it go on. */
function gate() {
  let open!: () => void;
  const passed = new Promise<void>((resolve) => (open = resolve));
  return { open, passed };
}
const soon = () => new Promise((done) => setTimeout(done, 5));

test('a page sees what there is to get, without where it is downloaded from', async () => {
  const { ask } = start();
  const answer = await ask('catalogue.browse');
  assert.deepEqual(answer, { value: { listings: [listing], stale: false } });
  assert.ok(!JSON.stringify(answer).includes(source));
});

test('a page sees what is installed, and nothing that it has no word for', async () => {
  const { store, ask } = start();
  const broken = own('notes', { trouble: { exit: 1 } });
  store.owned = [{ ...own('journal'), path: '/a/file' } as never, broken];
  assert.deepEqual(await ask('catalogue.installed'), { value: [seen(own('journal')), seen(broken)] });
});

test('what is installed comes from the list, by its own address, and nothing is agreed to', async () => {
  const { store, told, ask } = start();
  // Without a page having looked before.
  assert.deepEqual(await ask('catalogue.install', install, 1), { value: null });
  assert.deepEqual(store.asked, [['browse'], ['install', journal.source, { digest }]]);
  assert.deepEqual(told, [
    [null, 'installed.changed', {}],
    ['one', 'op.done', { op: op(1) }],
  ]);

  store.asked.length = 0;
  assert.deepEqual(await ask('catalogue.install', { ...install, version: '1.2.1' }, 2), error('not-listed'));
  assert.deepEqual(await ask('catalogue.install', { ...install, id: 'other' }, 3), error('not-listed'));
  store.stale = true;
  await ask('catalogue.browse');
  assert.deepEqual(await ask('catalogue.install', install, 4), error('stale-catalogue'));
  assert.deepEqual(store.asked, [['browse']]);
});

test('nothing is installed while the last list could not be verified, and the page is told', async () => {
  const { store, ask } = start();
  await ask('catalogue.browse');
  // A window of Appliance was told, after the page got its list.
  store.isRefused = true;
  assert.deepEqual(await ask('catalogue.install', install, 1), error('stale-catalogue'));
  assert.deepEqual(await ask('catalogue.browse'), { value: { listings: [listing], stale: true } });
  store.isRefused = false;
  assert.deepEqual(await ask('catalogue.install', install, 2), { value: null });

  const checked = new Date(Date.UTC(2026, 0, 1));
  store.browse = async () => ({ listings: [journal], stale: false, refused: true, checked });
  assert.deepEqual(await ask('catalogue.browse'), {
    value: { listings: [listing], stale: true, checked: '2026-01-01T00:00:00.000Z' },
  });
  assert.deepEqual(await ask('catalogue.install', install, 3), error('stale-catalogue'));
  assert.equal(store.asked.filter(([what]) => what === 'install').length, 1);
});

test('a page is told if there is no command, or if what came is not from the Catalogue', async () => {
  const { store, broken, ask } = start();
  for (const [failure, answer] of [
    [new Unavailable('no such file'), error('unavailable')],
    [new Unverified('not signed'), error('stale-catalogue')],
    [new Unreachable('no network'), error('unreachable')],
  ] as const) {
    store.first = () => Promise.reject(failure);
    assert.deepEqual(await ask('catalogue.browse'), answer);
    assert.deepEqual(broken.pop(), [answer.error.code, failure]);
  }
  store.first = (what) => (what === 'install' ? Promise.reject(new Unreachable('no answer')) : Promise.resolve());
  assert.deepEqual(await ask('catalogue.install', install, 1), error('unreachable'));
});

test('a page gets the file that it showed, or none', async () => {
  const { store, clock, ask } = start();
  const another = `sha256:${'cd'.repeat(32)}`;
  await ask('catalogue.browse');
  assert.deepEqual(await ask('catalogue.install', { ...install, digest: another }, 1), error('changed'));
  const other = { ...install, version: '1.2.1', digest: another };
  assert.deepEqual(await ask('catalogue.install', other, 5), error('not-listed'));
  assert.deepEqual(store.asked, [['browse']]);
  // The same version is another file by the time the list is read again.
  store.listings = [{ ...journal, digest: another }];
  clock.now = LISTED;
  assert.deepEqual(await ask('catalogue.install', install, 2), error('changed'));
  assert.deepEqual(store.asked, [['browse'], ['browse']]);

  assert.deepEqual(await ask('catalogue.install', { ...install, digest: another }, 3), { value: null });
  assert.deepEqual(store.asked.at(-1), ['install', source, { digest: another }]);
  // Or later still.
  store.first = (what) => (what === 'install' ? Promise.reject(new Changed('another one')) : Promise.resolve());
  assert.deepEqual(await ask('catalogue.install', { ...install, digest: another }, 4), error('changed'));
});

test('a list that was read a while ago is read again before something is installed from it', async () => {
  const { store, clock, ask } = start();
  await ask('catalogue.browse');
  clock.now = LISTED - 1;
  assert.deepEqual(await ask('catalogue.install', install, 1), { value: null });
  assert.equal(store.asked.filter(([what]) => what === 'browse').length, 1);
  store.stale = true;
  clock.now++;
  assert.deepEqual(await ask('catalogue.install', install, 2), error('stale-catalogue'));

  store.stale = false;
  await ask('catalogue.browse');
  store.first = (what) => (what === 'browse' ? Promise.reject(new Error('no list')) : Promise.resolve());
  await ask('catalogue.browse');
  assert.deepEqual(await ask('catalogue.install', install, 3), error('failed'), 'nor from the last');
  assert.equal(store.asked.filter(([what]) => what === 'install').length, 1);
});

test('what a page would not understand is not sent to it', async () => {
  const { store, ask } = start();
  store.listings = [journal, { ...journal, tier: 'another' as never }];
  assert.deepEqual(await ask('catalogue.browse'), error('failed'));
  store.owned = [own('journal', { trouble: { exit: -1 } })];
  assert.deepEqual(await ask('catalogue.installed'), error('failed'));
});

test('nothing that could be an option of the command gets to it', async () => {
  const { store, ask } = start();
  const options = ['--accept-unknown-publisher', '-y', '--', '1\n--grant-selection'];
  store.owned = options.map((id) => own(id));
  let n = 0;
  for (const option of options) {
    // Not even if it is in a list.
    store.listings = [
      { ...journal, id: option },
      { ...journal, version: option },
      { ...journal, source: option },
    ];
    await ask('catalogue.browse');
    for (const its of [{ ...install, id: option }, { ...install, version: option }, install])
      assert.ok('error' in (await ask('catalogue.install', its, ++n)), JSON.stringify(its));
    for (const name of ['catalogue.open', 'catalogue.stop'] as const)
      assert.deepEqual(await ask(name, { id: option }, ++n), error('bad-request'));
  }
  assert.ok(store.asked.every(([what]) => what === 'browse'));
});

test('a question ends the call, for the person to answer in Appliance', async () => {
  const { store, told, ask } = start();
  store.question = { about: 'publisher', name: 'Journal', publisher: 'Someone', signed: true };
  assert.deepEqual(await ask('catalogue.install', install, 1), error('needs-computer', { about: 'publisher' }));
  // One of them is a folder of this computer.
  const needs = [{ id: 'mount:photos', text: 'Read a folder on this computer (photos)', required: false }];
  store.question = { about: 'needs', name: 'journal', needs };
  assert.deepEqual(await ask('catalogue.install', install, 2), error('needs-computer', { about: 'needs' }));
  store.page = { name: 'Journal', publisher: 'Someone', subject: { digest: 'a' } };
  assert.deepEqual(await ask('catalogue.open', { id: 'journal' }, 3), error('needs-computer', { about: 'unvouched' }));

  store.page = { lacks: 'Reach api.example on the internet' };
  assert.deepEqual(await ask('catalogue.open', { id: 'journal' }, 4), error('needs-computer', { about: 'needs' }));

  const changing = store.asked.filter(([what]) => what === 'install' || what === 'open');
  assert.deepEqual(changing, [
    ['install', journal.source, { digest }],
    ['install', journal.source, { digest }],
    ['open', 'journal'],
    ['open', 'journal'],
  ]);
  assert.ok(!told.some(([, name]) => name === 'installed.changed'));

  // Asking again is a new call, for the file that is listed then.
  store.listings = [{ ...journal, digest: `sha256:${'cd'.repeat(32)}` }];
  await ask('catalogue.browse');
  assert.deepEqual(await ask('catalogue.install', install, 5), error('changed'));
  assert.equal(store.asked.filter(([what]) => what === 'install').length, 2);
});

test('only an app that is installed is opened or stopped, and no other by its name', async () => {
  const { store, ask } = start();
  assert.deepEqual(await ask('catalogue.open', { id: 'journal' }, 1), { value: { url: 'http://127.0.0.1:8081/' } });
  assert.deepEqual(await ask('catalogue.stop', { id: 'journal' }, 2), { value: null });
  const none = async (id: string, code: string, first: number) => {
    store.asked.length = 0;
    assert.deepEqual(await ask('catalogue.open', { id }, first), error(code));
    if (code !== 'no-page') assert.deepEqual(await ask('catalogue.stop', { id }, first + 1), error(code));
    assert.ok(store.asked.every(([what]) => what === 'installed'));
  };
  await none('other', 'not-installed', 3);
  // By its name only.
  store.owned = [own('journal', { name: 'diary' })];
  await none('diary', 'not-installed', 5);
  store.owned = [own('evil', { name: 'Journal' }), own('journal')];
  await none('journal', 'ambiguous', 7);
  store.owned = [own('journal', { opens: false })];
  await none('journal', 'no-page', 9);
  assert.deepEqual(await ask('catalogue.stop', { id: 'journal' }, 10), { value: null });
});

test('an address is only that of an app on this computer', async () => {
  for (const url of ['http://127.0.0.1:8081/', 'http://127.0.0.1:65535/a?b#c', 'http://127.0.0.1:80/'])
    assert.ok(isApp(url, PORT), url);
  const wrong = [
    ...[
      `http://127.0.0.1:${PORT}/`,
      `http://127.0.0.1:${PORT}/signin/return?code=a&state=b`,
      'http://127.0.0.1:65536/',
    ],
    ...['http://127.0.0.1:0/', 'http://a@127.0.0.1:80/', 'http://127.0.0.1:80@a.example/', 'https://127.0.0.1:80/'],
    ...['http://localhost:80/', 'http://127.0.0.1/', 'http://127.0.0.1:80', 'http://127.1:80/', 'undefined', ''],
    ...['javascript:alert(1)', 'http://127.0.0.1:80/\nhttp://a.example/', '//127.0.0.1:80/', 'http://a.example:80/'],
  ];
  for (const url of wrong) assert.ok(!isApp(url, PORT), url);

  const { store, ask } = start();
  store.page = `http://127.0.0.1:${PORT}/`;
  assert.deepEqual(await ask('catalogue.open', { id: 'journal' }, 1), error('failed'));
});

test('one thing is changed at a time, whoever asks', async () => {
  const { store, ask } = start();
  const { open, passed } = gate();
  store.first = (what) => (what === 'stop' ? passed : Promise.resolve());
  const first = ask('catalogue.stop', { id: 'journal' }, 1);
  await soon();
  assert.deepEqual(await ask('catalogue.stop', { id: 'notes' }, 2), error('busy'));
  assert.deepEqual(await ask('catalogue.open', { id: 'notes' }, 1, 'two'), error('busy'));
  assert.deepEqual(await ask('ops.result', { op: op(2) }), error('unknown'), 'nothing is kept of it');
  assert.ok('value' in (await ask('catalogue.browse')), 'looking goes on');
  open();
  assert.deepEqual(await first, { value: null });
  assert.deepEqual(await ask('catalogue.stop', { id: 'notes' }, 3), { value: null });
  store.first = () => Promise.reject(new Error('no'));
  await ask('catalogue.stop', { id: 'notes' }, 4);
  store.first = async () => undefined;
  assert.deepEqual(await ask('catalogue.stop', { id: 'notes' }, 5), { value: null }, 'after one that failed');
  // Whatever it is that went wrong.
  store.first = () => Promise.reject(Object.assign(new Error(), { message: undefined }));
  assert.deepEqual(await ask('catalogue.stop', { id: 'notes' }, 6), error('failed'));
  store.first = async () => undefined;
  assert.deepEqual(await ask('catalogue.stop', { id: 'notes' }, 7), { value: null });
});

test('an answer that was lost can be asked for, in the same session', async () => {
  const { store, told, clock, calls, ask } = start();
  const { open, passed } = gate();
  store.first = (what) => (what === 'open' ? passed : Promise.resolve());
  const first = ask('catalogue.open', { id: 'journal' }, 1);
  const result = (its: number, session?: string) => ask('ops.result', { op: op(its) }, undefined, session);
  await soon();
  assert.deepEqual(await result(1), { value: { pending: true } });
  assert.deepEqual(await result(1, 'two'), error('unknown'));
  open();
  await first;
  const done = { value: { done: true, value: { url: 'http://127.0.0.1:8081/' } } };
  assert.deepEqual(await result(1), done);
  assert.deepEqual(await result(1, 'two'), error('unknown'), 'it is not theirs');
  assert.deepEqual(await result(2), error('unknown'));
  assert.deepEqual(
    told.filter(([, name]) => name === 'op.done'),
    [['one', 'op.done', { op: op(1) }]]
  );
  // What went wrong is not taken for something wrong with asking.
  await ask('catalogue.open', { id: 'other' }, 3);
  assert.deepEqual(await result(3), { value: { done: true, ...error('not-installed') } });

  // Two sessions may have the same number.
  await ask('catalogue.stop', { id: 'notes' }, 1, 'two');
  assert.deepEqual(await result(1, 'two'), { value: { done: true, value: null } });
  assert.deepEqual(await result(1), done);

  clock.now = 10 * 60_000 - 1;
  assert.deepEqual(await result(1), done);
  clock.now++;
  assert.deepEqual(await result(1), error('unknown'), 'after ten minutes');
  await ask('catalogue.stop', { id: 'notes' }, 5);
  calls.forget('one');
  assert.deepEqual(await result(5), error('unknown'), 'after the session');
});

test('a call that is sent twice is done once', async () => {
  const { store, ask } = start();
  await ask('catalogue.stop', { id: 'journal' }, 1);
  assert.deepEqual(await ask('catalogue.stop', { id: 'journal' }, 1), error('bad-request'));
  assert.equal(store.asked.filter(([what]) => what === 'stop').length, 1);
});

test('what was started goes on when its session is over, and nobody hears of it', async () => {
  const { store, calls, ask } = start();
  const { open, passed } = gate();
  store.first = (what) => (what === 'stop' ? passed : Promise.resolve());
  const first = ask('catalogue.stop', { id: 'journal' }, 1);
  await soon();
  calls.forget('one');
  assert.deepEqual(await ask('catalogue.stop', { id: 'notes' }, 1, 'two'), error('busy'));
  open();
  assert.deepEqual(await first, { value: null });
  assert.deepEqual(await ask('ops.result', { op: op(1) }), error('unknown'));
});

test('many that look at once are answered by one look', async () => {
  const { store, ask } = start();
  const { open, passed } = gate();
  store.first = () => passed;
  const all = [1, 2, 3].flatMap(() => [ask('catalogue.browse'), ask('catalogue.installed', {}, undefined, 'two')]);
  await soon();
  open();
  for (const answer of await Promise.all(all)) assert.ok('value' in answer);
  assert.deepEqual(store.asked.map(([what]) => what).sort(), ['browse', 'installed']);
  await ask('catalogue.browse');
  assert.equal(store.asked.length, 3);
});

test('what is installed is not told as it was before a change', async () => {
  const { store, ask } = start();
  const { open, passed } = gate();
  const looks: Promise<unknown>[] = [];
  let first = true;
  store.first = async (what) => {
    if (what !== 'installed' || !first) return;
    first = false;
    await passed;
  };
  looks.push(ask('catalogue.installed'));
  await soon();
  await ask('catalogue.stop', { id: 'journal' }, 1);
  store.asked.length = 0;
  await ask('catalogue.installed');
  assert.deepEqual(store.asked, [['installed']]);
  open();
  await Promise.all(looks);
});

test('a page can only have so many calls without an answer', async () => {
  const { store, ask } = start();
  const { open, passed } = gate();
  store.first = () => passed;
  const all = Array.from({ length: MAX_WAITING }, () => ask('catalogue.browse'));
  await soon();
  assert.deepEqual(await ask('catalogue.browse'), error('too-many'));
  assert.deepEqual(await ask('ops.result', { op: op(1) }, undefined, 'two'), error('unknown'), 'another can go on');
  open();
  await Promise.all(all);
  assert.ok('value' in (await ask('catalogue.browse')));
});

test('so much is kept for one session, and no more is done until some of it went', async () => {
  const { store, clock, ask } = start();
  for (let n = 0; n < MOST_KEPT; n++) assert.ok('value' in (await ask('catalogue.stop', { id: 'journal' }, n)));
  const before = store.asked.length;
  assert.deepEqual(await ask('catalogue.stop', { id: 'journal' }, MOST_KEPT), error('too-many'));
  assert.deepEqual(await ask('catalogue.stop', { id: 'journal' }, 0), error('bad-request'), 'the first is still known');
  assert.equal(store.asked.length, before);
  assert.deepEqual(await ask('catalogue.stop', { id: 'journal' }, 0, 'two'), { value: null }, 'another session');
  clock.now += KEPT;
  assert.deepEqual(await ask('catalogue.stop', { id: 'journal' }, MOST_KEPT), { value: null });
});

test('of what failed a page hears that it did, and only Appliance why', async () => {
  const { store, told, broken, ask } = start();
  const said = new Error('GET https://downloads.example/a.zip?signature=abc: 403, in /a/folder');
  store.first = (what) => (what === 'stop' ? Promise.reject(said) : Promise.resolve());
  assert.deepEqual(await ask('catalogue.stop', { id: 'journal' }, 1), error('failed'));
  assert.deepEqual(told[0], [null, 'installed.changed', {}], 'it may have done some of it');
  assert.deepEqual(await ask('ops.result', { op: op(1) }), { value: { done: true, ...error('failed') } });
  store.first = () => Promise.reject(said);
  assert.deepEqual(await ask('catalogue.browse'), error('failed'));
  assert.deepEqual(await ask('catalogue.installed'), error('failed'));
  assert.deepEqual(broken, Array(3).fill(['failed', said]));
  // A call that is refused did not go wrong.
  await ask('catalogue.stop', { id: 'journal' });
  assert.equal(broken.length, 3);
});

test('a call is over also if nobody can be told what went wrong', async () => {
  const { store, calls, ask } = start();
  store.first = (what) => (what === 'stop' ? Promise.reject(new Error('no')) : Promise.resolve());
  const stop = check({ is: 'call', id: 1, name: 'catalogue.stop', args: { id: 'journal' }, op: op(1) });
  const noRoom = () => {
    throw new Error('no room');
  };
  await assert.rejects(calls.answer('one', stop, noRoom), /no room/);
  assert.deepEqual(await ask('ops.result', { op: op(1) }), { value: { done: true, ...error('failed') } });
  assert.deepEqual(await ask('catalogue.open', { id: 'journal' }, 2), { value: { url: 'http://127.0.0.1:8081/' } });
});
