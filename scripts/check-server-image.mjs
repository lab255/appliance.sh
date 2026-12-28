// Fails when the server image that new installs use by default cannot be read without a login.
//
//   node scripts/check-server-image.mjs            before a release: the newest published image
//   node scripts/check-server-image.mjs v1.70.0    after a release: the image in its signed release file
//
// It never uses the registry login of the computer. Build @appliance.sh/sdk first.
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';

const PLATFORMS = ['linux/amd64', 'linux/arm64'];
const ACCEPT = [
  'application/vnd.oci.image.index.v1+json',
  'application/vnd.docker.distribution.manifest.list.v2+json',
  'application/vnd.oci.image.manifest.v1+json',
  'application/vnd.docker.distribution.manifest.v2+json',
].join(', ');

/** `image` is `ghcr.io/<owner>/<name>` with `:tag` or `@digest`. Returns the digest per platform. */
export async function checkReadable(image, fetcher = fetch) {
  const parts = /^ghcr\.io\/([^:@]+)(?::([^@]+)|@(sha256:[0-9a-f]{64}))$/.exec(image);
  if (!parts) throw new Error(`not an image on ghcr.io with a tag or digest: ${image}`);
  const [, name, tag, digest] = parts;
  const get = async (what, url, headers = {}) => {
    const response = await fetcher(url, { headers, signal: AbortSignal.timeout(30_000) });
    if (!response.ok) throw new Error(`${image} cannot be read without a login: ${what} gave HTTP ${response.status}`);
    return response;
  };
  const { token } = await (
    await get('the anonymous token', `https://ghcr.io/token?service=ghcr.io&scope=repository:${name}:pull`)
  ).json();
  const read = (kind, reference) =>
    get(`${kind} ${reference}`, `https://ghcr.io/v2/${name}/${kind}/${reference}`, {
      authorization: `Bearer ${token}`,
      accept: ACCEPT,
    });
  const index = await (await read('manifests', digest ?? tag)).json();
  const found = {};
  for (const platform of PLATFORMS) {
    const entry = index.manifests?.find((m) => `${m.platform?.os}/${m.platform?.architecture}` === platform);
    if (!entry) throw new Error(`${image} has no image for ${platform}`);
    const manifest = await (await read('manifests', entry.digest)).json();
    await (await read('blobs', manifest.config.digest)).arrayBuffer();
    found[platform] = entry.digest;
  }
  return found;
}

/** The signed release file can take a moment to appear after its upload. */
export async function retry(work, attempts = 6, pause = () => new Promise((done) => setTimeout(done, 10_000))) {
  for (let attempt = 1; ; attempt++) {
    try {
      return await work();
    } catch (error) {
      if (attempt >= attempts) throw error;
      await pause();
    }
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const require = createRequire(import.meta.url);
  const { API_SERVER_IMAGE, releaseImage } = require('../packages/sdk/dist/cjs/release-evidence.js');
  const version = process.argv[2];
  try {
    const image = version ? await retry(() => releaseImage({ version })) : `${API_SERVER_IMAGE}:latest`;
    if (!image.startsWith(`${API_SERVER_IMAGE}@`) && !image.startsWith(`${API_SERVER_IMAGE}:`)) {
      throw new Error(`the release names ${image}, but the default address is ${API_SERVER_IMAGE}`);
    }
    const found = await retry(() => checkReadable(image), 3);
    console.log(`${image} can be read without a login:`, found);
  } catch (error) {
    console.error(`::error::${error.message}`);
    process.exit(1);
  }
}
