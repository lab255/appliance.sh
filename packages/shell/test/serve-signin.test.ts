import assert from 'node:assert/strict';
import { createHmac, generateKeyPairSync, sign, type KeyObject } from 'node:crypto';
import { test, type TestContext } from 'node:test';
import { fits, fromBrowser, fromServer, type Hello } from '../src/serve/api.ts';
import { lineOf } from '../src/serve/log.ts';
import { Sessions } from '../src/serve/sessions.ts';
import { ABOUT, AccountSignIn, CLIENT, ISSUER, KEYS, MOST_WAITING, WITHIN } from '../src/serve/signin.ts';
import { thisComputer } from '../src/serve/ways.ts';
import { ed25519, FakeAccount, seconds, write, type Claims, type Person } from './fake-account.ts';
import { freePort, get, goes, Key, Page, Recorder, serve, signedIn, token } from './serving.ts';

const HOUR = 60 * 60;
const BROWSER = 'key-1';
const REFUSED = /answered 400/;

async function start(t: TestContext) {
  const site = await FakeAccount.start(t);
  /** Who this computer is signed in as. */
  const computer = { subject: 'person-1' as string | null };
  const signIn = new AccountSignIn({
    way: thisComputer(),
    computer: async () => (computer.subject === null ? null : { subject: computer.subject, signIn: 'first' }),
    fetch: site.fetch,
  });
  /** From the first to the last, as one browser. */
  const all = async (person?: Person) => {
    const { code, state } = site.visit((await signIn.begin(BROWSER))!.url, person);
    return signIn.finish(BROWSER, { code, state });
  };
  /** The same, with one thing wrong in what the site says of the person. */
  const claiming = (change: Claims, header: Claims = {}) => {
    site.token = (claims) =>
      write({ ...site.header, ...header }, { ...claims, ...change }, ed25519(site.key.privateKey));
    return all();
  };
  return { site, computer, signIn, all, claiming };
}

test('a person who is signed in to the site can sign in as somebody else', async (t) => {
  const { site, signIn } = await start(t);
  const { url } = (await signIn.begin(BROWSER, undefined, true))!;
  // Else the site would send the same one back at once.
  assert.equal(new URL(url).searchParams.get('max_age'), '0');
  assert.equal(await signIn.finish(BROWSER, site.visit(url)), 'good');
});

test('a browser signs in as the account of this computer', async (t) => {
  const { site, signIn } = await start(t);
  const begun = (await signIn.begin(BROWSER))!;
  const address = new URL(begun.url);
  const { state, nonce, code_challenge, ...rest } = Object.fromEntries(address.searchParams);
  assert.equal(address.origin + address.pathname, `${ISSUER}/oauth2/authorize`);
  assert.deepEqual(rest, {
    response_type: 'code',
    client_id: 'appliance-desktop-web',
    // Letter by letter as it is registered.
    redirect_uri: 'http://localhost:43105/signin/return',
    // No name, no mail address, and nothing that lasts.
    scope: 'openid',
    max_age: '42870',
    code_challenge_method: 'S256',
  });
  for (const random of [state, nonce, code_challenge]) assert.match(random, /^[\w-]{43}$/);
  assert.equal(begun.state, state);
  assert.equal(new Set([state, nonce, code_challenge]).size, 3);
  assert.ok(fits(fromServer.signin, { is: 'signin', ...begun }));

  const its = site.visit(address.href);
  assert.ok(fits(fromBrowser.hello, new Key().hello(nonce, its)));
  assert.equal(await signIn.finish(BROWSER, its), 'good');
  const [{ headers, form }] = site.forms;
  assert.equal(headers.authorization, undefined);
  assert.deepEqual(Object.keys(form).sort(), ['client_id', 'code', 'code_verifier', 'grant_type', 'redirect_uri']);
  assert.equal(form.redirect_uri, rest.redirect_uri);
  assert.equal(token(form.code_verifier), code_challenge);
  assert.ok(!address.href.includes(form.code_verifier), 'the browser does not see it');
});

test('no two sign-ins have anything in common', async (t) => {
  const { signIn } = await start(t);
  const [one, two] = [await signIn.begin('a'), await signIn.begin('b')].map((its) => new URL(its!.url).searchParams);
  for (const name of ['state', 'nonce', 'code_challenge']) assert.notEqual(one.get(name), two.get(name));
});

test('another account is not let in, and is told apart from a sign-in that is not good', async (t) => {
  const { computer, all, claiming } = await start(t);
  assert.equal(await all({ subject: 'person-2' }), 'another account');
  const mail = { email: 'person@example.com', email_verified: true };
  assert.equal(await claiming({ sub: 'person-2', ...mail }), 'another account', 'whatever its mail address');
  assert.equal(await claiming({ sub: 'person-2', exp: seconds() - 1 }), 'not good', 'only if all else is right');
  assert.equal(await claiming({ sub: 'person-1', ...mail }), 'good');
  computer.subject = null;
  assert.equal(await claiming({}), 'not good', 'this computer is not signed in');
});

test('a token that is not made for this sign-in, by the site, is not good', async (t) => {
  const { site, claiming } = await start(t);
  // The same key, without a name.
  site.keys.push(site.key.publicKey.export({ format: 'jwk' }));
  assert.equal(await claiming({}), 'good');
  assert.equal(await claiming({ aud: [CLIENT], azp: CLIENT }), 'good');
  assert.equal(await claiming({ auth_time: seconds() - 12 * HOUR + 60 }), 'good');
  for (const typ of ['JWT', 'jwt']) assert.equal(await claiming({}, { typ }), 'good');
  const wrong: [string, Claims, Claims?][] = [
    ['for the app itself', { aud: 'appliance-desktop' }],
    ['for others, too', { aud: [CLIENT, 'appliance-desktop'] }],
    ['for nobody', { aud: undefined }],
    ['for none', { aud: [] }],
    ['got by another client', { azp: 'appliance-desktop' }],
    ['from another site', { iss: 'https://account.example/api/auth' }],
    ['from nearly this site', { iss: `${ISSUER}/` }],
    ['too old', { exp: seconds() - 1 }],
    ['without an end', { exp: undefined }],
    ['with an end that is no number', { exp: '9999999999' }],
    ['of another sign-in', { nonce: token('another') }],
    ['of no sign-in', { nonce: undefined }],
    ['signed in too long ago', { auth_time: seconds() - 12 * HOUR - 5 }],
    ['signed in who knows when', { auth_time: undefined }],
    ['signed in at a text', { auth_time: String(seconds()) }],
    ['about nobody', { sub: undefined }],
    ['about no name', { sub: '' }],
    ['about many', { sub: ['person-1'] }],
    ['an access token', {}, { typ: 'at+jwt' }],
    ['of many kinds', {}, { typ: ['JWT'] }],
    ['something else', {}, { typ: 'logout+jwt' }],
    ['with more to know', {}, { crit: ['more'], more: true }],
    ['by a key that is not there', {}, { kid: 'two' }],
    ['by no key', {}, { kid: undefined }],
  ];
  for (const [what, claims, header] of wrong) assert.equal(await claiming(claims, header), 'not good', what);
});

test('a token with another signature is not good', async (t) => {
  const { site, all } = await start(t);
  const [, own] = site.keys as { x: string }[];
  const rsa = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const other = generateKeyPairSync('ed25519');
  const ed448 = generateKeyPairSync('ed448');
  // The site has these, too, so the only thing wrong is the kind.
  site.keys.push(
    { ...rsa.publicKey.export({ format: 'jwk' }), kid: 'rsa', alg: 'RS256' },
    { ...generateKeyPairSync('x25519').publicKey.export({ format: 'jwk' }), kid: 'x25519' },
    { ...ed448.publicKey.export({ format: 'jwk' }), kid: 'ed448', alg: 'EdDSA' }
  );
  const byRsa = (text: string) => sign('sha256', Buffer.from(text), rsa.privateKey);
  const hmac = (secret: string | Buffer) => (text: string) => createHmac('sha256', secret).update(text).digest();
  const pem = (key: KeyObject) => key.export({ type: 'spki', format: 'pem' });
  const good = (claims: Claims) => write(site.header, claims, ed25519(site.key.privateKey));
  const tokens: [string, (claims: Claims) => unknown][] = [
    ['none', (claims) => write({ alg: 'none' }, claims, () => Buffer.alloc(0))],
    ['none, with a key', (claims) => write({ alg: 'none', kid: 'one' }, claims, () => Buffer.alloc(0))],
    ['no signature', (claims) => write(site.header, claims, () => Buffer.alloc(0))],
    ['RS256', (claims) => write({ alg: 'RS256', kid: 'rsa' }, claims, byRsa)],
    ['RS256, called EdDSA', (claims) => write({ alg: 'EdDSA', kid: 'rsa' }, claims, byRsa)],
    ['EdDSA, called RS256', (claims) => write({ alg: 'RS256', kid: 'one' }, claims, ed25519(site.key.privateKey))],
    ['a key of another kind', (claims) => write({ alg: 'EdDSA', kid: 'x25519' }, claims, ed25519(other.privateKey))],
    ['a longer key', (claims) => write({ alg: 'EdDSA', kid: 'ed448' }, claims, ed25519(ed448.privateKey))],
    ['HS256 with the text of the key', (claims) => write({ alg: 'HS256', kid: 'one' }, claims, hmac(own.x))],
    [
      'HS256 with the bytes of the key',
      (claims) => write({ alg: 'HS256', kid: 'one' }, claims, hmac(Buffer.from(own.x, 'base64url'))),
    ],
    [
      'HS256 with the file of the key',
      (claims) => write({ alg: 'HS256', kid: 'one' }, claims, hmac(pem(site.key.publicKey))),
    ],
    ['another key', (claims) => write(site.header, claims, ed25519(other.privateKey))],
    [
      'its own key',
      (claims) =>
        write(
          { ...site.header, jwk: other.publicKey.export({ format: 'jwk' }), jku: 'https://elsewhere.example/keys' },
          claims,
          ed25519(other.privateKey)
        ),
    ],
    [
      'changed after',
      (claims) => {
        const [header, , signature] = good({ ...claims, sub: 'person-2' }).split('.');
        return [header, good(claims).split('.')[1], signature].join('.');
      },
    ],
    ['a part more', (claims) => `${good(claims)}.more`],
    ['a part less', (claims) => good(claims).split('.').slice(0, 2).join('.')],
    ['no object', () => 'bnVsbA.bnVsbA.AA'],
    ['no token', () => undefined],
    ['no text', () => ({})],
  ];
  assert.equal(await all(), 'good');
  for (const [what, its] of tokens) {
    site.token = its;
    assert.equal(await all(), 'not good', what);
  }
  site.token = good;
  assert.equal(await all(), 'good');
  for (const keys of [[], [null], {}, undefined]) {
    site.keys = keys as unknown[];
    assert.equal(await all(), 'not good', `the keys are ${JSON.stringify(keys)}`);
  }
});

test('a sign-in is good once, for the browser that started it', async (t) => {
  const { site, signIn } = await start(t);
  const begin = async (key = BROWSER) => site.visit((await signIn.begin(key))!.url);
  const one = await begin();
  assert.equal(await signIn.finish(BROWSER, one), 'good');
  assert.equal(await signIn.finish(BROWSER, one), 'not good', 'the same again');
  const two = await begin();
  await assert.rejects(signIn.finish(BROWSER, { ...one, state: two.state }), REFUSED, 'a code that was used');

  // A page of something else sends this browser back with the code of its own sign-in.
  const forged = await begin('key-2');
  const mine = await begin();
  const before = site.forms.length;
  assert.equal(await signIn.finish(BROWSER, forged), 'not good');
  assert.equal(await signIn.finish('key-2', forged), 'not good', 'it was tried');
  assert.equal(await signIn.finish(BROWSER, { ...mine, state: token('guess') }), 'not good');
  assert.equal(site.forms.length, before, 'the site is not even asked');
  assert.equal(await signIn.finish(BROWSER, mine), 'good');

  // With the state of its own, the code of another does not fit.
  const [its, own] = [await begin('key-2'), await begin()];
  await assert.rejects(signIn.finish(BROWSER, { ...its, state: own.state }), REFUSED);
});

test('a sign-in goes on with the ticket it began with, and the site does not see it', async (t) => {
  const { site, signIn } = await start(t);
  const [one, two] = ['ticket-one', 'ticket-two'];
  for (const [first, then, is] of [
    [one, one, 'good'],
    [one, two, 'not good'],
    [one, undefined, 'not good'],
    [undefined, one, 'not good'],
  ] as const) {
    const { url, state } = (await signIn.begin(BROWSER, first))!;
    assert.ok(!url.includes('ticket') && !state.includes('ticket'));
    assert.equal(await signIn.finish(BROWSER, site.visit(url), then), is, `${first}, ${then}`);
  }
  assert.ok(!JSON.stringify(site.forms).includes('ticket'));
});

test('a sign-in takes five minutes at most', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.UTC(2026, 0, 1) });
  const { site, signIn } = await start(t);
  for (const [time, is] of [
    [WITHIN - 1, 'good'],
    [WITHIN, 'not good'],
  ] as const) {
    const { url } = (await signIn.begin(BROWSER))!;
    // The oldest one that the site lets through without asking who it is.
    const at = seconds() - Number(new URL(url).searchParams.get('max_age'));
    const { code, state } = site.visit(url, is === 'good' ? { at } : {});
    t.mock.timers.tick(time);
    assert.equal(await signIn.finish(BROWSER, { code, state }), is);
  }
});

test('five are at it at most, each browser once', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.UTC(2026, 0, 1) });
  const { site, signIn } = await start(t);
  const first = site.visit((await signIn.begin('key-1'))!.url);
  for (let n = 2; n <= MOST_WAITING; n++) assert.ok(await signIn.begin(`key-${n}`));
  assert.equal(await signIn.begin('key-6'), null);
  // One that loads its page again takes no more room, and its first try is over.
  const again = site.visit((await signIn.begin('key-1'))!.url);
  assert.equal(await signIn.finish('key-1', first), 'not good');
  assert.equal(await signIn.begin('key-6'), null);
  assert.equal(await signIn.finish('key-1', again), 'good');
  assert.ok(await signIn.begin('key-6'));
  assert.equal(await signIn.begin('key-7'), null);
  t.mock.timers.tick(WITHIN);
  assert.ok(await signIn.begin('key-7'));
});

test('whoever is at it has to begin again if a key may be known', async (t) => {
  const { site, signIn } = await start(t);
  const code = site.visit((await signIn.begin('key-1'))!.url);
  await signIn.begin('key-2');
  assert.deepEqual(signIn.forget(), ['key-1', 'key-2']);
  assert.equal(await signIn.finish('key-1', code), 'not good');
  assert.deepEqual(signIn.forget(), []);
});

test('for a browser that has no place the site is not asked', async (t) => {
  const { site, signIn } = await start(t);
  // One that the site did not answer has no place, either.
  site.instead = { '/.well-known/openid-configuration': { status: 500 } };
  for (let n = 0; n < MOST_WAITING; n++) await assert.rejects(signIn.begin(`other-${n}`));
  site.instead = {};
  site.asked.length = 0;
  // All at once, too.
  const begun = await Promise.all(Array.from({ length: MOST_WAITING + 3 }, (_, n) => signIn.begin(`key-${n}`)));
  assert.equal(begun.filter((one) => one).length, MOST_WAITING);
  assert.equal(site.asked.length, MOST_WAITING);
});

test('only the account site is asked, whatever anyone says', async (t) => {
  const { site, signIn, all } = await start(t);
  const state = token('a state');
  // A browser has no way to name an address.
  const hello = new Key().hello('nonce', { code: 'code', state });
  assert.ok(fits(fromBrowser.hello, hello));
  for (const name of ['iss', 'token_endpoint', 'redirect_uri'])
    assert.ok(
      !fits(fromBrowser.hello, { ...hello, with: { code: 'code', state, [name]: 'https://elsewhere.example' } })
    );

  assert.equal(await all(), 'good');
  assert.deepEqual(site.asked, [ABOUT, ABOUT, `${ISSUER}/oauth2/token`, KEYS]);
  const { about } = site;
  const { code, state: its } = site.visit((await signIn.begin(BROWSER))!.url);
  for (const elsewhere of [
    'https://elsewhere.example/token',
    'http://account.able.online/api/auth/oauth2/token',
    'https://account.able.online.elsewhere.example/token',
    'https://account.able.online@elsewhere.example/token',
    'https://account.able.online:8443/token',
    '/api/auth/oauth2/token',
    undefined,
  ]) {
    site.about = { ...about, authorization_endpoint: elsewhere };
    await assert.rejects(signIn.begin('key-2'), String(elsewhere));
    site.about = { ...about, token_endpoint: elsewhere };
    const { code, state } = site.visit((await signIn.begin('key-2'))!.url);
    await assert.rejects(signIn.finish('key-2', { code, state }), String(elsewhere));
  }
  site.about = { ...about, issuer: 'https://elsewhere.example' };
  await assert.rejects(signIn.begin('key-2'));
  await assert.rejects(signIn.finish(BROWSER, { code, state: its }));
  assert.equal(site.forms.length, 1);
  assert.deepEqual([...new Set(site.asked)], [ABOUT, `${ISSUER}/oauth2/token`, KEYS]);
});

test('a site that sends elsewhere, or answers with an error, is not followed', async (t) => {
  const { site, all } = await start(t);
  const good = JSON.stringify({ ...site.about, keys: site.keys });
  for (const path of ['/.well-known/openid-configuration', '/api/auth/oauth2/token', '/api/auth/jwks'])
    for (const answer of [
      // This one would send the code along.
      { status: 307, headers: { location: '/elsewhere' } },
      { status: 500, body: good },
      { status: 200, body: 'not JSON' },
    ]) {
      site.instead = { [path]: answer, '/elsewhere': { status: 200, body: good } };
      await assert.rejects(all(), `${path} ${answer.status}`);
    }
  site.instead = {};
  assert.equal(await all(), 'good');
});

test('a site that does not answer is not waited for', async (t) => {
  const site = await FakeAccount.start(t);
  const silent: typeof fetch = (_address, how) => site.fetch(`${ISSUER}/silent`, how);
  site.instead = { '/api/auth/silent': null };
  const signIn = new AccountSignIn({ way: thisComputer(), computer: async () => null, fetch: silent, within: 50 });
  await assert.rejects(signIn.begin(BROWSER), { name: 'TimeoutError' });
});

test('over the wires: a person signs in, and the log holds no secret', async (t) => {
  const site = await FakeAccount.start(t);
  const way = thisComputer(await freePort());
  const log: string[] = [];
  const errors: string[] = [];
  const sessions = new Sessions({
    way,
    store: new Recorder(),
    signIn: new AccountSignIn({
      way,
      computer: async () => ({ subject: 'person-1', signIn: 'first' }),
      fetch: site.fetch,
    }),
    account: signedIn(),
    ask: async () => true,
    tell: async () => undefined,
    changed: () => undefined,
    log: (entry) => log.push(lineOf(entry, new Date())),
    broke: (error) => errors.push((error as Error).message),
  });
  await serve(t, { way, welcome: sessions.welcome, delivered: sessions.delivered });
  const key = new Key();
  const ticket = sessions.ticket();
  await get(way, `/?open=${ticket}`, goes);
  const connect = async (its?: Hello['with']) => {
    const page = new Page(way);
    const { nonce } = await page.next('challenge');
    page.send(key.hello(nonce, its, way.origin, ticket));
    return page;
  };
  const visit = async (person?: Person) => {
    const page = await connect();
    const { url } = await page.next('signin');
    page.socket.close();
    return site.visit(url, person);
  };

  const other = await connect(await visit({ subject: 'person-2' }));
  assert.equal((await other.next('end')).why, 'other-account');
  const its = await visit();
  const page = await connect(its);
  const { session } = await page.next('ready');
  const late = await connect(its);
  assert.equal((await late.next('end')).why, 'try-later');
  // Somebody else signs in with the browser that has a yes, so the next time the person is asked again.
  const third = await connect(await visit({ subject: 'person-2' }));
  assert.equal((await third.next('end')).why, 'other-account');
  await (await connect(await visit())).next('ready');
  site.instead = { '/api/auth/jwks': { status: 500 } };
  const broken = await connect(await visit());
  assert.equal((await broken.next('end')).why, 'try-later');

  const code = key.code;
  assert.deepEqual(
    log.map((line) => line.split(' ').slice(1).join(' ')),
    [
      ...['sent to sign in', 'another account'],
      ...['sent to sign in', 'asked for a yes', 'yes', 'session', 'sign-in not good'],
      ...['sent to sign in', 'session over (other-account)', 'another account'],
      ...['sent to sign in', 'asked for a yes', 'yes', 'session'],
      ...['sent to sign in', 'sign-in failed'],
    ].map((what) => `A browser ${code} ${what}`)
  );
  assert.deepEqual(errors, ['the account site answered 500']);
  const written = [...log, ...errors].join('\n');
  assert.ok(site.secrets.length > 9);
  for (const secret of [...site.secrets, session, ticket, 'person-', 'http']) assert.ok(!written.includes(secret));
});
