import { describe, expect, it } from 'vitest';
import { findCapability } from './engine-capabilities.js';

describe('findCapability', () => {
  const report = (formatVersion: number) =>
    JSON.stringify({
      formatVersion,
      backend: 'wsl',
      capabilities: [{ name: 'dev-ports', status: 'unknown', reason: 'x' }],
    });

  it('finds an entry by name', () => {
    expect(findCapability(report(1), 'dev-ports')).toMatchObject({ status: 'unknown', reason: 'x' });
  });

  it('says nothing about a name, a format or an answer it does not know', () => {
    expect(findCapability(report(1), 'later')).toBeUndefined();
    expect(findCapability(report(2), 'dev-ports')).toBeUndefined();
    expect(findCapability('usage: …', 'dev-ports')).toBeUndefined();
    expect(findCapability('{"formatVersion":1}', 'dev-ports')).toBeUndefined();
  });
});
