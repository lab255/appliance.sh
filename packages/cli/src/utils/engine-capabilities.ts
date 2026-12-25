import { spawnSync } from 'node:child_process';
import { vmBinary } from './sandbox.js';

/** One entry of `appliance-vm capabilities --json` (docs/capabilities.md). */
export interface EngineCapability {
  status: 'available' | 'unavailable' | 'unknown';
  reason?: string;
}

/** What the engine says about one thing it may be able to do, or undefined
 *  when it does not say, as engines from before `capabilities` do not. */
export function engineCapability(name: string): EngineCapability | undefined {
  const { status, stdout } = spawnSync(vmBinary(), ['capabilities', '--json'], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'ignore'],
  });
  return status === 0 ? findCapability(stdout, name) : undefined;
}

export function findCapability(json: string, name: string): EngineCapability | undefined {
  try {
    const report = JSON.parse(json) as {
      formatVersion?: unknown;
      capabilities: ({ name: string } & EngineCapability)[];
    };
    if (report.formatVersion !== 1) return undefined;
    return report.capabilities.find((entry) => entry.name === name);
  } catch {
    return undefined;
  }
}
