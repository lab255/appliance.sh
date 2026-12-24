import { afterEach, describe, expect, it, vi } from 'vitest';
import { runRuntimeSearch } from './appliance-runtime-search';

const entry = (name: string, more = {}) => ({
  appId: `org.example.${name.toLowerCase()}`,
  name,
  version: '1.2.0',
  description: 'Stays here.',
  license: 'MIT',
  categories: ['Writing'],
  publisher: { name: 'Example', tier: 'known' },
  ...more,
});

vi.mock('./utils/catalogue-index.js', () => ({
  loadCatalogueIndex: async () => ({
    payload: { entries: [entry('Journal'), entry('Ledger'), entry('Pro', { paid: true })] },
    stale: true,
    verifiedAt: '2026-12-01T00:00:00.000Z',
  }),
}));

describe('runtime search --json', () => {
  afterEach(() => vi.restoreAllMocks());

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

  it('takes the words to look for in any order with it', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    await runRuntimeSearch(['--json', 'ledger']);
    expect(JSON.parse(log.mock.calls[0][0]).entries).toHaveLength(1);
  });
});
