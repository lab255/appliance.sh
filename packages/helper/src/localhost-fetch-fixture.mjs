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
console.log(JSON.stringify({ results, asked, proxies: [process.env.no_proxy, process.env.NO_PROXY ?? null] }));
process.exit(0);
