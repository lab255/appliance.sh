import { spawnSync } from 'node:child_process';
import { describe, expect, it } from 'vitest';

describe.each([[['runtime', 'search']], [['whoami']]])('appliance %j', (command) => {
  const run = (what: string) => {
    const args = ['--preload', './src/run-to-end-fixture.mjs', 'src/appliance.ts', ...command, what];
    const env = { ...process.env, NO_COLOR: '1', FORCE_COLOR: undefined };
    const { status, stdout, stderr } = spawnSync('bun', args, { encoding: 'utf8', input: 'x', timeout: 10_000, env });
    return { status, stdout, stderr };
  };

  it.each(['timer', 'server', 'input'])('runs to its end if it waits for WebCrypto after a %s', (what) => {
    expect(run(what)).toEqual({ status: 0, stdout: 'finished true\n', stderr: '' });
  });

  it('fails if it ends in the middle', () => {
    expect(run('nothing')).toEqual({
      status: 1,
      stdout: '',
      stderr: 'This command ended before it was finished.\n',
    });
  });

  it('still says itself how it failed, or that it has ended', () => {
    expect(run('failure')).toEqual({ status: 1, stdout: '', stderr: expect.stringContaining('it failed') });
    expect(run('failure').stderr).not.toContain('ended before');
    expect(run('exit')).toEqual({ status: 0, stdout: '', stderr: '' });
  });
});
