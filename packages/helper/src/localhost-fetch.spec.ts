import { execFile, execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import * as http from 'node:http';
import * as https from 'node:https';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { promisify } from 'node:util';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { localhostLookup } from './localhost-fetch.js';

const folder = mkdtempSync(path.join(tmpdir(), 'appliance-names-'));
const [key, cert] = ['key.pem', 'cert.pem'].map((name) => path.join(folder, name));
const NAME = 'api.appliance.localhost';
const servers: http.Server[] = [];
let four: number;
let six: number;
let tls: number;
let proxy: number;

/** Says what it was asked, and redirects where its path says so. */
const answer: http.RequestListener = (request, response) => {
  const url = new URL(request.url!, 'http://any');
  const to = url.searchParams.get('to');
  let body = '';
  request.on('data', (part) => (body += part));
  request.on('end', () => {
    if (to) return response.writeHead(Number(url.searchParams.get('status') ?? 302), { location: to }).end();
    const { host, authorization } = request.headers;
    response.end(JSON.stringify({ host, method: request.method, path: url.pathname, body, authorization }));
  });
};

async function serve(server: http.Server, host: string, port = 0): Promise<number> {
  servers.push(server);
  await new Promise<void>((done, failed) => server.once('error', failed).listen(port, host, done));
  return (server.address() as AddressInfo).port;
}

/** A server at ::1 only, with a port that nobody has at 127.0.0.1 either. */
async function serveSix(): Promise<number> {
  for (let tries = 1; ; tries++) {
    const other = http.createServer();
    const port = await serve(other, '127.0.0.1');
    try {
      return await serve(http.createServer(answer), '::1', port);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EADDRINUSE' || tries === 20) throw error;
    } finally {
      await new Promise((done) => other.close(done));
    }
  }
}

beforeAll(async () => {
  const names = ['-subj', '/CN=test', '-addext', `subjectAltName=DNS:${NAME}`];
  const made = ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '2', '-keyout', key, '-out', cert, ...names];
  execFileSync('openssl', made, { stdio: 'ignore' });
  four = await serve(http.createServer(answer), '127.0.0.1');
  tls = await serve(https.createServer({ key: readFileSync(key), cert: readFileSync(cert) }, answer), '127.0.0.1');
  proxy = await serve(
    http.createServer((_request, response) => response.writeHead(418).end('the proxy')),
    '127.0.0.1'
  );
  six = await serveSix();
});

afterAll(() => {
  for (const server of servers) server.close();
  rmSync(folder, { recursive: true });
});

type Ask = [url: string, init?: object, how?: 'request'];
interface Result {
  status?: number;
  url?: string;
  text?: string;
  error?: string;
}

describe.each(['node', 'bun'])('requests to local names in %s', (runtime) => {
  async function run(asks: Ask[], trusted = true) {
    const address = `http://127.0.0.1:${proxy}`;
    const env: NodeJS.ProcessEnv = { ...process.env, no_proxy: 'example.test' };
    for (const name of ['http_proxy', 'https_proxy']) env[name] = env[name.toUpperCase()] = address;
    delete env.NO_PROXY;
    delete env.NODE_EXTRA_CA_CERTS;
    if (trusted) env.NODE_EXTRA_CA_CERTS = cert;
    const fixture = path.join(import.meta.dirname, 'localhost-fetch-fixture.mjs');
    const { stdout } = await promisify(execFile)(runtime, [fixture, JSON.stringify(asks)], { env, timeout: 20_000 });
    return JSON.parse(stdout) as { results: Result[]; stopped: unknown[]; asked: string[]; proxies: (string | null)[] };
  }
  const heard = (result: Result) => JSON.parse(result.text ?? 'null');

  it('go to this computer, without a lookup or a proxy', async () => {
    const post = { method: 'POST', body: 'hello', headers: { authorization: 'x' } };
    const { results, asked, proxies } = await run([
      [`http://${NAME}:${four}/a`],
      [`http://${NAME}:${four}/a`, post],
      [`http://${NAME}:${four}/a`, post, 'request'],
      [`http://not.known.anywhere.localhost:${four}/a`],
    ]);
    const posted = { host: `${NAME}:${four}`, method: 'POST', path: '/a', body: 'hello', authorization: 'x' };
    expect(heard(results[0])).toEqual({ host: `${NAME}:${four}`, method: 'GET', path: '/a', body: '' });
    expect(results[0].url).toBe(`http://${NAME}:${four}/a`);
    expect(heard(results[1])).toEqual(posted);
    expect(heard(results[2])).toEqual(posted);
    expect(heard(results[3]).host).toBe(`not.known.anywhere.localhost:${four}`);
    expect(asked).toEqual([]);
    // The proxy stays set for everything else.
    // Windows takes both names for one.
    expect(proxies).toEqual(['example.test', process.platform === 'win32' ? 'example.test' : null]);
  });

  it('go to ::1 where 127.0.0.1 refuses', async () => {
    const post: Ask = [`http://${NAME}:${six}/a`, { method: 'POST', body: 'hello' }];
    const { results } = await run([post, [...post, 'request'] as unknown as Ask]);
    for (const result of results) expect(heard(result)).toMatchObject({ host: `${NAME}:${six}`, body: 'hello' });
  });

  it('end when they are stopped, also while their body is read', async () => {
    const { stopped } = await run([]);
    const [early, late] = [
      ['AbortError', true],
      ['TimeoutError', true],
    ];
    expect(stopped).toEqual([early, early, late, late]);
  });

  it('are the only ones that change', async () => {
    const others: Ask[] = ['applocalhost.invalid', 'api.localhost.invalid'].map((name) => [`http://${name}:${four}/`]);
    const { results } = await run([...others, [`http://127.0.0.1:${four}/`]]);
    // Bun takes the proxy, and Node finds nothing.
    for (const result of results.slice(0, 2))
      expect(result.status ?? result.error).toBe(runtime === 'bun' ? 418 : 'ENOTFOUND');
  });

  it('check a certificate against the name', async () => {
    const right: Ask = [`https://${NAME}:${tls}/a`];
    const { results } = await run([right, [`https://other.appliance.localhost:${tls}/a`]]);
    expect(heard(results[0]).host).toBe(`${NAME}:${tls}`);
    expect(results[1].error).toBe('ERR_TLS_CERT_ALTNAME_INVALID');
    const untrusted = await run([right], false);
    expect(untrusted.results[0].error).toBe('DEPTH_ZERO_SELF_SIGNED_CERT');
  });

  it.each([
    [302, 'GET', ''],
    [303, 'GET', ''],
    [307, 'POST', 'hello'],
    [308, 'POST', 'hello'],
  ])('send a request on after a %d', async (status, method, body) => {
    const url = `http://${NAME}:${four}/?status=${status}&to=/b`;
    const post = { method: 'POST', body: 'hello' };
    const { results } = await run([
      [url, post],
      [url, post, 'request'],
    ]);
    for (const result of results) expect(heard(result)).toMatchObject({ path: '/b', method, body });
  });

  it('follow a redirect with the name of its own host', async () => {
    const other = `http://other.appliance.localhost:${four}/b`;
    const from = (to: string, status = 302) => `http://${NAME}:${four}/?status=${status}&to=${encodeURIComponent(to)}`;
    const post = { method: 'POST', body: 'hello', headers: { authorization: 'x' } };
    const { results } = await run([
      [from('/b')],
      [from(other), post],
      [from('/b', 307), post],
      [from(other), { redirect: 'manual' }],
      [from(other), { redirect: 'error' }],
      [from(`http://127.0.0.1:${four}/b`, 307), post],
    ]);
    expect(heard(results[0])).toMatchObject({ host: `${NAME}:${four}`, path: '/b' });
    expect(heard(results[1])).toEqual({
      host: `other.appliance.localhost:${four}`,
      method: 'GET',
      path: '/b',
      body: '',
    });
    expect(results[1].url).toBe(other);
    expect(heard(results[2])).toMatchObject({ method: 'POST', body: 'hello', authorization: 'x' });
    expect(results[3].status).toBe(302);
    expect(results[4].error).toBeDefined();
    // Bun's way to an address is through the proxy here, as without us.
    if (runtime === 'node')
      expect(heard(results[5])).toEqual({ host: `127.0.0.1:${four}`, method: 'POST', path: '/b', body: 'hello' });
    else expect(results[5].status).toBe(418);
  });
});

describe('the lookup', () => {
  const look = (name: string, options: object) =>
    new Promise((done) => localhostLookup(name, options, (...result: unknown[]) => done(result.slice(1))));

  it.each([
    [
      { all: true },
      [
        [
          { address: '127.0.0.1', family: 4 },
          { address: '::1', family: 6 },
        ],
      ],
    ],
    [{ all: true, family: 6 }, [[{ address: '::1', family: 6 }]]],
    [{}, ['127.0.0.1', 4]],
    [{ family: 'IPv6' }, ['::1', 6]],
  ])('answers %j from this computer alone', async (options, answered) => {
    expect(await look(NAME, options)).toEqual(answered);
  });
});
