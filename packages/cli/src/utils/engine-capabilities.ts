import { spawnSync } from 'node:child_process';
import { vmBinary } from './sandbox.js';

/** One entry of `appliance-vm capabilities --json` (docs/capabilities.md). */
export type EngineCapability = { status: 'available' } | { status: 'unavailable' | 'unknown'; reason: string };

/** Ask the engine once what it can do, and look things up by name. Undefined
 *  only for an engine from before `capabilities`; no clear answer is `unknown`. */
export function engineCapabilities(
  engine: string[] = [vmBinary()],
  timeout = 30_000
): (name: string) => EngineCapability | undefined {
  const [program, ...args] = engine;
  const { error, status, stdout, stderr } = spawnSync(program, [...args, 'capabilities', '--json'], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    timeout,
    killSignal: 'SIGKILL',
  });
  if (status === 0 && !error) return (name) => findCapability(stdout, name);
  // How the engine's argument parser turns down a command it does not have.
  if (status === 2 && stderr.includes("unrecognized subcommand 'capabilities'")) return () => undefined;
  const late = (error as NodeJS.ErrnoException | undefined)?.code === 'ETIMEDOUT';
  return () => unknown(late ? 'The engine did not answer in time.' : 'The engine failed when asked what it can do.');
}

export function findCapability(json: string, name: string): EngineCapability {
  let report: unknown;
  try {
    report = JSON.parse(json);
  } catch {
    return unknown(UNREADABLE);
  }
  if (!isObject(report)) return unknown(UNREADABLE);
  if (report.formatVersion !== 1) {
    return unknown('The engine answers in a format this version does not know: update Appliance.');
  }
  const entries: unknown = report.capabilities;
  if (!Array.isArray(entries) || !entries.every(isEntry)) return unknown(UNREADABLE);
  const [found, ...more] = entries.filter((entry) => entry.name === name);
  if (more.length > 0) return unknown(UNREADABLE);
  return found ?? unknown(`This engine does not say whether it has ${name}: update Appliance.`);
}

const UNREADABLE = 'The engine gave an answer that cannot be read.';

const unknown = (reason: string): EngineCapability => ({ status: 'unknown', reason });

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null;

function isEntry(entry: unknown): entry is { name: string } & EngineCapability {
  if (!isObject(entry) || typeof entry.name !== 'string') return false;
  if (entry.status === 'available') return true;
  return (entry.status === 'unavailable' || entry.status === 'unknown') && typeof entry.reason === 'string';
}
