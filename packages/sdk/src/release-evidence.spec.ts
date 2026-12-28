import { describe, expect, it, vi } from 'vitest';
import { API_SERVER_IMAGE, releaseImage } from './release-evidence';
import { signReleaseEnvelope, type ReleaseEnvelope } from './models/release-trust';
import manifest from '../package.json';

const digest = `sha256:${'d'.repeat(64)}`;

describe('the server image of a release', () => {
  it('has the address that the release workflow of this repository publishes to', () => {
    const owner = /github\.com\/([^/]+)\//.exec(manifest.repository.url)?.[1];
    expect(API_SERVER_IMAGE).toBe(`ghcr.io/${owner}/api-server`);
  });

  it('is named by the digest in the signed release file', async () => {
    const privateKey = Uint8Array.from({ length: 32 }, (_, index) => index + 1);
    const payload: ReleaseEnvelope = {
      kind: 'control-plane-release',
      version: '1.70.0',
      generation: 1_070_000,
      notBefore: '2026-12-01T00:00:00Z',
      expires: '2027-01-31T00:00:00Z',
      artifacts: [
        { name: 'appliance-api-server-linux-x64', arch: 'x64', sha256: '1'.repeat(64), size: 1 },
        { name: 'appliance-api-server-linux-arm64', arch: 'arm64', sha256: '2'.repeat(64), size: 1 },
        { name: 'appliance-console.tar.gz', arch: 'any', sha256: '3'.repeat(64), size: 1 },
      ],
      image: { repository: API_SERVER_IMAGE, manifestDigest: digest },
    };
    const envelope = await signReleaseEnvelope(payload, privateKey);
    const { getPublicKeyAsync } = await import('@noble/ed25519');
    const publicKey = Buffer.from(await getPublicKeyAsync(privateKey)).toString('base64url');
    const fetcher = vi.fn<typeof fetch>(async (url) =>
      Response.json(String(url).endsWith('.sig.json') ? envelope : payload)
    );
    const options = {
      version: 'v1.70.0',
      fetcher,
      trust: { keys: { [envelope.keyId]: `ed25519:${publicKey}` }, generationFloor: 1 },
      now: new Date('2026-12-28T00:00:00Z'),
    };
    await expect(releaseImage(options)).resolves.toBe(`${API_SERVER_IMAGE}@${digest}`);

    payload.image.manifestDigest = `sha256:${'e'.repeat(64)}`;
    await expect(releaseImage(options)).rejects.toThrow();
  });
});
