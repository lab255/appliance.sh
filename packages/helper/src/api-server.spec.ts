import { afterEach, describe, expect, it, vi } from 'vitest';
import { IN_CLUSTER_API_SERVER_HOSTNAME, apiServerUrlForHostPort, mintApiKey } from './api-server.js';

describe('apiServerUrlForHostPort', () => {
  it('carries the host port so deploy-result URLs are clickable from the host', () => {
    expect(apiServerUrlForHostPort(8081)).toBe(`http://${IN_CLUSTER_API_SERVER_HOSTNAME}:8081`);
  });

  it('omits the default HTTP port', () => {
    expect(apiServerUrlForHostPort(80)).toBe(`http://${IN_CLUSTER_API_SERVER_HOSTNAME}`);
  });

  it('stays on the hostname every saved profile already uses', () => {
    // The guest api-server's ingress route (guest.rs APISERVER_COMMON)
    // and every persisted profile URL both hang off this exact
    // hostname — changing it breaks existing credentials.
    expect(IN_CLUSTER_API_SERVER_HOSTNAME).toBe('api.appliance.localhost');
  });
});

describe('mintApiKey', () => {
  afterEach(() => vi.unstubAllGlobals());

  it.each([
    ['a refusal', '{"secret":"sk_hidden"}', 500],
    ['a key without its id', '{"secret":"sk_hidden"}', 200],
    ['an answer that is not JSON', 'sk_hidden', 200],
    ['a text', '"sk_hidden"', 200],
    ['nothing', 'null', 200],
  ])('does not show the answer in its error: %s', async (_what, body, status) => {
    vi.stubGlobal('fetch', async () => new Response(body, { status }));
    const error = await mintApiKey('http://vm', 'token').catch((cause: Error) => cause);
    expect(String(error)).toContain('mint api key failed');
    expect(String(error)).not.toContain('sk_hid');
  });
});
