import { describe, expect, it } from 'vitest';
import { engineCapabilities, findCapability } from './engine-capabilities.js';

const entry = { name: 'dev-ports', status: 'available' };
const report = (capabilities: unknown, formatVersion: unknown = 1) =>
  JSON.stringify({ formatVersion, backend: 'vz', capabilities });

describe('findCapability', () => {
  it('finds an entry by name', () => {
    const no = { name: 'copy-files', status: 'unavailable', reason: 'x' };
    expect(findCapability(report([entry, no]), 'dev-ports')).toMatchObject({ status: 'available' });
    expect(findCapability(report([entry, no]), 'copy-files')).toMatchObject({ status: 'unavailable', reason: 'x' });
  });

  it('is unknown for a name or a format it does not know', () => {
    for (const json of [report([]), report([entry], 2), report([entry], '1'), '{}']) {
      expect(findCapability(json, 'dev-ports')).toEqual({
        status: 'unknown',
        reason: expect.stringContaining('update Appliance.'),
      });
    }
  });

  it('trusts no answer with something wrong in it', () => {
    const wrong = [null, 'x', {}, { name: 1, status: 'available' }, { name: 'a', status: 'yes' }];
    const broken = [
      ...[...wrong, { name: 'a', status: 'unknown' }, entry].map((other) => report([entry, other])),
      ...[report(undefined), report({ 0: entry }), 'null', 'usage: …', ''],
    ];
    for (const json of broken) {
      expect(findCapability(json, 'dev-ports'), json).toEqual({
        status: 'unknown',
        reason: 'The engine gave an answer that cannot be read.',
      });
    }
  });
});

describe('engineCapabilities', () => {
  const ask = (script: string, timeout?: number) =>
    engineCapabilities([process.execPath, '-e', script, '--'], timeout)('dev-ports');
  const print = `process.stdout.write(${JSON.stringify(report([entry]))});`;

  it('asks the engine', () => {
    expect(ask(`if (process.argv.slice(1).join(' ') === 'capabilities --json') ${print}`)).toMatchObject({
      status: 'available',
    });
  });

  it('is undefined only for an engine that does not have the command', () => {
    const say = (text: string, code: number) =>
      ask(`console.error(${JSON.stringify(text)}); process.exitCode = ${code}`);
    expect(say("error: unrecognized subcommand 'capabilities'", 2)).toBeUndefined();
    expect(say("error: unrecognized subcommand 'capabilities'", 1)).toMatchObject({ status: 'unknown' });
    expect(say("error: unrecognized subcommand 'other'", 2)).toMatchObject({ status: 'unknown' });
    expect(say("error: unexpected argument '--json' found", 2)).toMatchObject({ status: 'unknown' });
  });

  it('is unknown when the engine crashes, hangs or is not there', () => {
    const failed = { status: 'unknown', reason: 'The engine failed when asked what it can do.' };
    expect(ask(`${print} process.exitCode = 1`)).toEqual(failed);
    expect(ask(`${print} process.kill(process.pid, 'SIGKILL')`)).toEqual(failed);
    expect(engineCapabilities(['/no/such/engine'])('dev-ports')).toEqual(failed);
    expect(ask(`${print} setInterval(() => {}, 1000)`, 1500)).toEqual({
      status: 'unknown',
      reason: 'The engine did not answer in time.',
    });
  });
});
