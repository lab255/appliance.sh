// An HTTPS server on this computer that answers like the releases on GitHub,
// for the tests of the install scripts.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:https';
import { join } from 'node:path';
import { manifestText, testKey } from './manifest-cases.mjs';

const RELEASES = '/lab255/appliance.sh/releases';

export function command(name, args, options = {}) {
  const result = spawnSync(name, args, { encoding: 'utf8', ...options });
  assert.equal(result.status, 0, `${name} ${args.join(' ')}\n${result.error ?? ''}${result.stdout}${result.stderr}`);
  return result.stdout;
}

/** `state.latest` is the latest version, and `state.files` maps `v1.2.3/name` to
 *  the content of a file or to a function that answers the request.
 *  `state.requests` collects what was asked for. `state.key` is the key of this
 *  release, and `state.publish` adds files with their signed list. */
export async function startFakeRelease(folder, port = 0) {
  const certificate = join(folder, 'certificate.pem');
  const key = join(folder, 'certificate-key.pem');
  command('openssl', [
    ...['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '2', '-keyout', key, '-out', certificate],
    ...['-subj', '/CN=github.com', '-addext', 'subjectAltName=DNS:github.com'],
  ]);
  const state = { latest: '9.8.7', files: {}, requests: [], certificate, key: testKey() };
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
    // With its length, as GitHub does.
    response.writeHead(200, { 'content-length': Buffer.byteLength(file) }).end(file);
  });
  await new Promise((resolve, reject) => server.once('error', reject).listen(port, '127.0.0.1', resolve));
  state.port = server.address().port;
  state.publish = (version, part, files) => {
    for (const [name, content] of files) state.files[`v${version}/${name}`] = content;
    state.sign(version, part, manifestText(part, version, files));
  };
  state.sign = (version, part, list, signature = state.key.sign(list)) => {
    state.files[`v${version}/appliance-install-${part}.txt`] = list;
    state.files[`v${version}/appliance-install-${part}.txt.sig`] = signature;
  };
  state.stop = () => {
    server.closeAllConnections();
    server.close();
  };
  return state;
}

/** A `curl` for a folder that comes first in the PATH. It sends requests to the
 *  release on this computer, and fails when the script lets curl read the
 *  settings of the user. */
export function shellCurl(folder, release) {
  writeFileSync(
    join(folder, 'curl'),
    `#!/bin/sh
     if [ "$1" != -q ]; then exit 99; fi
     exec /usr/bin/curl "$@" --connect-to "github.com:443:127.0.0.1:\${TEST_PORT:-${release.port}}" --cacert '${release.certificate}'
    `,
    { mode: 0o755 }
  );
}

/** The same for PowerShell, where the script uses the full path of curl. */
export const powershellCurl = (release) => `
  function Invoke-TestCurl {
    if ($args[0] -cne '-q') { throw 'curl must ignore the settings of the user.' }
    $port = '${release.port}'
    if ($env:TEST_PORT) { $port = $env:TEST_PORT }
    # Another way to write the path, which is not the alias.
    & "$([Environment]::SystemDirectory)\\.\\curl.exe" @args --connect-to "github.com:443:127.0.0.1:$port" --cacert '${release.certificate}' --ssl-no-revoke
  }
  Set-Alias "$([Environment]::SystemDirectory)\\curl.exe" Invoke-TestCurl
`;

/** The text of a script with other values for the lines that start like this. */
export function withLines(text, lines) {
  for (const [start, line] of Object.entries(lines)) {
    const at = text.indexOf(`\n${start}`) + 1;
    assert(at > 0, `The script has no line "${start}".`);
    text = `${text.slice(0, at)}${line}${text.slice(text.indexOf('\n', at))}`;
  }
  return text;
}
export const shellKeys = (...keys) => ({ "public_keys='": `public_keys='${keys.join('\n')}'` });
export const powershellKeys = (...keys) => ({
  '  $publicKeys = @(': `  $publicKeys = @(${keys.map((key) => `'${key}'`).join(', ')})`,
});
