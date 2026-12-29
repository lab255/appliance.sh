/** What goes over the connection of a page, from the first word to the last. */

import { randomBytes } from 'node:crypto';
import type { WebSocket } from 'ws';
import { API, heard, type Call, type EndWhy, type FromServer, type Hello } from './api.ts';

/** How long a connection may be open without a `hello`. */
export const HELLO_WITHIN = 10_000;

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
  call(call: Call): void;
  /** The connection is closed, whoever closed it. */
  gone(): void;
}

/** A page said hello, over a connection that was sent this `nonce`. Whose it is has not been looked at yet. */
export type Welcome = (hello: Hello, nonce: string, line: Line) => Visit;

/** Whether a page is of another build, whatever else it says: it may say it in another way than this one. */
function isStale(message: string, build: string): boolean {
  try {
    const said = JSON.parse(message);
    return said?.is === 'hello' && (said.api !== API || said.build !== build);
  } catch {
    return false;
  }
}

/** Returns how to end it. */
export function converse(socket: WebSocket, build: string, welcome: Welcome, within = HELLO_WITHIN): Line['end'] {
  const nonce = randomBytes(32).toString('base64url');
  let visit: Visit | null = null;
  let over = false;
  /** Does nothing once it is closed, or about to be. */
  const say = (message: FromServer) => socket.send(JSON.stringify(message));

  const drop = () => {
    over = true;
    // A page that does not answer this is cut off by `ws` later.
    socket.close(1000);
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
    if (message.is === 'call') return visit!.call(message);
    clearTimeout(timer);
    visit = welcome(message, nonce, line);
  });
  // It closes after an error, which is about what the page sent.
  socket.on('error', () => undefined);
  socket.on('close', () => {
    over = true;
    clearTimeout(timer);
    visit?.gone();
  });

  say({ is: 'challenge', nonce, api: API, build });
  return line.end;
}
