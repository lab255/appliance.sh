import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import * as api from '../src/serve/api.ts';

const { calls, check, events, fits, fromBrowser, fromServer, heard } = api;
const written = new URL('serve-api.json', import.meta.url);

const op = 'A'.repeat(22);
const b32 = `${'B'.repeat(42)}A`;
const digest = `sha256:${'0a'.repeat(32)}`;
const install = {
  is: 'call',
  id: 1,
  op,
  name: 'catalogue.install',
  args: { id: 'journal', version: '1.2.0', digest },
} as const;
const hello = {
  is: 'hello',
  api: 1,
  build: 'abc123',
  key: { kty: 'EC', crv: 'P-256', x: b32, y: b32 },
  proof: `${'C'.repeat(85)}A`,
} as const;
const ask = (name: string, args: unknown, its?: string) =>
  check({ is: 'call', id: 1, name, args: args as api.Call['args'], ...(its !== undefined && { op: its }) });
const hears = (message: unknown) => heard(JSON.stringify(message)) !== null;

test('a message that changes its shape needs a new number', () => {
  const { API, SOCKET, MAX_MESSAGE, ends } = api;
  const now = { API, SOCKET, MAX_MESSAGE, calls, events, ends, fromBrowser, fromServer };
  assert.deepEqual(
    JSON.parse(JSON.stringify(now)),
    JSON.parse(readFileSync(written, 'utf8')),
    'What a browser and Appliance say to each other is not as in serve-api.json. Raise API, then write it there.'
  );
  assert.equal(SOCKET, '/api/v1/socket');
});

test('there are these calls, and no others', () => {
  assert.deepEqual(
    Object.entries(calls).map(([name, { changes }]) => [name, changes]),
    [
      ['catalogue.browse', false],
      ['catalogue.installed', false],
      ['catalogue.install', true],
      ['catalogue.open', true],
      ['catalogue.stop', true],
      ['ops.result', false],
      ['session.end', false],
    ]
  );
  // What every object has, and what the desktop has for itself.
  const never = ['__proto__', 'constructor', 'hasOwnProperty', 'toString', 'valueOf', '', 'catalogue', 'browse'];
  for (const name of [...never, 'catalogue.uninstall', 'Catalogue.browse', 'catalogue.browse ', 'shell', 'self.use'])
    for (const its of [undefined, op]) assert.equal(ask(name, {}, its), 'not-allowed', name);
});

test('a call takes its own arguments and nothing else', () => {
  assert.deepEqual(check(install), { name: install.name, args: install.args, op });
  assert.deepEqual(ask('catalogue.browse', {}), { name: 'catalogue.browse', args: {} });
  assert.deepEqual(ask('ops.result', { op }), { name: 'ops.result', args: { op } });

  const { id, version } = install.args;
  const wrong: unknown[] = [
    ...[undefined, null, 'journal', 1, true, [], [id, version, digest], {}],
    ...[
      { version, digest },
      { id, digest },
      { id, version },
    ],
    ...[{ id: null }, { id: [id] }, { version: 1 }].map((its) => ({ ...install.args, ...its })),
    ...[
      '',
      '0a'.repeat(32),
      `${digest}0`,
      digest.slice(1),
      digest.toUpperCase(),
      `sha256:${'0A'.repeat(32)}`,
      `${digest}\n`,
      `--${digest}`,
      1,
    ].map((digest) => ({
      ...{ id, version, digest },
    })),
    ...['source', 'consent', 'accepted', 'needs', 'unknown', 'toString'].map((more) => ({
      ...install.args,
      [more]: true,
    })),
    JSON.parse(`{"id":"${id}","version":"${version}","digest":"${digest}","__proto__":{}}`),
    // Has them, but not itself.
    Object.create(install.args),
    ...['v'.repeat(101), '', '--accept-unknown-publisher', '1\n--grant-selection', '-1', '1 2', '1\n', '1\0', '1/2']
      // The command could take some of these for a consent.
      .map((version) => ({ id, version, digest })),
  ];
  for (const args of wrong) assert.equal(ask('catalogue.install', args, op), 'bad-request', JSON.stringify(args));
  for (const version of ['1', '1.2.0', '2.0.0-beta.1+build_5', 'v'.repeat(100)])
    assert.equal(typeof ask('catalogue.install', { id, version, digest }, op), 'object', version);
  for (const name of ['catalogue.browse', 'catalogue.installed', 'session.end'])
    for (const args of [null, [], { id }]) assert.equal(ask(name, args), 'bad-request', name);
});

test('an id is one that the Catalogue could have', () => {
  const opens = (id: string) => typeof ask('catalogue.open', { id }, op) !== 'string';
  for (const id of ['a', 'journal', 'notes-suite', 'io.example.notes-2', 'a'.repeat(200)]) assert.ok(opens(id), id);
  const never = ['', '-', '--json', '-a', 'a-', 'a--b', '.', '..', '../a', 'a/b', 'a\\b', 'A', 'a b', ' a', 'a\n', 'é'];
  for (const id of [...never, 'a\0', 'https://a.example/a.zip', 'a'.repeat(201)]) assert.ok(!opens(id), id);
  // One that nearly fits is refused as fast.
  const began = performance.now();
  assert.ok(!opens(`${'a-'.repeat(99)}a!`));
  assert.ok(performance.now() - began < 1000);
});

test('what changes something has a number to ask for later, and only that', () => {
  for (const [name, { changes }] of Object.entries(calls)) {
    const args =
      name === 'ops.result' ? { op } : { id: 'journal', ...(name.endsWith('install') && { version: '1', digest }) };
    const its = /install$|open$|stop$|ops/.test(name) ? args : {};
    assert.equal(typeof ask(name, its, changes ? op : undefined), 'object', name);
    assert.equal(ask(name, its, changes ? undefined : op), 'bad-request', name);
    // Whoever has a call that was not heard here gets the same answer.
    for (const wrong of ['', 'x', `${op}A`]) assert.equal(ask(name, its, wrong), 'bad-request', `${name}, ${wrong}`);
  }
});

test('from a browser come these two messages', () => {
  assert.deepEqual(heard(JSON.stringify(install)), install);
  assert.deepEqual(heard(JSON.stringify(hello)), hello);
  assert.ok(hears({ ...hello, with: { session: b32 } }));
  assert.ok(hears({ ...hello, with: { code: 'a.b-c', state: b32 } }));
  assert.ok(hears({ ...hello, open: op }));
  assert.ok(hears({ ...hello, fresh: true }));
  assert.ok(!hears({ ...hello, fresh: false }));

  for (const message of ['', 'null', '1', '[]', '{}', '{', 'hello', '[{"is":"hello"}]'])
    assert.equal(heard(message), null);
  // What only Appliance says, it does not hear.
  for (const is of Object.keys(fromServer)) assert.ok(!hears({ ...install, is }), is);
  for (const id of [-1, 1.5, 2 ** 53, '1', null]) assert.ok(!hears({ ...install, id }), String(id));
  for (const its of ['', 'A'.repeat(21), 'A'.repeat(23), `${'A'.repeat(21)}=`, 1, null])
    assert.ok(!hears({ ...install, op: its }), String(its));
  assert.ok(!hears({ ...install, consent: {} }));
});

test('a message that is too long is not even read', () => {
  // Its last character is two bytes.
  const long = (length: number) => JSON.stringify({ ...install, args: `${'a'.repeat(length)}é` });
  const room = api.MAX_MESSAGE - Buffer.byteLength(long(0));
  assert.notEqual(heard(long(room)), null);
  assert.equal(heard(long(room + 1)), null);
});

test('bytes are written in one way', () => {
  const last = (count: number) =>
    [...'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_'].filter((end) => {
      const text = 'B'.repeat(Math.floor((count * 4) / 3)) + end;
      const is = Buffer.from(text, 'base64url').toString('base64url') === text;
      const its = {
        16: { ...install, op: text },
        32: { ...hello, key: { ...hello.key, x: text } },
        64: { ...hello, proof: text },
      }[count];
      assert.equal(hears(its), is, `${count} bytes that end in ${end}`);
      return is;
    }).length;
  assert.deepEqual([16, 32, 64].map(last), [4, 16, 4]);
});

test('a key comes without its private half', () => {
  const { key } = hello;
  for (const wrong of [
    { ...key, d: b32 },
    { ...key, ext: true },
    { ...key, kty: 'oct' },
    { ...key, crv: 'P-384' },
    { ...key, x: b32.slice(1) },
    { ...key, y: undefined },
    {},
    b32,
  ])
    assert.ok(!hears({ ...hello, key: wrong }), JSON.stringify(wrong));
  for (const open of ['', op.slice(1), `${op}A`, `${op.slice(1)}B`, b32, null, [op]])
    assert.ok(!hears({ ...hello, open }), JSON.stringify(open));
  for (const its of [
    {},
    { code: 'a' },
    { state: b32 },
    { code: 'a', state: b32, session: b32 },
    { code: 'a b', state: b32 },
  ])
    assert.ok(!hears({ ...hello, with: its }), JSON.stringify(its));
});

test('what a browser is told has no address but that of an open app', () => {
  const { returns } = calls['catalogue.browse'];
  const listing = {
    ...{ id: 'journal', name: 'Journal', version: '1', about: 'A diary.', license: 'MIT', publisher: 'Someone' },
    ...{ tier: 'known', categories: ['Writing'], digest },
  };
  assert.ok(fits(returns, { listings: [listing], stale: false, checked: new Date(0).toISOString() }));
  const { digest: _digest, ...without } = listing;
  assert.ok(!fits(returns, { listings: [without], stale: false }));
  assert.ok(!fits(returns, { listings: [{ ...listing, source: 'https://a.example/a.zip' }], stale: false }));

  const shows = (url: string) => fits(calls['catalogue.open'].returns, { url });
  for (const url of ['http://127.0.0.1:8080/', 'http://127.0.0.1:1/a/b?c#d']) assert.ok(shows(url), url);
  for (const url of [
    ...['https://127.0.0.1:80/', 'http://localhost:80/', 'http://127.0.0.1/', 'http://127.0.0.1:80', 'undefined'],
    ...['http://127.0.0.1:80@a.example/', 'http://127.0.0.1:080/', 'http://127.0.0.1:123456/', 'javascript:alert(1)'],
    ...[' http://127.0.0.1:80/', 'http://127.0.0.1:80/ a', 'http://127.0.0.1:80/\n', 'http://127.0.0.10:80/'],
  ])
    assert.ok(!shows(url), url);
});

test('an error is one of these, and says no more than it has to', () => {
  const { result } = fromServer;
  const fails = (error: object) => fits(result, { is: 'result', id: 1, error });
  const plain = [
    ...['not-allowed', 'bad-request', 'stale-catalogue', 'not-listed', 'not-installed', 'ambiguous', 'no-page'],
    ...['changed', 'busy', 'unavailable', 'unreachable', 'too-many', 'unknown', 'failed'],
  ];
  for (const code of plain) {
    assert.ok(fails({ code }), code);
    for (const more of [{ why: '' }, { about: 'needs' }]) assert.ok(!fails({ code, ...more }), code);
  }
  assert.ok(!fails({ code: 'other' }));

  for (const about of ['publisher', 'needs', 'unvouched']) assert.ok(fails({ code: 'needs-computer', about }), about);
  for (const wrong of [{}, { about: 'other' }, { about: 'needs', needs: ['egress:a.example'] }, { why: '' }])
    assert.ok(!fails({ code: 'needs-computer', ...wrong }), JSON.stringify(wrong));

  assert.ok(!fits(result, { is: 'result', id: 1 }));
  assert.ok(!fits(result, { is: 'result', id: 1, value: null, error: { code: 'busy' } }));
});

test('an event has what belongs to it', () => {
  const tells = (name: unknown, data?: unknown) => fits(fromServer.event, { is: 'event', name, data });
  const all: [string, object][] = [
    ['installed.changed', {}],
    ['op.done', { op }],
    ['session.ending', { minutes: 5 }],
  ];
  assert.deepEqual(
    all.map(([name]) => name),
    Object.keys(events)
  );
  for (const [name, data] of all) {
    assert.ok(tells(name, data), name);
    for (const [other, its] of all) if (other !== name) assert.ok(!tells(name, its), `${name} with that of ${other}`);
    assert.ok(!tells(name), name);
  }
  assert.ok(!tells(['op.done'], { op }));
});

test('each plain shape takes its own values only', () => {
  const values = [undefined, null, true, false, 0, 1, -1, 1.5, NaN, '', 'a', 'null', 'true', [], ['a'], {}];
  const takes = (shape: api.Shape) => values.filter((value) => fits(shape as never, value));
  assert.deepEqual(takes({ is: 'any' }), values.slice(1), 'what is not there is not sent');
  assert.deepEqual(takes({ is: 'nothing' }), [null]);
  assert.deepEqual(takes({ is: 'yes' }), [true]);
  assert.deepEqual(takes({ is: 'flag' }), [true, false]);
  assert.deepEqual(takes({ is: 'whole' }), [0, 1]);
  assert.deepEqual(takes({ is: 'text' }), ['', 'a', 'null', 'true']);
  assert.deepEqual(takes({ is: 'one', of: ['a', 'true'] }), ['a', 'true']);
});

test('what a person compares can be read in one way', () => {
  const shows = (fingerprint: string) => fits(fromServer.wait, { is: 'wait', fingerprint });
  assert.ok(shows('K7QM-2XTR'));
  for (const wrong of ['K7QM2XTR', 'k7qm-2xtr', 'K7QM-2XT', 'I7QM-2XTR', 'L7QM-2XTR', 'O7QM-2XTR', 'U7QM-2XTR'])
    assert.ok(!shows(wrong), wrong);
});

test('the page can read this too', () => {
  const source = readFileSync(new URL('../src/serve/api.ts', import.meta.url), 'utf8');
  assert.doesNotMatch(source, /^import|\bprocess\b|\bBuffer\b/m);
});
