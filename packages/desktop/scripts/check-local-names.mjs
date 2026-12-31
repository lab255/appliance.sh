// Checks that the `appliance` command and the app reach a server at a name under
// `.localhost` on a Mac that does not know such names: on macOS 15 only programs that
// look after them find them. See src/local-names.ts and helper's localhost-fetch.ts.
//
//   node scripts/check-local-names.mjs <Appliance.app> <appliance>
//
// It writes to ~/.appliance and /etc/hosts, so it only runs on a computer that GitHub
// made for this run.
import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import { lookup } from 'node:dns/promises';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';

const { GITHUB_ACTIONS, RUNNER_ENVIRONMENT, SCREENS } = process.env;
if (GITHUB_ACTIONS !== 'true' || RUNNER_ENVIRONMENT !== 'github-hosted') {
  throw new Error('This would replace your own logins. It is for CI.');
}
const [app, command] = process.argv.slice(2).map((path) => resolve(path));
const mine = join(homedir(), '.appliance');
assert(!existsSync(mine), 'nobody uses Appliance here');
const NAME = 'api.appliance.localhost';
const unknown = await lookup(NAME).then(
  () => false,
  () => true
);
assert(unknown, `this macOS knows ${NAME} by itself, so it is the wrong one for this check`);

const heard = [];
const PROJECT = { id: 'check-project', name: 'check-project', status: 'active' };
const server = createServer((request, response) => {
  const { host, origin, signature, 'user-agent': agent } = request.headers;
  const { pathname } = new URL(request.url, 'http://any');
  const by = origin ? 'app' : 'command';
  heard.push({ by, method: request.method, pathname, host, origin, agent, signed: Boolean(signature) });
  const at = new Date().toISOString();
  const project = { ...PROJECT, createdAt: at, updatedAt: at };
  // No permission for pages from elsewhere: the app itself asks, not its web view.
  response.setHeader('content-type', 'application/json');
  response.end(JSON.stringify(pathname === '/api/v1/projects' ? [project] : []));
});
await new Promise((done) => server.listen(0, '127.0.0.1', done));
const host = `${NAME}:${server.address().port}`;

mkdirSync(mine, { mode: 0o700 });
const check = { name: 'Check', apiUrl: `http://${host}`, keyId: 'check-key', secret: 'made-up', managed: 'desktop' };
const profiles = { version: 1, activeProfile: 'check', profiles: { check } };
writeFileSync(join(mine, 'profiles.json'), JSON.stringify(profiles), { mode: 0o600 });

/** Waits for a signed request that is for this path. */
async function arrives(by, pathname, seconds) {
  for (const end = Date.now() + seconds * 1000; Date.now() < end; ) {
    const found = heard.find((one) => one.by === by && one.pathname === pathname && one.signed);
    if (found) return found;
    await new Promise((done) => setTimeout(done, 200));
  }
  throw new Error(`the ${by} did not ask for ${pathname} in ${seconds} s`);
}

async function commandAsks(when) {
  heard.length = 0;
  const begun = Date.now();
  // Not as the server's own process: it has to answer in the meantime.
  await promisify(execFile)(command, ['app', 'list'], { timeout: 30_000 }).catch((error) => {
    // What it makes of the answer is not what is checked here.
    if (error.killed) throw new Error(`the command did not end in 30 s, ${when}`);
  });
  assert.equal((await arrives('command', '/api/v1/projects', 1)).host, host);
  console.log(`The command asks the server, ${when}: ${Date.now() - begun} ms`);
}

try {
  await commandAsks('as the system is');

  heard.length = 0;
  execFileSync('open', [app]);
  try {
    assert.equal((await arrives('app', '/api/v1/projects', 60)).host, host);
    // It only asks for this once its page has read which projects there are.
    const next = await arrives('app', `/api/v1/projects/${PROJECT.id}/environments`, 30);
    assert.equal(next.host, host);
    assert.equal(next.origin, 'tauri://localhost');
    assert.match(next.agent, /AppleWebKit/);
    console.log('The app asks the server, and its page reads the answer');
  } finally {
    mkdirSync(SCREENS, { recursive: true });
    execFileSync('screencapture', ['-x', join(SCREENS, 'app.png')]);
  }

  // As some have done to help themselves.
  const add = `printf '127.0.0.1 %s\\n' ${NAME} >> /etc/hosts; dscacheutil -flushcache; killall -HUP mDNSResponder`;
  execFileSync('sudo', ['sh', '-c', add]);
  await new Promise((done) => setTimeout(done, 2000));
  await commandAsks('with the name in /etc/hosts');
} finally {
  console.log(heard.map((one) => JSON.stringify(one)).join('\n'));
  server.close();
  server.closeAllConnections();
}
process.exit(0);
