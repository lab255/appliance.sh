import { spawnSync } from 'node:child_process';
import { resolveVmBinary } from './microvm-up.js';
import type { RuntimeRecord, RuntimeState } from './runtime-registry.js';

export interface RuntimeSupervisorStatus extends Record<string, unknown> {
  state?: unknown;
  exitCode?: unknown;
  services?: unknown[];
}

export interface RuntimeStatusBackend {
  /** Null if the engine did not say. */
  poolRunning(poolVm: string): boolean | null;
  /** Null if the engine did not say. For an app that is not there, its state is `missing`. */
  appStatus(poolVm: string, appId: string): RuntimeSupervisorStatus | null;
}

export interface RuntimePsRow {
  record: RuntimeRecord;
  status: RuntimeSupervisorStatus | null;
  /** The engine says so now. If not, the state is the last one that was known. */
  confirmed: boolean;
}

export function isWarmRuntimeState(state: RuntimeState): boolean {
  return state === 'starting' || state === 'running' || state === 'degraded';
}

/**
 * Reconcile a registry claim against both resident-process and supervisor
 * truth. Runtime pools deliberately do not auto-start apps after a restart;
 * an absent pool or supervisor row therefore becomes a durable stopped row.
 * An engine that does not answer says nothing, so the claim stays as it is.
 */
export function reconcileRuntimeRecord(
  record: RuntimeRecord,
  backend: RuntimeStatusBackend,
  now = new Date().toISOString()
): RuntimePsRow {
  const isUp = backend.poolRunning(record.poolVm);
  const status = isUp ? backend.appStatus(record.poolVm, record.appId) : null;
  const state = runtimeState(status?.state);
  const hasAnswered = isUp === false || state !== undefined;
  if (!hasAnswered) return { record, status, confirmed: false };
  if (!isWarmRuntimeState(record.state)) {
    // Only `runtime open` starts one, and notes it.
    const isBack = state !== undefined && state !== 'missing' && isWarmRuntimeState(state);
    return { record, status, confirmed: !isBack };
  }
  if (!state || state === 'stopped' || state === 'missing') {
    return { record: stoppedRecord(record, now), status, confirmed: true };
  }
  return {
    record: {
      ...record,
      state,
      ...(numberOrUndefined(status?.exitCode) == null ? {} : { exitCode: numberOrUndefined(status?.exitCode) }),
      updatedAt: now,
    },
    status,
    confirmed: true,
  };
}

/** Reconcile every registry row for `runtime ps`, retaining stopped/exited
 * supervisor detail while pruning rows the live supervisor says are absent. */
export function runtimePsRows(
  records: RuntimeRecord[],
  backend: RuntimeStatusBackend,
  now = new Date().toISOString()
): RuntimePsRow[] {
  const rows: RuntimePsRow[] = [];
  for (const record of records) {
    const reconciled = reconcileRuntimeRecord(record, backend, now);
    const { status, confirmed } = reconciled;
    if (status?.state === 'missing') continue;

    const state = runtimeState(status?.state);
    const exitCode = numberOrUndefined(status?.exitCode);
    const detailed =
      state === 'exited' || state === 'failed'
        ? { ...reconciled.record, state, ...(exitCode === undefined ? {} : { exitCode }) }
        : reconciled.record;
    rows.push({ record: detailed, status, confirmed });
  }
  return rows;
}

/**
 * For one `ps`, which keeps other commands waiting while it asks. All of its questions together, finding the engine
 * too, take no longer than `patience`. An engine that hangs is one that did not answer.
 */
export function engineRuntimeStatusBackend(patience = 15_000): RuntimeStatusBackend {
  const end = performance.now() + patience;
  const timeLeft = () => Math.ceil(end - performance.now());
  let binary: string | null | undefined;
  const ask = (args: string[]) => {
    if (binary === undefined) binary = resolveVmBinary(timeLeft);
    const timeout = timeLeft();
    return timeout > 0 ? runEngineJson(binary, args, timeout) : null;
  };
  return {
    poolRunning(poolVm) {
      const status = ask(['status', poolVm]);
      return typeof status?.running === 'boolean' ? status.running : null;
    },
    appStatus: (poolVm, appId) => ask(['runtime', 'status', poolVm, appId]),
  };
}

/** Whether it runs, or `unknown` if the engine does not say. */
export function askEngine({ poolVm, appId }: Pick<RuntimeRecord, 'poolVm' | 'appId'>): 'up' | 'down' | 'unknown' {
  const pool = runEngineJson(resolveVmBinary(), ['status', poolVm]);
  if (typeof pool?.running !== 'boolean') return 'unknown';
  if (!pool.running) return 'down';
  const state = runtimeState(runEngineJson(resolveVmBinary(), ['runtime', 'status', poolVm, appId])?.state);
  if (!state) return 'unknown';
  return state !== 'missing' && isWarmRuntimeState(state) ? 'up' : 'down';
}

function stoppedRecord(record: RuntimeRecord, now: string): RuntimeRecord {
  return { ...record, state: 'stopped', exitCode: undefined, updatedAt: now };
}

function runtimeState(value: unknown): RuntimeState | 'missing' | undefined {
  return typeof value === 'string' &&
    ['starting', 'running', 'degraded', 'stopped', 'exited', 'failed', 'missing'].includes(value)
    ? (value as RuntimeState | 'missing')
    : undefined;
}

function numberOrUndefined(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

function runEngineJson(binary: string | null, args: string[], timeout?: number): RuntimeSupervisorStatus | null {
  if (!binary) return null;
  const result = spawnSync(binary, args, {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'ignore'],
    timeout,
    // One that hangs may not end when it is asked to.
    killSignal: 'SIGKILL',
  });
  // One that ran out of time can have ended with 0 all the same.
  if (result.error || result.status !== 0) return null;
  try {
    const parsed = JSON.parse(result.stdout) as unknown;
    return parsed && typeof parsed === 'object' ? (parsed as RuntimeSupervisorStatus) : null;
  } catch {
    return null;
  }
}
