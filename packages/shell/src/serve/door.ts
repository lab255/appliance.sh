/**
 * The one address at which a browser reaches Appliance. It hands out the files
 * of the page and opens the connection the page talks over, and does nothing else.
 *
 * Any page in the browser, and any program on this computer, can send something
 * here. So what a request is for, and where it comes from, is looked at first.
 */

import { createServer, STATUS_CODES, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { connect, type Socket } from 'node:net';
import type { Duplex } from 'node:stream';
import { WebSocketServer, type WebSocket } from 'ws';
import { MAX_MESSAGE, SOCKET } from './api.ts';
import type { Files } from './files.ts';
import { browserOf, type Browser } from './key.ts';
import { converse, safely, type Broke, type Line, type Welcome } from './socket.ts';
import { HERE, type Way } from './ways.ts';
import { LAST_WORKER } from './worker.ts';
import { words } from '../words.ts';

/**
 * Cookies are for a host with all its ports, so the pages of apps can leave some
 * here. None is read, and as many as a browser keeps may not get in the way.
 */
const MAX_HEADERS = (1024 + 64) * 1024;

/** How many connections can be open at once, and how many of them for a page that has not said hello. */
export const MOST = 32;
export const MOST_NEW = 8;

const GOES = Buffer.from(LAST_WORKER);
const OLD = Buffer.from(
  `<!doctype html><html lang="en"><meta charset="utf-8"><title>Appliance</title><p>${words.remote.tooOld}</p></html>\n`
);

export class PortTaken extends Error {}

/** On every answer. */
export function headersOf({ host }: Way): Record<string, string> {
  const policy = [
    "default-src 'none'",
    // The page is a WebAssembly program. This allows that, and no `eval`.
    "script-src 'self' 'wasm-unsafe-eval'",
    "style-src 'self'",
    "img-src 'self'",
    "font-src 'self'",
    `connect-src 'self' ws://${host}`,
    "frame-src 'none'",
    "worker-src 'none'",
    "frame-ancestors 'none'",
    "base-uri 'none'",
    "form-action 'none'",
  ];
  return {
    'Content-Security-Policy': policy.join('; '),
    'X-Frame-Options': 'DENY',
    'Referrer-Policy': 'no-referrer',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    'Cross-Origin-Opener-Policy': 'same-origin',
    'Cross-Origin-Resource-Policy': 'same-origin',
    'Origin-Agent-Cluster': '?1',
  };
}

/** A header that is there once, or null. */
function only({ rawHeaders }: IncomingMessage, name: string): string | null {
  const found = rawHeaders.filter((_, n) => n % 2 === 1 && rawHeaders[n - 1].toLowerCase() === name);
  return found.length === 1 ? found[0] : null;
}

/**
 * Whether it is the browser itself that goes to a page. A worker that passes this on, or that has the browser ask
 * ahead for it, can give the page to its own instead. No page can send or leave out these headers.
 */
const isBrowser = ({ method, headers }: IncomingMessage) =>
  method === 'GET' &&
  headers['sec-fetch-mode'] === 'navigate' &&
  headers['sec-fetch-dest'] === 'document' &&
  !('service-worker-navigation-preload' in headers);

/** Whether something answers there. macOS lets two programs listen, if one of them does on all addresses. */
const answers = (address: string, port: number): Promise<boolean> =>
  new Promise((resolve) => {
    const socket = connect({ host: address, port });
    const done = (is: boolean) => {
      socket.destroy();
      resolve(is);
    };
    socket.setTimeout(1000, () => done(true));
    socket.once('connect', () => done(true)).once('error', () => done(false));
  });

const NOT_THERE = ['EADDRNOTAVAIL', 'EAFNOSUPPORT'];
/** Returns whether it does. If it `may` be missing and is, no other program has it either. */
const listen = (server: Server, address: string, port: number, may: boolean): Promise<boolean> =>
  new Promise((resolve, reject) => {
    server.once('error', (error: NodeJS.ErrnoException) => {
      if (may && NOT_THERE.includes(error.code!)) return resolve(false);
      reject(error.code === 'EADDRINUSE' ? new PortTaken(`port ${port} is taken`, { cause: error }) : error);
    });
    server.listen({ host: address, port, exclusive: true }, () => resolve(true));
  });

/** For how long one is looked out for, in milliseconds. */
const EXPECTED = 5000;
/** Where such a request came in: at which address, and from which port. */
export interface Seen {
  address: string;
  from: number;
}

export interface Door {
  /** The addresses that it has. All of them are its own, or the computer doesn't have them. */
  readonly has: readonly string[];
  /** Look out for a request with this number, which only Appliance knows. */
  expect(number: string): void;
  /** Where it came in, and forget it. */
  seen(number: string): Seen[];
  /**
   * Off, the port is still held, as whoever else has it is this page for a browser.
   * Nothing is there then, and every connection is closed, saying so.
   */
  turn(on: boolean): void;
  /** Close every connection, saying that this was turned off, and listen no more. */
  close(): Promise<void>;
}

export interface Options {
  way: Way;
  files: Files;
  welcome: Welcome;
  /** A browser has a worker that is not from here. Whoever has a key or a session may not be who it was. */
  planted: (browser: Browser) => void;
  /** A browser itself asked for the page with this ticket, and was given it. */
  delivered: (ticket: string) => void;
  broke: Broke;
  /** It no longer has all of its addresses, and did not close. Another program can be there next. */
  lost?: () => void;
  /** Whether it is on from the start. */
  on?: boolean;
  /** How long a page has for its `hello`, in milliseconds. */
  helloWithin?: number;
  /** How long a request can take to arrive, and a page not to read what waits for it, in milliseconds. */
  requestWithin?: number;
}

/** Listen. Throws `PortTaken` if another program does. */
export async function openDoor(options: Options): Promise<Door> {
  const { way, files, welcome, planted, delivered, lost, on = true, helloWithin, requestWithin = 10_000 } = options;
  const broke = safely(options.broke);
  const headers = headersOf(way);
  let isOn = on;
  /** It has every address. No request is taken before. */
  let isReady = false;
  let isClosing = false;
  const has: string[] = [];
  const expected = new Map<string, { at: Seen[]; timer: NodeJS.Timeout }>();
  const talks = new Set<Line['end']>();
  const open = new Set<Socket>();
  const unknown = new Set<WebSocket>();
  const sockets = new WebSocketServer({ noServer: true, perMessageDeflate: false, maxPayload: MAX_MESSAGE });
  sockets.on('headers', (lines) => {
    for (const [name, value] of Object.entries(headers)) lines.push(`${name}: ${value}`);
  });

  const answer = (address: string, request: IncomingMessage, response: ServerResponse) => {
    const reply = (status: number, more: Record<string, string | number> = {}, body?: Buffer) => {
      response.writeHead(status, { ...headers, 'Content-Length': body?.length ?? 0, ...more });
      response.end(request.method === 'HEAD' ? undefined : body);
    };
    if (only(request, 'host') !== way.host) return reply(421, { Connection: 'close' });
    // A browser asks for the script of a worker. The page has none, so it is not from here.
    // No other page can ask in this way: a browser would first ask if it may, and is never told so.
    if (request.method === 'GET' && request.headers['service-worker'] === 'script') {
      try {
        planted(browserOf(request.headers['user-agent']));
      } catch (error) {
        broke(error);
      }
      return reply(200, { 'Content-Type': 'text/javascript; charset=utf-8' }, GOES);
    }
    // What the sign-in returns with is for the page. It is not read here.
    const [path, query] = request.url!.split('?', 2);
    // Nothing of this is in the answer, or a program in between could hand it on.
    if (path === HERE) expected.get(query ?? '')?.at.push({ address, from: request.socket.remotePort! });
    const file = isOn && files.at.get(path);
    if (!file) return reply(404);
    if (request.method !== 'GET' && request.method !== 'HEAD') return reply(405, { Allow: 'GET, HEAD' });
    // Whoever comes from Appliance or from the sign-in gets nothing that the browser has from before. The key stays.
    const ticket = path === '/' && query?.startsWith('open=') ? query.slice(5) : null;
    const isNew = path === '/signin/return' || ticket !== null;
    if (ticket !== null && isBrowser(request)) delivered(ticket);
    // One that never says what it asks for could not get in, and the person would not know why.
    const isOld = ticket !== null && !('sec-fetch-dest' in request.headers);
    const more = { 'Content-Type': file.type, ...(isNew && { 'Clear-Site-Data': '"cache"' }) };
    reply(200, more, isOld ? OLD : file.body);
  };

  /** An answer where there is only a stream to write it to. */
  const refuse = (stream: Duplex, status: number) => {
    if (!stream.writable) return stream.destroy();
    const lines = Object.entries({ ...headers, 'Content-Length': 0, Connection: 'close' }).map((h) => h.join(': '));
    stream.once('finish', () => stream.destroy());
    stream.end([`HTTP/1.1 ${status} ${STATUS_CODES[status]}`, ...lines, '', ''].join('\r\n'));
  };

  sockets.on('wsClientError', (_error, stream) => refuse(stream, 400));
  const serve = (server: Server, address: string) => {
    server.on('connection', (socket) => {
      if (!isReady || open.size >= MOST) return socket.destroy();
      open.add(socket);
      socket.on('close', () => open.delete(socket));
    });
    for (const kind of ['request', 'checkContinue', 'checkExpectation'])
      server.on(kind, (request, response) => answer(address, request, response));
    server.on('clientError', (error: NodeJS.ErrnoException, stream) =>
      refuse(stream, error.code === 'HPE_HEADER_OVERFLOW' ? 431 : error.code === 'ERR_HTTP_REQUEST_TIMEOUT' ? 408 : 400)
    );
    server.on('upgrade', (request, stream, head) => {
      stream.on('error', () => stream.destroy());
      if (only(request, 'host') !== way.host) return refuse(stream, 421);
      if (!isOn || request.url !== SOCKET) return refuse(stream, 404);
      if (only(request, 'origin') !== way.origin) return refuse(stream, 403);
      if (unknown.size >= MOST_NEW) return stream.destroy();
      sockets.handleUpgrade(request, stream, head, (socket) => {
        unknown.add(socket);
        const known: Welcome = (...hello) => {
          unknown.delete(socket);
          return welcome(...hello);
        };
        const end = converse(socket, {
          build: files.build,
          browser: browserOf(request.headers['user-agent']),
          welcome: known,
          broke,
          within: helloWithin,
          readWithin: requestWithin,
        });
        talks.add(end);
        socket.on('close', () => {
          talks.delete(end);
          unknown.delete(socket);
        });
      });
    });
  };

  const turn = (on: boolean) => {
    isOn = on;
    if (!on) for (const end of talks) end('off');
  };
  const servers: Server[] = [];
  const close = async () => {
    isClosing = true;
    for (const { timer } of expected.values()) clearTimeout(timer);
    expected.clear();
    const closed = servers.map((server) => new Promise((done) => server.close(done)));
    turn(false);
    for (const server of servers) server.closeAllConnections();
    await Promise.all(closed);
  };

  // A browser may try either address first. Whoever has one of them would be the page for it, so it is both or none.
  const { addresses, port } = way;
  const taken = await Promise.all(addresses.map((address) => answers(address, port)));
  if (taken.includes(true)) throw new PortTaken(`port ${port} is taken`);
  try {
    for (const [n, address] of addresses.entries()) {
      const server = createServer({
        maxHeaderSize: MAX_HEADERS,
        // Its own answers to these would be without the headers above.
        requireHostHeader: false,
        // Whoever opens connections and does no more with them may not keep everybody else out.
        requestTimeout: requestWithin,
        connectionsCheckingInterval: requestWithin / 10,
      });
      // Nor may one that asks for a file and does not read it. A browser with much to do can be slow at that.
      server.timeout = 3 * requestWithin;
      serve(server, address);
      if (!(await listen(server, address, port, n > 0))) continue;
      // An error that nobody hears ends the program.
      server.on('error', (error) => {
        broke(error);
        lost?.();
      });
      server.on('close', () => {
        has.splice(has.indexOf(address), 1);
        if (!isClosing) lost?.();
      });
      has.push(address);
      servers.push(server);
    }
  } catch (error) {
    await close();
    throw error;
  }
  isReady = true;
  const expect = (number: string) => {
    const query = `n=${number}`;
    const timer = setTimeout(() => expected.delete(query), EXPECTED).unref();
    expected.set(query, { at: [], timer });
  };
  const seen = (number: string) => {
    const query = `n=${number}`;
    const its = expected.get(query);
    clearTimeout(its?.timer);
    expected.delete(query);
    return its?.at ?? [];
  };
  return { has, expect, seen, turn, close };
}
