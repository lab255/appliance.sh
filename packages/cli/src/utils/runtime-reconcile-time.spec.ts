// How long `ps` waits for the engine, with real programs in place of it.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { engineRuntimeStatusBackend, runtimePsRows } from './runtime-reconcile.js';
import type { RuntimeRecord } from './runtime-registry.js';

const app = (appId: string): RuntimeRecord => ({
  appId,
  version: '1.0.0',
  state: 'running',
  principalIp: '192.168.127.10',
  hostPorts: [],
  startedAt: '2026-08-29T00:00:00.000Z',
  updatedAt: '2026-08-29T00:00:00.000Z',
  poolVm: 'appliance-runtime',
});
const apps = ['one', 'two', 'three', 'four', 'five', 'six'].map(app);

describe.skipIf(process.platform === 'win32')('an engine that hangs', () => {
  let home: string;
  /** What it does for `$1`: `--version`, `status` or `runtime`. */
  const engine = (does: string) => {
    const file = path.join(home, 'engine');
    fs.writeFileSync(file, `#!/bin/sh\necho "$1" >> '${home}/calls'\n${does}\n`, { mode: 0o755 });
    vi.stubEnv('APPLIANCE_VM', file);
  };
  const calls = () => fs.readFileSync(path.join(home, 'calls'), 'utf8').trim().split('\n');
  /** Well above the limit, as this may be a busy computer, and well below what the engine takes. */
  const inTime = (patience: number) => {
    const begin = performance.now();
    const rows = runtimePsRows(apps, engineRuntimeStatusBackend(patience));
    expect(performance.now() - begin).toBeLessThan(10_000);
    expect(rows).toEqual(apps.map((record) => expect.objectContaining({ record, confirmed: false })));
  };

  beforeEach(() => {
    home = fs.mkdtempSync(path.join(os.tmpdir(), 'ps-time-'));
    // No other engine is found.
    vi.stubEnv('HOME', home);
    vi.stubEnv('PATH', '/usr/bin:/bin');
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    fs.rmSync(home, { recursive: true, force: true });
  });

  it('is asked once where it is, and then about each app', () => {
    engine(`case "$1" in status) echo '{"running":true}';; runtime) echo '{"state":"running"}';; esac`);
    const rows = runtimePsRows(apps, engineRuntimeStatusBackend(60_000));
    expect(rows.map(({ confirmed }) => confirmed)).toEqual(apps.map(() => true));
    expect(calls().filter((call) => call === '--version')).toHaveLength(1);
  });

  it('does not make it wait longer, if it does not even say its version', () => {
    engine('exec sleep 30');
    inTime(500);
    expect(calls()).toEqual(['--version']);
  });

  it('does not make it wait longer, if it does not end when it is asked to', () => {
    engine(`[ "$1" = --version ] && exit; trap '' TERM; echo '{"running":false}'; sleep 30`);
    inTime(2000);
  });

  it('is not believed for ending well once it is asked to', () => {
    engine(`[ "$1" = --version ] && exit; trap 'exit 0' TERM; echo '{"running":false}'; sleep 30 & wait`);
    inTime(2000);
  });

  it('has one limit for all apps', () => {
    engine(`[ "$1" = --version ] && exit; [ "$1" = status ] && echo '{"running":true}' && exit; exec sleep 30`);
    inTime(3000);
    // The first one took what there was.
    expect(calls().filter((call) => call === 'runtime').length).toBeLessThan(2);
  });
});
