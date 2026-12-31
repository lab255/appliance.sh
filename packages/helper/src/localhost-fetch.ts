import * as dns from 'node:dns';
import { Agent, fetch as undiciFetch } from 'undici';

// Make `*.localhost` URLs work, whatever the system knows about them.
//
// RFC 6761 reserves `.localhost` for loopback, and the local runtimes
// lean on it: the microVM api-server lives at `api.appliance.localhost`
// and every deploy gets a `<stack>.appliance.localhost` Ingress route.
// Browsers and curl mostly resolve those names themselves. System
// resolvers often don't: Windows, macOS 15 and Linux without
// systemd-resolved know only the bare `localhost`.
//
// So requests to such names never ask a resolver or a proxy. They go to
// 127.0.0.1, and to ::1 where that refuses. The HTTP authority that the
// server routes on and verifies signatures on stays the name, and so does
// the name that a certificate has to be for. All other names are left to
// the system.

const LOOPBACK = [
  { address: '127.0.0.1', family: 4 },
  { address: '::1', family: 6 },
];

const MOST_REDIRECTS = 20;

/** Only names under `.localhost`. Windows' own fetch looks for the bare
 *  `localhost` at ::1 only, where the microVM's forwards don't listen. */
function isLocalName(hostname: string): boolean {
  return hostname.endsWith('.localhost') || (process.platform === 'win32' && hostname === 'localhost');
}

/** dns.lookup-compatible resolver that answers loopback for local names
 *  without consulting the OS resolver. */
export const localhostLookup = function lookup(
  hostname: string,
  options: dns.LookupOptions | ((...args: unknown[]) => void),
  callback?: (...args: unknown[]) => void
) {
  const opts: dns.LookupOptions = typeof options === 'function' ? {} : options;
  const cb = (typeof options === 'function' ? options : callback) as (...args: unknown[]) => void;
  if (isLocalName(hostname)) {
    const wanted = LOOPBACK.filter(({ family }) => !opts.family || String(opts.family).endsWith(String(family)));
    if (opts.all) process.nextTick(cb, null, wanted);
    else process.nextTick(cb, null, wanted[0].address, wanted[0].family);
    return;
  }
  dns.lookup(
    hostname,
    opts,
    cb as (err: NodeJS.ErrnoException | null, address: string | dns.LookupAddress[], family: number) => void
  );
} as typeof dns.lookup;

type Fetch = typeof globalThis.fetch;
type Init = RequestInit & { duplex?: 'half'; tls?: object };

/** Bun sends even loopback addresses through a proxy from the environment.
 *  It reads that while `start` runs, so other requests don't notice. */
function withoutProxy<T>(start: () => T): T {
  const names = ['no_proxy', 'NO_PROXY'];
  const before = names.map((name) => process.env[name]);
  for (const name of names) process.env[name] = '*';
  try {
    return start();
  } finally {
    names.forEach((name, index) => {
      if (before[index] === undefined) delete process.env[name];
      else process.env[name] = before[index];
    });
  }
}

/** Bun's fetch can't be given a lookup, so it gets the address, the name as
 *  the Host header and, for https, the name that the certificate has to be for. */
async function toLoopback(fetch: Fetch, url: URL, init: Init): Promise<Response> {
  const headers = new Headers(init.headers);
  if (!headers.has('host')) headers.set('host', url.host);
  const tls = url.protocol === 'https:' ? { tls: { ...init.tls, serverName: url.hostname } } : {};
  const to = (address: string) => {
    const target = new URL(url);
    target.hostname = address;
    return withoutProxy(() => fetch(target.toString(), { ...init, ...tls, headers, redirect: 'manual' }));
  };
  try {
    return await to('127.0.0.1');
  } catch (error) {
    // Which of the two it says depends on Bun's version.
    const refused = ['ECONNREFUSED', 'ConnectionRefused'].includes(String((error as { code?: string }).code));
    if (!refused || init.body instanceof ReadableStream) throw error;
    return to('[::1]');
  }
}

/** Follows redirects itself: each one names its own host, which may not be a
 *  local one, and Bun would send all of them the Host header of the first. */
async function bunFetch(fetch: Fetch, first: URL, init: Init): Promise<Response> {
  let url = first;
  let request = init;
  for (let redirects = 0; ; redirects++) {
    const response = isLocalName(url.hostname)
      ? await toLoopback(fetch, url, request)
      : await fetch(url.toString(), { ...request, redirect: 'manual' });
    // The caller sees the name, as with every other fetch.
    Object.defineProperty(response, 'url', { value: url.toString() });
    const location = [301, 302, 303, 307, 308].includes(response.status) && response.headers.get('location');
    if (!location || init.redirect === 'manual') return response;
    await response.body?.cancel();
    if (init.redirect === 'error') throw new TypeError(`${url} redirects, which this request does not allow`);
    if (redirects === MOST_REDIRECTS) throw new TypeError(`${first} redirects too often`);

    const next = new URL(location, url);
    if (next.protocol !== 'http:' && next.protocol !== 'https:') throw new TypeError(`${url} redirects to no web page`);
    const headers = new Headers(request.headers);
    headers.delete('host');
    if (next.origin !== url.origin) for (const name of ['authorization', 'cookie']) headers.delete(name);
    const method = (request.method ?? 'GET').toUpperCase();
    const { status } = response;
    if ((status === 303 && method !== 'HEAD') || ((status === 301 || status === 302) && method === 'POST')) {
      for (const name of ['content-type', 'content-length', 'content-encoding']) headers.delete(name);
      request = { ...request, method: 'GET', body: undefined };
    }
    request = { ...request, headers };
    url = next;
  }
}

/** The whole body, or the reason why the request was stopped before it was there. */
async function wholeBody(body: ReadableStream<Uint8Array>, signal?: AbortSignal | null): Promise<ArrayBuffer> {
  const reader = body.getReader();
  const stop = () => void reader.cancel(signal?.reason).catch(() => {});
  if (signal?.aborted) stop();
  signal?.addEventListener('abort', stop, { once: true });
  try {
    const parts: Uint8Array<ArrayBuffer>[] = [];
    for (;;) {
      const { done, value } = await reader.read();
      signal?.throwIfAborted();
      if (done) return await new Blob(parts).arrayBuffer();
      parts.push(new Uint8Array(value));
    }
  } finally {
    signal?.removeEventListener('abort', stop);
  }
}

/** A fetch that reaches `.localhost` names at loopback, and leaves the rest to `system`. */
export function localhostFetch(system: Fetch): Fetch {
  const agent = process.versions.bun ? undefined : new Agent({ connect: { lookup: localhostLookup } });
  return (async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = input instanceof Request ? input : undefined;
    const raw = request ? request.url : String(input);
    const url = URL.canParse(raw) ? new URL(raw) : undefined;
    if (!url || !isLocalName(url.hostname)) return system(input as RequestInfo, init);
    // What is `undefined` here counts as not given, so the request's own stays.
    const given: Init = Object.fromEntries(Object.entries(init ?? {}).filter(([, value]) => value !== undefined));
    let asked = given;
    if (request) {
      const { method, headers, redirect } = request;
      const signal = 'signal' in given ? given.signal : request.signal;
      // Read at once: a stream could be sent only once, and not again after a redirect.
      const body = request.body && !('body' in given) ? await wholeBody(request.body, signal) : undefined;
      asked = { method, headers, signal, redirect, body, ...given };
    }
    if (!agent) return bunFetch(system, url, asked);
    // Node's own fetch takes no Agent of another copy of undici.
    return undiciFetch(url, { ...asked, dispatcher: agent } as Parameters<typeof undiciFetch>[1]);
  }) as Fetch;
}

/** Install a `.localhost`-aware global fetch. Idempotent. */
export function ensureLocalhostFetch(): void {
  const marked = globalThis as { __applianceLocalhostFetch?: boolean };
  if (marked.__applianceLocalhostFetch) return;
  globalThis.fetch = localhostFetch(globalThis.fetch.bind(globalThis));
  marked.__applianceLocalhostFetch = true;
}
