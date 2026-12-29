/** What goes over the connection of a page, from the first word to the last. */

import { randomBytes } from 'node:crypto';
import type { WebSocket } from 'ws';
import { API, check, heard, type Asked, type EndWhy, type FromServer, type Hello, type NotAsked } from './api.ts';
import type { Browser } from './key.ts';

/** How long a connection may be open without a `hello`. */
export const HELLO_WITHIN = 10_000;
/** How long a page has to answer that the connection is closed. */
const CLOSE_WITHIN = 1000;
/** With more than this waiting for a page, in bytes, nothing that it asks is heard before some of it left. */
export const MAX_UNREAD = 4 * 1024 * 1024;

/** What can be said to a page. After `end` or `drop` it is closed, and nothing more is. */
export interface Line {
  send(message: Exclude<FromServer, { is: 'challenge' | 'end' }>): void;
  /** Say why, and close. */
  end(why: EndWhy): void;
  /** Close without a word. */
  drop(): void;
}

/** What is there for one page. */
export interface Visit {
  /** Of a call that is not good, only what is wrong with it is passed on. */
  call(id: number, asked: Asked | NotAsked): void;
  /** The connection is closed, whoever closed it. */
  gone(): void;
}

/** A page said hello, over a connection that was sent this `nonce`. Whose it is has not been looked at yet. */
export type Welcome = (hello: Hello, nonce: string, line: Line, browser: Browser) => Visit;

/** Something in here went wrong. Only the connection that it was for is closed. */
export type Broke = (error: unknown) => void;
/** Whatever else is being done goes on, also if the app can't be told of an error. */
export const safely =
  <T extends unknown[]>(tell: (...its: T) => void) =>
  (...its: T): void => {
    try {
      tell(...its);
    } catch {
      // There is nobody else to tell.
    }
  };

/** Whether a page is of another build, whatever else it says: it may say it in another way than this one. */
function isStale(message: string, build: string): boolean {
  try {
    const said = JSON.parse(message);
    return said?.is === 'hello' && (said.api !== API || said.build !== build);
  } catch {
    return false;
  }
}

export interface Talk {
  /** Of the page that is handed out here. */
  build: string;
  browser: Browser;
  welcome: Welcome;
  broke: Broke;
  /** How long a page has for its `hello`, in milliseconds. */
  within?: number;
  /** How long nothing that waits for a page may leave as a whole, in milliseconds. */
  readWithin: number;
}

/** Returns how to end it. */
export function converse(socket: WebSocket, its: Talk): Line['end'] {
  const { build, browser, welcome, broke, within = HELLO_WITHIN, readWithin } = its;
  const nonce = randomBytes(32).toString('base64url');
  let visit: Visit | null = null;
  let over = false;
  let cut: NodeJS.Timeout | undefined;
  /** Runs while a page has too much to read, from when the last of it left. */
  let unread: NodeJS.Timeout | undefined;
  /** Something may have left. Whatever is sent at once is still here at first, also if the page reads all of it. */
  const look = () => {
    clearTimeout(unread);
    unread = undefined;
    if (over || socket.bufferedAmount <= MAX_UNREAD) return socket.isPaused ? socket.resume() : undefined;
    socket.pause();
    unread = setTimeout(() => socket.terminate(), readWithin).unref();
  };
  /** Does nothing once it is closed, or about to be. */
  const say = (message: FromServer) => {
    socket.send(JSON.stringify(message), look);
    if (!unread) look();
  };

  const drop = () => {
    over = true;
    socket.close(1000);
    cut ??= setTimeout(() => socket.terminate(), CLOSE_WITHIN).unref();
  };
  const during = (work: () => void) => {
    try {
      work();
    } catch (error) {
      broke(error);
      drop();
    }
  };
  const line: Line = {
    send: say,
    end(why) {
      say({ is: 'end', why });
      drop();
    },
    drop,
  };

  const timer = setTimeout(drop, within);
  socket.on('message', (data, isBinary) => {
    if (over) return;
    const text = isBinary ? '' : data.toString();
    if (!visit && isStale(text, build)) return line.end('stale');
    const message = heard(text);
    // It says hello first, and once: what it signs is good for one connection. The page never does otherwise.
    if (!message || (message.is === 'hello') !== !visit) return drop();
    if (message.is === 'call') return during(() => visit!.call(message.id, check(message)));
    clearTimeout(timer);
    during(() => (visit = welcome(message, nonce, line, browser)));
  });
  // It closes after an error, which is about what the page sent.
  socket.on('error', () => undefined);
  socket.on('close', () => {
    over = true;
    clearTimeout(timer);
    clearTimeout(cut);
    clearTimeout(unread);
    during(() => visit?.gone());
  });

  say({ is: 'challenge', nonce, api: API, build });
  return line.end;
}
