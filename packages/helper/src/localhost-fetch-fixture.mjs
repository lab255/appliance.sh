// Makes requests to local names in a process of its own, for the runtime that
// starts it: `node` or `bun`. It takes one JSON list of [url, init] pairs and
// prints what came of each. The system's lookup is broken on purpose, and the
// environment has a proxy, so a request that uses either fails the test.
import * as dns from 'node:dns';
import { ensureLocalhostFetch } from './localhost-fetch.ts';

const asked = [];
if (!process.versions.bun) {
  const lookup = dns.default.lookup;
  dns.default.lookup = (name, ...rest) => {
    asked.push(name);
    return lookup(name, ...rest);
  };
}
ensureLocalhostFetch();
ensureLocalhostFetch();

const results = [];
for (const [url, init, how] of JSON.parse(process.argv[2])) {
  try {
    const nothing = { method: undefined, body: undefined, headers: undefined };
    const response = await (how === 'request' ? fetch(new Request(url, init), nothing) : fetch(url, init));
    results.push({ status: response.status, url: response.url, text: await response.text() });
  } catch (error) {
    results.push({ error: String(error.code ?? error.cause?.code ?? error.message) });
  }
}

// A body whose next part never comes, stopped before the call and while it is read.
const stopped = [];
for (const early of [true, false]) {
  for (const where of ['request', 'init']) {
    let cancelled = false;
    const body = new ReadableStream({
      start: (parts) => parts.enqueue(new TextEncoder().encode('one')),
      cancel: () => void (cancelled = true),
    });
    const signal = early ? AbortSignal.abort() : AbortSignal.timeout(50);
    const [own, given] = where === 'request' ? [{ signal }, undefined] : [{}, { signal }];
    const request = new Request('http://a.localhost:9/', { method: 'POST', body, duplex: 'half', ...own });
    const late = new Promise((done) => setTimeout(done, 5000, 'never ended'));
    const how = await Promise.race([fetch(request, given).catch((error) => error.name), late]);
    stopped.push([how, cancelled]);
  }
}
console.log(JSON.stringify({ results, stopped, asked, proxies: [process.env.no_proxy, process.env.NO_PROXY ?? null] }));
process.exit(0);
