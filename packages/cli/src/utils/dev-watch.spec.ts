import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createBuildWrites, createRebuildQueue, shouldIgnorePath, watchMember } from './dev-watch.js';

describe('shouldIgnorePath', () => {
  it('ignores dependency/VCS/build-output trees anywhere in the path', () => {
    expect(shouldIgnorePath('node_modules/express/index.js')).toBe(true);
    expect(shouldIgnorePath('src\\node_modules\\x.js')).toBe(true);
    expect(shouldIgnorePath('.git/HEAD')).toBe(true);
    expect(shouldIgnorePath('dist/main.js')).toBe(true);
    expect(shouldIgnorePath('target/debug/app')).toBe(true);
    expect(shouldIgnorePath('__pycache__/app.cpython-312.pyc')).toBe(true);
  });

  it('ignores editor/OS noise and the build artifact', () => {
    expect(shouldIgnorePath('server.js~')).toBe(true);
    expect(shouldIgnorePath('.server.js.swp')).toBe(true);
    expect(shouldIgnorePath('.DS_Store')).toBe(true);
    expect(shouldIgnorePath('appliance.zip')).toBe(true);
  });

  it('keeps real source, including dotfiles like .env.dev', () => {
    expect(shouldIgnorePath('server.js')).toBe(false);
    expect(shouldIgnorePath('src/routes/index.ts')).toBe(false);
    expect(shouldIgnorePath('Dockerfile')).toBe(false);
    // Env files feed the deploy — a change should redeploy.
    expect(shouldIgnorePath('.env.dev')).toBe(false);
  });
});

describe('createRebuildQueue', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it('debounces a burst of notifies into one run', async () => {
    const runs: string[] = [];
    const q = createRebuildQueue(async (m) => {
      runs.push(m);
    }, 300);
    q.notify('web');
    q.notify('web');
    await vi.advanceTimersByTimeAsync(200);
    q.notify('web'); // resets the debounce
    await vi.advanceTimersByTimeAsync(299);
    expect(runs).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    await vi.runAllTimersAsync();
    expect(runs).toEqual(['web']);
    q.close();
  });

  it('serializes builds across members', async () => {
    const order: string[] = [];
    let release: (() => void) | null = null;
    const q = createRebuildQueue(async (m) => {
      order.push(`start:${m}`);
      await new Promise<void>((resolve) => {
        release = resolve;
      });
      order.push(`end:${m}`);
    }, 10);
    q.notify('a');
    q.notify('b');
    await vi.advanceTimersByTimeAsync(10);
    expect(order).toEqual(['start:a']); // b waits for a
    release!();
    await vi.runAllTimersAsync();
    expect(order[1]).toBe('end:a');
    expect(order[2]).toBe('start:b');
    release!();
    await vi.runAllTimersAsync();
    expect(order[3]).toBe('end:b');
    q.close();
  });

  it('queues exactly one follow-up for a member dirtied mid-build', async () => {
    const runs: string[] = [];
    let release: (() => void) | null = null;
    const q = createRebuildQueue(async (m) => {
      runs.push(m);
      await new Promise<void>((resolve) => {
        release = resolve;
      });
    }, 10);
    q.notify('web');
    await vi.advanceTimersByTimeAsync(10);
    expect(runs).toEqual(['web']); // building
    // Three saves during the build coalesce into ONE follow-up.
    q.notify('web');
    await vi.advanceTimersByTimeAsync(10);
    q.notify('web');
    await vi.advanceTimersByTimeAsync(10);
    release!();
    await vi.runAllTimersAsync();
    expect(runs).toEqual(['web', 'web']);
    release!();
    await vi.runAllTimersAsync();
    expect(runs).toEqual(['web', 'web']); // no third build
    q.close();
  });

  it('keeps pumping after a failed build', async () => {
    const runs: string[] = [];
    const q = createRebuildQueue(async (m) => {
      runs.push(m);
      if (m === 'bad') throw new Error('boom');
    }, 10);
    q.notify('bad');
    await vi.advanceTimersByTimeAsync(10);
    await vi.runAllTimersAsync();
    q.notify('good');
    await vi.advanceTimersByTimeAsync(10);
    await vi.runAllTimersAsync();
    expect(runs).toEqual(['bad', 'good']);
    q.close();
  });

  it('drops everything after close', async () => {
    const runs: string[] = [];
    const q = createRebuildQueue(async (m) => {
      runs.push(m);
    }, 10);
    q.notify('web');
    q.close();
    await vi.advanceTimersByTimeAsync(50);
    await vi.runAllTimersAsync();
    expect(runs).toEqual([]);
  });
});

describe('createBuildWrites', () => {
  let dir: string;
  const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
  const write = (file: string) => fs.writeFileSync(path.join(dir, file), String(Math.random()));

  beforeEach(() => {
    dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'dev-watch-')));
  });
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

  /** One build that does `work`; the pauses keep its times apart from ours. */
  async function build(writes: ReturnType<typeof createBuildWrites>, work: () => void): Promise<void> {
    await wait(20);
    writes.building(true);
    work();
    writes.building(false);
    await wait(20);
  }

  it('knows a file by the second build that writes it', async () => {
    const writes = createBuildWrites(dir);
    await build(writes, () => write('bundle.js'));
    expect(writes.isOwn('bundle.js')).toBe(false);
    await build(writes, () => write('bundle.js'));
    expect(writes.isOwn('bundle.js')).toBe(true);
  });

  it('never takes a save for the work of the build', async () => {
    const writes = createBuildWrites(dir);
    await build(writes, () => write('bundle.js'));
    writes.isOwn('bundle.js');
    // Saved while the next build runs, and after it.
    await build(writes, () => {
      write('bundle.js');
      write('server.js');
    });
    expect(writes.isOwn('server.js')).toBe(false);
    write('bundle.js');
    expect(writes.isOwn('bundle.js')).toBe(false);
  });

  it('leaves out a temporary file of the build, but not a later deletion', async () => {
    const writes = createBuildWrites(dir);
    expect(writes.isOwn('gone.js')).toBe(false);
    await build(writes, () => {});
    expect(writes.isOwn('config.timestamp-1.mjs')).toBe(true);
    vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 5000);
    expect(writes.isOwn('gone.js')).toBe(false);
    vi.restoreAllMocks();
  });

  it('ends after a build whose script writes into the project', async () => {
    write('server.js');
    const script = "fs.writeFileSync('bundle.js', String(Date.now()))";
    const writes = createBuildWrites(dir);
    let builds = 0;
    const queue = createRebuildQueue(async () => {
      builds++;
      writes.building(true);
      execFileSync(process.execPath, ['-e', script], { cwd: dir });
      writes.building(false);
      await wait(200);
    }, 50);
    const watcher = watchMember(dir, () => queue.notify('web'), writes);
    await wait(300);
    write('server.js');
    await wait(3000);
    watcher.close();
    queue.close();
    expect(builds).toBeGreaterThanOrEqual(1);
    expect(builds).toBeLessThanOrEqual(3);
  }, 10_000);
});
