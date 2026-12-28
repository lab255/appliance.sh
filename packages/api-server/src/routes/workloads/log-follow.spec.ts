import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import * as fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo, Socket } from 'node:net';
import * as os from 'node:os';
import * as path from 'node:path';
import { logServer } from '../../../test/log-server';

/** How the cluster answers, by the name of the pod. */
const pods: Record<string, (res: http.ServerResponse) => void> = {
  talks: (res) => {
    res.write('line\n');
    const timer = setInterval(() => res.write('line\n'), 5);
    res.on('close', () => clearInterval(timer));
  },
  // No answer before there is a first line.
  quiet: () => {},
  opened: (res) => res.flushHeaders(),
  finishes: (res) => res.end('one\ntwo\n'),
  breaks: (res) => {
    res.write('line\n');
    setTimeout(() => res.destroy(), 20);
  },
  refuses: (res) => res.destroy(),
  missing: (res) => res.writeHead(404, { 'content-type': 'application/json' }).end('{"code":404}'),
};

let cluster: http.Server;
let asked: number;
let requests: Set<http.ServerResponse>;
let sockets: Set<Socket>;

let folder: string;

interface Running {
  port: number;
  /** Stops it with the logs that are open. */
  stop: () => Promise<void>;
  /** Fails if it is not the server of the beginning any more. */
  check: () => void;
  kill: () => void;
}

/** What this test runs in. Its HTTP client listens to errors that nobody else does. */
async function inNode(): Promise<Running> {
  const server = logServer();
  await once(server, 'listening');
  const kill = () => {
    server.close();
    server.closeAllConnections();
  };
  const stop = async () => {
    const closed = once(server, 'close');
    kill();
    await closed;
  };
  return { port: (server.address() as AddressInfo).port, stop, check: () => {}, kill };
}

/**
 * What the server in a VM runs in. It has an HTTP client and server of its
 * own, and there, an error that nobody listens to ends the process.
 */
async function inBun(): Promise<Running> {
  const server = spawn('bun', [path.join(folder, 'log-server.js')], { env: { ...process.env, LOG_SERVER: '1' } });
  let output = '';
  let problems = '';
  server.stderr.on('data', (chunk) => (problems += chunk));
  const port = await new Promise<number>((resolve, reject) => {
    server.on('error', reject).on('exit', () => reject(new Error(problems)));
    server.stdout.on('data', (chunk) => {
      output += chunk;
      const [, found] = /port (\d+)\n/.exec(output) ?? [];
      if (found) resolve(Number(found));
    });
  });
  const stop = async () => {
    const exit = once(server, 'exit');
    server.kill('SIGTERM');
    expect(await exit).toEqual([null, 'SIGTERM']);
    expect(problems).toBe('');
  };
  const check = () => expect({ exit: server.exitCode, problems }).toEqual({ exit: null, problems: '' });
  return { port, stop, check, kill: () => server.kill('SIGKILL') };
}

beforeAll(() => {
  folder = fs.mkdtempSync(path.join(os.tmpdir(), 'appliance-logs-'));
  // As the server is shipped: one file, made by Bun.
  const source = path.join(__dirname, '../../../test/log-server.ts');
  const built = spawnSync('bun', ['build', source, '--target=bun', `--outdir=${folder}`], { encoding: 'utf8' });
  expect({ status: built.status, stderr: built.stderr }).toMatchObject({ status: 0 });
}, 60_000);

afterAll(() => fs.rmSync(folder, { recursive: true, force: true }));

describe.each([
  ['Node.js', inNode],
  ['Bun', inBun],
])('following a log, in %s', { timeout: 15_000 }, (_, start) => {
  let server: Running;

  beforeEach(async () => {
    asked = 0;
    requests = new Set();
    sockets = new Set();
    cluster = http.createServer((req, res) => {
      asked += 1;
      requests.add(res);
      res.on('close', () => requests.delete(res)).setHeader('content-type', 'text/plain');
      pods[req.url!.split('/pods/')[1]!.split('/')[0]!]!(res);
    });
    cluster.on('connection', (socket) => {
      sockets.add(socket);
      socket.on('close', () => sockets.delete(socket)).on('error', () => {});
    });
    await once(cluster.listen(0, '127.0.0.1'), 'listening');
    const address = `http://127.0.0.1:${(cluster.address() as AddressInfo).port}`;
    const kubernetes = { server: address, token: 't', dataDir: '/nowhere' };
    vi.stubEnv(
      'APPLIANCE_BASE_CONFIG',
      JSON.stringify({ type: 'appliance-base-kubernetes', name: 'test', kubernetes })
    );
    server = await start();
  }, 30_000);

  afterEach(async () => {
    server.kill();
    vi.unstubAllEnvs();
    cluster.closeAllConnections();
    await new Promise((done) => cluster.close(done));
  });

  const follow = (pod: string) =>
    http.get({ host: '127.0.0.1', port: server.port, path: `/pods/${pod}/logs?follow=1`, agent: false });

  /** Everything a reader gets, and whether it ended as it should. */
  async function read(pod: string) {
    const client = follow(pod);
    const [res] = (await once(client, 'response')) as [http.IncomingMessage];
    // Bun may break off with bytes that are no HTTP.
    client.on('error', () => {});
    let text = '';
    res.on('data', (chunk) => (text += chunk)).on('error', () => {});
    await new Promise((done) => res.on('close', done));
    return { status: res.statusCode, text, complete: res.complete };
  }

  async function openAndLeave(pod: string) {
    const before = asked;
    const client = follow(pod).on('error', () => {});
    if (pod === 'talks') {
      const [res] = (await once(client, 'response')) as [http.IncomingMessage];
      res.on('error', () => {});
      await once(res, 'data');
    } else {
      await vi.waitFor(() => expect(asked).toBeGreaterThan(before), { interval: 2 });
    }
    client.destroy();
  }

  async function expectAllEnded() {
    await vi.waitFor(() => expect(requests.size).toBe(0), { timeout: 5_000 });
    expect(await read('finishes')).toEqual({ status: 200, text: 'one\ntwo\n', complete: true });
    // The client may keep a few, to ask again.
    expect(sockets.size).toBeLessThan(5);
    server.check();
  }

  it.each(['talks', 'quiet', 'opened'])('ends with its reader, 200 times (%s)', async (pod) => {
    let most = 0;
    for (let i = 0; i < 200; i += 1) {
      await openAndLeave(pod);
      most = Math.max(most, sockets.size);
    }
    expect(asked).toBe(200);
    expect(most).toBeLessThan(20);
    await expectAllEnded();
  });

  it('ends for many readers that leave at once', async () => {
    const all = ['talks', 'quiet', 'opened'].flatMap((pod) => Array.from({ length: 20 }, () => pod));
    await Promise.all(all.map(openAndLeave));
    await expectAllEnded();
  });

  it('ends for a reader that leaves before it gets its turn', async () => {
    for (let i = 0; i < 20; i += 1) {
      const client = follow('quiet').on('error', () => {});
      const [socket] = (await once(client, 'socket')) as [Socket];
      await once(socket, 'connect');
      await new Promise((done) => setTimeout(done, i % 8));
      client.destroy();
    }
    await new Promise((done) => setTimeout(done, 50));
    await expectAllEnded();
  });

  it('breaks off for the reader when the cluster does', async () => {
    expect(await read('breaks')).toEqual({ status: 200, text: 'line\n', complete: false });
    await expectAllEnded();
  });

  it('says so when the cluster does not give a log', async () => {
    expect(await read('refuses')).toMatchObject({ status: 500 });
    expect(await read('missing')).toMatchObject({ status: 404 });
    expect(asked).toBe(2);
    await vi.waitFor(() => expect(requests.size).toBe(0));
  });

  it('ends with the server', async () => {
    const readers = ['talks', 'quiet', 'opened'].map((pod) => follow(pod).on('error', () => {}));
    readers.forEach((reader) => reader.on('response', (res) => res.on('error', () => {}).resume()));
    await vi.waitFor(() => expect(asked).toBe(3));
    await server.stop();
    await vi.waitFor(() => expect(requests.size).toBe(0));
  });
});
