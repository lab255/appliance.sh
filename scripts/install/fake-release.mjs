// An HTTPS server on this computer that answers like the releases on GitHub,
// for the tests of the install scripts.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:https';
import { join } from 'node:path';

const RELEASES = '/lab255/appliance.sh/releases';

export const sha256 = (content) => createHash('sha256').update(content).digest('hex');

export function command(name, args, options = {}) {
  const result = spawnSync(name, args, { encoding: 'utf8', ...options });
  assert.equal(result.status, 0, `${name} ${args.join(' ')}\n${result.error ?? ''}${result.stdout}${result.stderr}`);
  return result.stdout;
}

/** `state.latest` is the latest version, and `state.files` maps `v1.2.3/name` to
 *  the content of a file or to a function that answers the request.
 *  `state.requests` collects what was asked for. */
export async function startFakeRelease(folder, port = 0) {
  const certificate = join(folder, 'certificate.pem');
  const key = join(folder, 'key.pem');
  command('openssl', [
    ...['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '2', '-keyout', key, '-out', certificate],
    ...['-subj', '/CN=github.com', '-addext', 'subjectAltName=DNS:github.com'],
  ]);
  const state = { latest: '9.8.7', files: {}, requests: [], certificate };
  const server = createServer({ key: readFileSync(key), cert: readFileSync(certificate) }, (request, response) => {
    state.requests.push(`${request.method} ${request.url}`);
    const redirect = (location) => response.writeHead(302, { location }).end();
    if (request.url === `${RELEASES}/latest`) return redirect(`https://github.com${RELEASES}/tag/v${state.latest}`);
    if (request.url === `${RELEASES}/tag/v${state.latest}`) return response.end('a page');
    // GitHub sends the files from another address.
    if (request.url.startsWith(`${RELEASES}/download/`)) return redirect(request.url.replace(RELEASES, '/files'));
    const file = state.files[request.url.replace('/files/download/', '')];
    if (file === undefined) return response.writeHead(404).end('not found');
    if (typeof file === 'function') return file(request, response);
    response.end(file);
  });
  await new Promise((resolve, reject) => server.once('error', reject).listen(port, '127.0.0.1', resolve));
  state.port = server.address().port;
  state.stop = () => {
    server.closeAllConnections();
    server.close();
  };
  return state;
}
