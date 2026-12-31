import { beforeEach, expect, it, vi } from 'vitest';

const { invoke } = vi.hoisted(() => ({ invoke: vi.fn() }));
vi.mock('@tauri-apps/api/core', () => ({
  invoke,
  Channel: class {
    constructor(readonly onmessage: (part: unknown) => void) {}
  },
}));

const URL_ = 'http://api.appliance.localhost:8081/api/v1/projects?a=b';
const original = vi.fn(async () => new Response('the web view'));
let send: (part: unknown) => void;
const calls = (command: string) => invoke.mock.calls.filter(([name]) => name === command).map(([, args]) => args);
const bytes = (text: string) => new TextEncoder().encode(text).buffer;
const head = (status = 200) => ({ status, statusText: 'Fine', headers: [['x-own', '1']] });
const settled = () => new Promise((done) => setTimeout(done));

async function install(userAgent = 'Macintosh') {
  vi.resetModules();
  vi.stubGlobal('window', { fetch: original, location: { href: 'tauri://localhost/', origin: 'tauri://localhost' } });
  vi.stubGlobal('navigator', { userAgent });
  (await import('./local-names')).findLocalNames();
  return (...args: Parameters<typeof fetch>) => window.fetch(...args);
}

beforeEach(() => {
  vi.clearAllMocks();
  invoke.mockImplementation(async (command, args) => {
    if (command !== 'local_name_request') return;
    send = args.onPart.onmessage;
    return 7;
  });
});

it('hands a request over as it is, and gives the answer back', async () => {
  const fetch = await install();
  expect(calls('local_name_stop')).toEqual([undefined]);
  const asked = fetch(URL_, { method: 'POST', headers: { signature: 's' }, body: 'hé' });
  await settled();
  const [{ asked: request }] = calls('local_name_request');
  expect(request).toMatchObject({ url: URL_, method: 'POST', body: btoa('h\xc3\xa9') });
  expect(Object.fromEntries(request.headers)).toMatchObject({
    signature: 's',
    origin: 'tauri://localhost',
    'user-agent': 'Macintosh',
  });
  send(head(201));
  const response = await asked;
  expect([response.status, response.statusText, response.headers.get('x-own')]).toEqual([201, 'Fine', '1']);
  send(bytes('{"a":'));
  send(bytes('1}'));
  send(null);
  expect(await response.json()).toEqual({ a: 1 });
  expect(original).not.toHaveBeenCalled();
});

it('leaves all other requests to the web view', async () => {
  const fetch = await install();
  const others = ['http://localhost:8081/', 'http://127.0.0.1:8081/', 'https://example.test/', '/assets/a.js'];
  for (const url of [
    ...others,
    'http://api.localhost.example.test/',
    'ipc://localhost/a',
    new URL('https://a.test/'),
  ]) {
    expect(await (await fetch(url, { method: 'GET' })).text()).toBe('the web view');
    expect(original).toHaveBeenLastCalledWith(url, { method: 'GET' });
  }
  expect(calls('local_name_request')).toEqual([]);
});

it('leaves everything to the web view on Windows', async () => {
  const fetch = await install('Mozilla/5.0 (Windows NT 10.0)');
  await fetch(URL_);
  expect(original).toHaveBeenCalledOnce();
  expect(invoke).not.toHaveBeenCalled();
});

it('gives the parts of a body as they come, until the page stops', async () => {
  const fetch = await install();
  const page = new AbortController();
  const asked = fetch(URL_, { signal: page.signal });
  await settled();
  send(head());
  const reader = (await asked).body!.getReader();
  send(bytes('one line'));
  expect(new TextDecoder().decode((await reader.read()).value)).toBe('one line');
  const next = reader.read();
  page.abort();
  await expect(next).rejects.toMatchObject({ name: 'AbortError' });
  await settled();
  expect(calls('local_name_stop')).toEqual([undefined, { number: 7 }]);
  send(bytes('too late'));
  send(null);
});

it('stops the request when nobody reads the answer any more', async () => {
  const fetch = await install();
  const asked = fetch(URL_);
  await settled();
  send(head());
  await (await asked).body!.cancel();
  await settled();
  expect(calls('local_name_stop')).toEqual([undefined, { number: 7 }]);
});

it('ends in an error like that of the web view', async () => {
  const fetch = await install();
  const failed = fetch(URL_);
  await settled();
  send({ error: 'refused' });
  await expect(failed).rejects.toEqual(new TypeError('Load failed'));

  const broken = fetch(URL_);
  await settled();
  send(head());
  send({ error: 'closed' });
  await expect((await broken).text()).rejects.toEqual(new TypeError('Load failed'));

  invoke.mockImplementation(async () => Promise.reject('only for the main window'));
  await expect(fetch(URL_)).rejects.toEqual(new TypeError('Load failed'));

  const late = new AbortController();
  late.abort();
  await expect(fetch(URL_, { signal: late.signal })).rejects.toMatchObject({ name: 'AbortError' });
});

it('asks for nothing before the requests of an earlier page have stopped', async () => {
  let stopped = () => {};
  invoke.mockImplementationOnce(() => new Promise<void>((done) => (stopped = done)));
  const fetch = await install();
  const page = new AbortController();
  void fetch(URL_).catch(() => {});
  const given = fetch(URL_, { signal: page.signal });
  await settled();
  expect(calls('local_name_request')).toEqual([]);
  page.abort();
  await expect(given).rejects.toMatchObject({ name: 'AbortError' });
  expect(calls('local_name_request')).toEqual([]);
  stopped();
  await settled();
  expect(calls('local_name_request')).toHaveLength(1);
});

it('sends nothing that was stopped at once', async () => {
  const fetch = await install();
  await settled();
  const page = new AbortController();
  const asked = fetch(URL_, { signal: page.signal });
  page.abort();
  await expect(asked).rejects.toMatchObject({ name: 'AbortError' });
  await settled();
  expect(calls('local_name_request')).toEqual([]);
});

it('can be stopped while it still reads what to send', async () => {
  const fetch = await install();
  const post = (signal: AbortSignal) =>
    fetch(URL_, { method: 'POST', body: new ReadableStream(), duplex: 'half', signal } as RequestInit);
  const page = new AbortController();
  const asked = post(page.signal);
  await settled();
  page.abort();
  await expect(asked).rejects.toMatchObject({ name: 'AbortError' });
  await expect(post(page.signal)).rejects.toMatchObject({ name: 'AbortError' });
  await expect(fetch(URL_, { redirect: 'error' })).rejects.toThrow(TypeError);
  expect(calls('local_name_request')).toEqual([]);
});

it('knows answers without a body', async () => {
  const fetch = await install();
  const looked = fetch(URL_, { method: 'HEAD' });
  await settled();
  send(head());
  send(null);
  const { body, url } = await looked;
  expect([body, url]).toEqual([null, URL_]);
  const asked = fetch(URL_, { method: 'DELETE' });
  await settled();
  send(head(204));
  send(null);
  expect((await asked).body).toBeNull();
});
