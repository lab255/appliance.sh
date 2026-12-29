/** A server for a browser to try things on: on a free port of this computer, with a page that is only a few lines. */

import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { connect, createServer, type AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { TestContext } from 'node:test';
import { WebSocket } from 'ws';
import { SOCKET, type FromServer, type Hello } from '../src/serve/api.ts';
import { openDoor, type Door, type Options } from '../src/serve/door.ts';
import { readFiles } from '../src/serve/files.ts';
import { thisComputer, type Way } from '../src/serve/ways.ts';

export const BUILD = 'build-1';
const HTML = 'text/html; charset=utf-8';
const page = {
  'desktop.html': [HTML, '<!doctype html><title>Appliance</title>'],
  'assets/main-1a2b.js': ['text/javascript; charset=utf-8', 'export {};'],
  'assets/core-3c4d.wasm': ['application/wasm', '\0asm'],
} as const;

export interface Listed {
  path: string;
  type: string;
  sha256: string;
}
/** Write a page to a folder. `change` is what `files.json` says of it that is not so. */
export function writePage(t: TestContext, change = (files: Listed[]): unknown => files): string {
  const folder = mkdtempSync(join(tmpdir(), 'serve-'));
  t.after(() => rmSync(folder, { recursive: true, force: true }));
  mkdirSync(join(folder, 'assets'));
  const files = Object.entries(page).map(([path, [type, text]]) => {
    writeFileSync(join(folder, path), text);
    return { path, type, sha256: createHash('sha256').update(text).digest('hex') };
  });
  writeFileSync(join(folder, 'not-listed.txt'), 'not for a browser');
  writeFileSync(join(folder, 'files.json'), JSON.stringify({ build: BUILD, files: change(files) }));
  return folder;
}

export async function freePort(): Promise<number> {
  const server = createServer().listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { port } = server.address() as AddressInfo;
  await new Promise((done) => server.close(done));
  return port;
}

/** For a door that nobody comes in by. */
export const nobody = {
  welcome: () => ({ call() {}, gone() {} }),
  planted() {},
  broke(error: unknown) {
    throw error;
  },
};

export interface Served {
  way: Way;
  door: Door;
}
export async function serve(t: TestContext, options: Partial<Options> = {}): Promise<Served> {
  const way = options.way ?? thisComputer(await freePort());
  const files = readFiles(writePage(t));
  const door = await openDoor({ way, files, ...nobody, ...options });
  t.after(() => door.close());
  return { way, door };
}

export interface Answer {
  status: number;
  /** By name in lower case. One that is there twice has both. */
  headers: Record<string, string>;
  body: string;
}
/** Send exactly these bytes, and return all that comes back, or null if that is nothing. */
export function send({ port }: Way, bytes: string, host = '127.0.0.1'): Promise<Answer | null> {
  return new Promise((resolve, reject) => {
    const socket = connect({ host, port });
    const got: Buffer[] = [];
    const done = () => {
      clearTimeout(timer);
      const said = Buffer.concat(got).toString('latin1');
      if (!said) return resolve(null);
      const [head, ...rest] = said.split('\r\n\r\n');
      const [first, ...lines] = head.split('\r\n');
      const headers: Answer['headers'] = {};
      for (const line of lines) {
        const [name, value] = [line.slice(0, line.indexOf(':')).toLowerCase(), line.slice(line.indexOf(':') + 2)];
        headers[name] = name in headers ? `${headers[name]}, ${value}` : value;
      }
      resolve({ status: Number(first.split(' ')[1]), headers, body: rest.join('\r\n\r\n') });
    };
    const timer = setTimeout(() => {
      socket.destroy();
      reject(new Error(`no end to the answer: ${Buffer.concat(got).toString('latin1').slice(0, 200)}`));
    }, 5000);
    socket.on('data', (some) => {
      got.push(some);
      // This one stays open.
      if (/^HTTP\/1\.1 101 /.test(some.toString('latin1'))) socket.destroy();
    });
    socket.on('error', () => undefined);
    socket.on('close', done);
    socket.write(bytes, 'latin1');
  });
}
/** A request, with what a header is to be, or null to leave it out. */
export function get(way: Way, path: string, change: Record<string, string | null> = {}, method = 'GET') {
  const headers = { Host: way.host, Connection: 'close', ...change };
  const lines = Object.entries(headers).flatMap(([name, value]) => (value === null ? [] : [`${name}: ${value}`]));
  return send(way, [`${method} ${path} HTTP/1.1`, ...lines, '', ''].join('\r\n'));
}
/** A request to open the connection. */
export const knock = (way: Way, change: Record<string, string | null> = {}, path = SOCKET, method = 'GET') =>
  get(
    way,
    path,
    {
      ...{ Connection: 'Upgrade', Upgrade: 'websocket', Origin: way.origin },
      ...{ 'Sec-WebSocket-Version': '13', 'Sec-WebSocket-Key': 'AAAAAAAAAAAAAAAAAAAAAA==' },
      ...change,
    },
    method
  );

const b32 = `${'B'.repeat(42)}A`;
export const hello: Hello = {
  is: 'hello',
  api: 1,
  build: BUILD,
  key: { kty: 'EC', crv: 'P-256', x: b32, y: b32 },
  proof: `${'C'.repeat(85)}A`,
};

/** A page that is connected. */
export class Page {
  readonly socket: WebSocket;
  readonly said: FromServer[] = [];
  /** The code it was closed with. */
  readonly closed: Promise<number>;
  private heard = () => {};
  constructor(way: Way, family?: 4 | 6) {
    this.socket = new WebSocket(`ws://${way.host}${SOCKET}`, { origin: way.origin, family });
    this.socket.on('message', (data) => {
      this.said.push(JSON.parse(data.toString()));
      this.heard();
    });
    this.closed = new Promise((resolve) => this.socket.on('close', resolve));
    this.socket.on('error', () => undefined);
  }
  send(message: unknown): void {
    this.socket.send(JSON.stringify(message));
  }
  /** The first message like this, now or later. */
  async next<K extends FromServer['is']>(is: K): Promise<Extract<FromServer, { is: K }>> {
    for (;;) {
      const at = this.said.findIndex((message) => message.is === is);
      if (at >= 0) return this.said.splice(at, 1)[0] as Extract<FromServer, { is: K }>;
      await new Promise<void>((resolve, reject) => {
        this.heard = resolve;
        void this.closed.then((code) => reject(new Error(`closed with ${code}, without ${is}`)));
      });
    }
  }
}
