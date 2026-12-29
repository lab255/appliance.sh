import { afterEach, describe, expect, it, vi } from 'vitest';
import { CatalogueTrustError } from '@appliance.sh/sdk';
import { runRuntimeSearch } from './appliance-runtime-search';

const entry = (name: string, more = {}) => ({
  appId: `org.example.${name.toLowerCase()}`,
  name,
  version: '1.2.0',
  description: 'Stays here.',
  license: 'MIT',
  categories: ['Writing'],
  publisher: { name: 'Example', tier: 'known' },
  bundle: { url: `https://apps.example.test/${name}.appliance.zip` },
  ...more,
});

let failure: Error | undefined;
let stale = true;
let refused: Error | undefined;
vi.mock('./utils/catalogue-index.js', () => ({
  loadCatalogueIndex: async ({ onSaved }: { onSaved: (why: unknown) => void }) => {
    if (failure) throw failure;
    if (refused) onSaved(refused);
    return {
      payload: { entries: [entry('Journal'), entry('Ledger'), entry('Pro', { paid: true })] },
      stale,
      verifiedAt: '2026-12-01T00:00:00.000Z',
    };
  },
}));

describe('runtime search --json', () => {
  afterEach(() => {
    failure = undefined;
    stale = true;
    refused = undefined;
    vi.restoreAllMocks();
  });

  it('prints one JSON document with whether it is stale, and nothing else', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    await runRuntimeSearch(['--json']);
    expect(log).toHaveBeenCalledTimes(1);
    expect(error).not.toHaveBeenCalled();
    const said = JSON.parse(log.mock.calls[0][0]);
    expect(said.entries.map((e: { name: string }) => e.name)).toEqual(['Journal', 'Ledger']);
    expect(said).toMatchObject({ stale: true, verifiedAt: '2026-12-01T00:00:00.000Z' });
  });

  it('says why there is none in codes only, and fails as it does without it', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    failure = new CatalogueTrustError('bad-signature', 'about https://example.test/ and /a/path');
    await expect(runRuntimeSearch(['--json'])).rejects.toBe(failure);
    expect(log.mock.calls).toEqual([['{"error":{"code":"unverified","reason":"bad-signature"}}']]);
    log.mockClear();
    await expect(runRuntimeSearch([])).rejects.toBe(failure);
    expect(log).not.toHaveBeenCalled();
  });

  it('shows without it what `install` accepts, unless the list is too old to install from', async () => {
    const said: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((line) => void said.push(line));
    vi.spyOn(console, 'error').mockImplementation((line) => void said.push(line));
    stale = false;
    await runRuntimeSearch(['journal']);
    expect(said).toEqual([
      'NAME\tVERSION\tLICENSE\tPUBLISHER\tURL',
      'Journal\t1.2.0\tMIT\tExample\thttps://apps.example.test/Journal.appliance.zip',
      'To install one: appliance runtime install <url>',
      'Verified signed index at 2026-12-01T00:00:00.000Z.',
    ]);
    said.length = 0;
    stale = true;
    await runRuntimeSearch(['journal']);
    expect(said.join('\n')).toContain('nothing in it can be installed now');
    expect(said.join('\n')).not.toContain('To install one');
    // The saved list is new enough, but `install` refuses while no new one can be verified.
    for (stale of [false, true]) {
      said.length = 0;
      refused = new CatalogueTrustError('bad-signature', 'x');
      await runRuntimeSearch(['journal']);
      expect(said[0]).toMatch(/could not be verified, so it was not used.*nothing in it can be installed now/);
      expect(said.join('\n')).not.toMatch(/To install one|internet connection/);
    }
    // Without a network, a new enough one will do.
    said.length = 0;
    stale = false;
    refused = new Error('no network');
    await runRuntimeSearch(['journal']);
    expect(said.join('\n')).toContain('To install one');
    expect(said.join('\n')).not.toContain('Warning');
  });

  it('takes the words to look for in any order with it', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    await runRuntimeSearch(['--json', 'ledger']);
    expect(JSON.parse(log.mock.calls[0][0]).entries).toHaveLength(1);
  });
});
