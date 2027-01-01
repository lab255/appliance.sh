/**
 * The pages previews show, passed through this computer so that they reach a
 * server inside an appliance and can be commented on.
 *
 * Each page gets a port, and with it an origin, of its own. A board chooses
 * only which port inside its own appliance answers, never one of this
 * computer's.
 */

import { lookup } from 'node:dns/promises';
import { createServer, request, type IncomingMessage, type OutgoingHttpHeaders, type Server } from 'node:http';
import { connect, type AddressInfo } from 'node:net';
import type { Duplex } from 'node:stream';
import type { Framed, PageComments } from './host.ts';
import { parsePoint, parseSpot } from './model.ts';
import { HERE, proxyScript } from './page-comments.ts';
import { cssRoles, systemOf, type Marks } from './tokens.ts';

const SCRIPT = `${HERE}.js`;
/** Past this much without a `<head>`, a page has none. */
const HEAD_WITHIN = 65_536;
const LONGEST = 16_384;
/**
 * What a page may have in a frame: itself, and pages of the web. Not another server of this computer, such as
 * another project's. It goes beside the server's own policy: both count, and each can only forbid more.
 */
const FRAMED = '/.appliance/framed';
const frames = (document: number) =>
  `frame-src 'self' https: data: blob:; object-src 'self'; report-uri ${FRAMED}?${document}`;
/** Of so many documents it is known which they were. */
const MOST = 1000;

/** Where a page really comes from. */
export interface Upstream {
  /** Its own name for itself, like `localhost:5173`. */
  host: string;
  connect(): Promise<Duplex>;
}

/** A server on this computer: an installed app's published port. */
export const published = (port: number): Upstream => ({
  host: `127.0.0.1:${port}`,
  connect: () =>
    new Promise((resolve, reject) => {
      const socket = connect(port, '127.0.0.1', () => resolve(socket)).on('error', reject);
    }),
});

/**
 * A server in a machine, by the engine's own way in: `null` if this machine
 * or engine has none. Far quicker than the shell `Tunnel` goes through.
 */
export const direct = (socketPath: string, port: number): Promise<Duplex | null> =>
  new Promise((resolve, reject) => {
    const socket = connect(socketPath, () => socket.write(`tcp ${port}\n`));
    socket.on('error', () => resolve(null));
    // It says `ok` before any of the server's bytes, or hangs up.
    let said = '';
    const hear = () => {
      for (let byte; said.length < 3 && (byte = socket.read(1)) !== null; ) said += String(byte);
      if (said.length < 3) return;
      socket.off('readable', hear).off('close', refused);
      if (said === 'ok\n') return resolve(socket);
      socket.destroy();
      refused();
    };
    const refused = () => reject(new Error(`Nothing answers at localhost:${port} yet.`));
    socket.on('readable', hear).on('close', refused);
  });

/** All that a request has to say, or null if that is too much. */
async function body(from: IncomingMessage): Promise<string | null> {
  let all = '';
  for await (const chunk of from.setEncoding('utf8')) {
    all += chunk;
    if (all.length > LONGEST) return null;
  }
  return all;
}

const escaped = (text: string) => text.replace(/[&<>"]/g, (c) => `&#${c.charCodeAt(0)};`);
const waiting = (why: string) => `<!doctype html><meta charset="utf-8"><meta http-equiv="refresh" content="2">
<title>Waiting</title><style>${cssRoles('body', systemOf(navigator.platform))}</style>
<body style="font:var(--alu-body-size) system-ui;color:var(--alu-label);background:var(--alu-window-background);padding:16px">
<p>${escaped(why)}</p><p>This page tries again by itself.</p>`;

/** Put our script first in a page's head. What comes later is passed on as it arrives. */
export class Injector {
  private held: Buffer | null = Buffer.alloc(0);
  private readonly tag: string;
  constructor(tag: string) {
    this.tag = tag;
  }
  push(chunk: Buffer): Buffer | null {
    if (!this.held) return chunk;
    this.held = Buffer.concat([this.held, chunk]);
    // One character a byte, so an index in it is an index in the bytes.
    const head = /<head(\s[^>]*)?>/i.exec(this.held.toString('latin1'));
    if (head) return this.put(head.index + head[0].length);
    return this.held.length > HEAD_WITHIN ? this.end() : null;
  }
  end(): Buffer | null {
    if (!this.held) return null;
    const doctype = /^\s*<!doctype[^>]*>/i.exec(this.held.toString('latin1'));
    return this.put(doctype ? doctype[0].length : 0);
  }
  private put(at: number): Buffer {
    const all = this.held!;
    this.held = null;
    return Buffer.concat([all.subarray(0, at), Buffer.from(this.tag), all.subarray(at)]);
  }
}

export class Page {
  private readonly server: Server;
  private readonly open = new Set<Duplex>();
  private readonly upstream: Upstream;
  private readonly comments?: PageComments;
  private origin = '';
  /** The last time that each was served, by its path. */
  private readonly documents = new Map<string, number>();
  private count = 0;

  /** `marks` is asked each time a page is loaded, because a person can change the accent. */
  constructor(upstream: Upstream, comments: PageComments | undefined, marks?: () => Marks, framed?: Framed) {
    this.upstream = upstream;
    this.comments = comments;
    this.server = createServer((from, to) => {
      // Another site's name pointed at this computer is not us.
      if (from.headers.host !== this.origin.slice('http://'.length)) return void to.writeHead(421).end();
      const path = from.url!.split('?')[0];
      if (!comments && [SCRIPT, HERE].includes(path)) return void to.writeHead(404).end();
      if (comments && path === SCRIPT) {
        to.writeHead(200, { 'content-type': 'text/javascript; charset=utf-8', 'cache-control': 'no-store' });
        return void to.end(proxyScript(marks?.(), !!comments.point));
      }
      if (comments && path === HERE && from.method === 'GET') {
        to.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store' });
        to.on(
          'close',
          comments.watch((notes) => to.write(`data: ${JSON.stringify(notes)}\n\n`))
        );
        return;
      }
      // A page here has no service worker.
      if (from.headers['service-worker']) return void to.writeHead(403).end();
      if (path === FRAMED) return void this.hear(from, framed).then((code) => to.writeHead(code).end());
      if (path === HERE) return void this.add(from).then((code) => to.writeHead(code).end());
      void this.pass(from).then(
        (request) => {
          request.on('response', (answer) => {
            const headers = this.back(answer.headers);
            const document = this.documentOf(from, answer, framed);
            const nonce = /'nonce-([\w+/=-]+)'/.exec(headers['content-security-policy'] ?? '')?.[1];
            Object.assign(headers, {
              'content-security-policy': [headers['content-security-policy'] ?? [], frames(document)].flat(),
            });
            if (!comments || !/^text\/html\b/i.test(answer.headers['content-type'] ?? '') || from.method === 'HEAD') {
              to.writeHead(answer.statusCode!, headers);
              return void answer.pipe(to);
            }
            delete headers['content-length'];
            const into = new Injector(`<script src="${SCRIPT}"${nonce ? ` nonce="${nonce}"` : ''}></script>`);
            to.writeHead(answer.statusCode!, headers);
            answer.on('data', (chunk: Buffer) => {
              const out = into.push(chunk);
              if (out && !to.write(out)) {
                answer.pause();
                to.once('drain', () => answer.resume());
              }
            });
            answer.on('end', () => to.end(into.end() ?? undefined));
            answer.on('error', () => to.destroy());
          });
          request.on('error', () =>
            to.headersSent ? to.destroy() : this.wait(to, `Nothing answers at ${upstream.host} yet.`)
          );
          to.on('close', () => request.destroy());
          from.pipe(request);
        },
        (error: Error) => this.wait(to, error.message)
      );
    });
    this.server.on('upgrade', (from: IncomingMessage, socket: Duplex, head: Buffer) => {
      this.keep(socket);
      if (from.headers.host !== this.origin.slice('http://'.length)) return void socket.destroy();
      void this.upstream.connect().then(
        (there) => {
          this.keep(there);
          const headers = Object.entries(this.forth(from)).flatMap(([name, value]) =>
            [value ?? []].flat().map((one) => `${name}: ${one}`)
          );
          there.write(`${from.method} ${from.url} HTTP/1.1\r\n${headers.join('\r\n')}\r\n\r\n`);
          there.write(head);
          socket.pipe(there).pipe(socket);
        },
        () => socket.destroy()
      );
    });
  }

  /**
   * Returns where to see it. Browsers share cookies between the ports of one
   * name, so `name` keeps a project's sign-ins from another's. An installed app
   * has none: it is at 127.0.0.1, as on its own page, and so are all of them.
   *
   * On a Mac no project has a name either. The web view there asks the system for
   * it, which may ask the network, and gives a cookie for `localhost` to all names
   * under it. Projects are at the other address of this computer, which shares no
   * cookies with the apps. They do share them with each other.
   */
  async start(path: string, name?: string, system = systemOf(navigator.platform)): Promise<string> {
    const six = !!name && system === 'mac';
    await new Promise<void>((resolve, reject) => {
      this.server.once('error', reject).listen(0, six ? '::1' : '127.0.0.1', resolve);
    });
    const { port } = this.server.address() as AddressInfo;
    if (six) return (this.origin = `http://[::1]:${port}`) + path;
    const own = name && `${name}.localhost`;
    // Not every system knows such names; browsers ask it for them.
    const known =
      own &&
      (await lookup(own).then(
        ({ address }) => /^(127\.|::1$)/.test(address),
        () => false
      ));
    this.origin = `http://${known ? own : '127.0.0.1'}:${port}`;
    return this.origin + path;
  }

  close(): void {
    this.server.close();
    this.server.closeAllConnections();
    for (const stream of this.open) stream.destroy();
  }

  private keep(stream: Duplex): void {
    this.open.add(stream);
    stream.on('error', () => stream.destroy()).on('close', () => this.open.delete(stream));
  }

  private wait(to: import('node:http').ServerResponse, why: string): void {
    to.writeHead(502, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' }).end(waiting(why));
  }

  /** Headers as the server expects them. Another site's origin stays as it is, for it to refuse. */
  private forth(from: IncomingMessage): OutgoingHttpHeaders {
    const headers: OutgoingHttpHeaders = { ...from.headers, host: this.upstream.host };
    const theirs = `http://${this.upstream.host}`;
    if (headers.origin === this.origin) headers.origin = theirs;
    if (typeof headers.referer === 'string') headers.referer = headers.referer.replace(this.origin, theirs);
    return headers;
  }
  private back(from: IncomingMessage['headers']): OutgoingHttpHeaders {
    const headers: OutgoingHttpHeaders = { ...from };
    for (const name of ['connection', 'keep-alive', 'transfer-encoding']) delete headers[name];
    if (headers.location) headers.location = headers.location.replace(`http://${this.upstream.host}`, this.origin);
    return headers;
  }

  private async pass(from: IncomingMessage) {
    const there = await this.upstream.connect();
    this.keep(there);
    const headers = this.forth(from);
    // Unpacked, as our script goes into it.
    if (/\btext\/html\b/.test(from.headers.accept ?? '')) headers['accept-encoding'] = 'identity';
    headers.connection = 'close';
    return request({
      method: from.method,
      path: from.url,
      headers,
      createConnection: () => there as never,
    });
  }

  /**
   * Which document this answer is, or is a part of. A browser says what it asks for: one of its own
   * frames belongs to the document that asked.
   */
  private documentOf(from: IncomingMessage, answer: IncomingMessage, framed?: Framed): number {
    const asked = from.headers['sec-fetch-dest'] ?? 'document';
    const code = answer.statusCode!;
    const stays = [204, 205].includes(code) || (code >= 300 && code < 400);
    if (asked === 'document' && !stays && !/^attachment/i.test(answer.headers['content-disposition'] ?? '')) {
      if (this.documents.size >= MOST) this.documents.clear();
      this.documents.set(from.url!, ++this.count);
      framed?.(from.url!, null);
    }
    const parent = String(from.headers.referer ?? '').replace(this.origin, '');
    return this.documents.get(asked === 'document' ? from.url! : parent) ?? 0;
  }

  /** What the page did not get in a frame, as the browser tells. The page can say it too, so it is no more than a host. */
  private async hear(from: IncomingMessage, framed?: Framed): Promise<number> {
    try {
      const said = JSON.parse((await body(from)) ?? '') as { 'csp-report'?: { 'blocked-uri'?: unknown } };
      const { protocol, host } = new URL(String(said['csp-report']?.['blocked-uri']));
      // One that was loaded again since then, and may not have that frame now, is not among them.
      const [at] = [...this.documents].find(([, n]) => String(n) === from.url!.split('?')[1]) ?? [];
      if (at !== undefined && /^https?:$/.test(protocol) && host.length < 100) framed?.(at, host);
      return 204;
    } catch {
      return 400;
    }
  }

  /** A comment from the page. Another site's page can't leave one: the browser says whose it is. */
  private async add(from: IncomingMessage): Promise<number> {
    if (from.method !== 'POST' || from.headers.origin !== this.origin) return 403;
    if (from.headers['content-type'] !== 'application/json') return 415;
    const all = await body(from);
    if (all === null) return 413;
    try {
      const { point, add } = this.comments ?? {};
      const said = JSON.parse(all) as { text?: unknown; spot: unknown };
      if (point) {
        // Not even beside a place: nothing that this page writes is a comment.
        if (Object.keys(said).join() !== 'spot') return 400;
        return point(parsePoint(said.spot)) ? 204 : 409;
      }
      const { text, spot } = said;
      if (typeof text !== 'string' || !text.trim()) return 400;
      return (await add?.(text.trim().slice(0, 4000), parseSpot(spot))) ? 204 : 500;
    } catch {
      return 400;
    }
  }
}
