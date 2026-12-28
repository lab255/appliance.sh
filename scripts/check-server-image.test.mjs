import { test } from 'node:test';
import assert from 'node:assert/strict';
import { checkReadable, retry } from './check-server-image.mjs';

const digest = (letter) => `sha256:${letter.repeat(64)}`;
const image = `ghcr.io/owner/api-server@${digest('a')}`;

function registry(change = {}) {
  const base = 'https://ghcr.io/v2/owner/api-server';
  const platform = (architecture, letter) => ({ digest: digest(letter), platform: { os: 'linux', architecture } });
  const answers = {
    'https://ghcr.io/token?service=ghcr.io&scope=repository:owner/api-server:pull': { token: 'anonymous' },
    [`${base}/manifests/${digest('a')}`]: { manifests: [platform('amd64', 'b'), platform('arm64', 'c')] },
    [`${base}/manifests/${digest('b')}`]: { config: { digest: digest('d') } },
    [`${base}/manifests/${digest('c')}`]: { config: { digest: digest('e') } },
    [`${base}/blobs/${digest('d')}`]: {},
    [`${base}/blobs/${digest('e')}`]: {},
    ...change,
  };
  return async (url, { headers }) => {
    if (!url.includes('/token?')) assert.equal(headers.authorization, 'Bearer anonymous');
    const answer = answers[url] ?? 404;
    return typeof answer === 'number' ? new Response('{}', { status: answer }) : Response.json(answer);
  };
}

test('accepts an image that everybody can read for both processors', async () => {
  assert.deepEqual(await checkReadable(image, registry()), {
    'linux/amd64': digest('b'),
    'linux/arm64': digest('c'),
  });
});

test('fails when the registry wants a login', async () => {
  const token = 'https://ghcr.io/token?service=ghcr.io&scope=repository:owner/api-server:pull';
  await assert.rejects(checkReadable(image, registry({ [token]: 401 })), /cannot be read without a login.*401/);
});

test('fails when the version is not there', async () => {
  await assert.rejects(checkReadable('ghcr.io/owner/api-server:9.9.9', registry()), /manifests 9\.9\.9 gave HTTP 404/);
});

test('fails when one processor or its content is missing', async () => {
  const url = `https://ghcr.io/v2/owner/api-server`;
  const one = { manifests: [{ digest: digest('b'), platform: { os: 'linux', architecture: 'amd64' } }] };
  await assert.rejects(checkReadable(image, registry({ [`${url}/manifests/${digest('a')}`]: one })), /linux\/arm64/);
  await assert.rejects(checkReadable(image, registry({ [`${url}/blobs/${digest('e')}`]: 403 })), /HTTP 403/);
});

test('tries again, and gives the last reason up', async () => {
  let calls = 0;
  const pause = async () => {};
  assert.equal(
    await retry(async () => (++calls < 3 ? Promise.reject(new Error('early')) : 'there'), 3, pause),
    'there'
  );
  await assert.rejects(
    retry(() => Promise.reject(new Error('gone')), 2, pause),
    /gone/
  );
});
