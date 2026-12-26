import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  createProjectChanges,
  createRebuildQueue,
  shouldIgnorePath,
  watchMember,
  type ProjectChanges,
} from './dev-watch.js';

describe('shouldIgnorePath', () => {
  it('ignores dependency/VCS/build-output trees anywhere in the path', () => {
    expect(shouldIgnorePath('node_modules/express/index.js')).toBe(true);
    expect(shouldIgnorePath('src\\node_modules\\x.js')).toBe(true);
    expect(shouldIgnorePath('.git/HEAD')).toBe(true);
    expect(shouldIgnorePath('dist/main.js')).toBe(true);
    expect(shouldIgnorePath('target/debug/app')).toBe(true);
    expect(shouldIgnorePath('.svelte-kit/output/client/a1.js')).toBe(true);
    expect(shouldIgnorePath('.astro/types.d.ts')).toBe(true);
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

  it('holds everything until it is released, and asks whether a build is needed', async () => {
    const runs: string[] = [];
    const run = async (m: string) => {
      runs.push(m);
    };
    const q = createRebuildQueue(run, 10, { held: true, changed: (m) => m !== 'same' });
    q.notify('web');
    q.notify('same');
    await vi.advanceTimersByTimeAsync(50);
    expect(runs).toEqual([]);
    q.release();
    await vi.runAllTimersAsync();
    expect(runs).toEqual(['web']);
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

/** As on a disk that counts time in steps of two seconds. */
const clock = vi.hoisted(() => ({ coarse: false }));
vi.mock('node:fs', async (importOriginal) => {
  const original = await importOriginal<typeof import('node:fs')>();
  const STEP = BigInt(2e9);
  const lstatSync = (file: string, options: { bigint: true }) => {
    const stat = original.lstatSync(file, options);
    if (!clock.coarse) return stat;
    return Object.assign(stat, {
      mtimeNs: (stat.mtimeNs / STEP) * STEP,
      ctimeNs: (stat.ctimeNs / STEP) * STEP,
    });
  };
  return { ...original, lstatSync };
});

describe('createProjectChanges', () => {
  let dir: string;
  const write = (file: string, text: string) => {
    fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
    fs.writeFileSync(path.join(dir, file), text);
  };
  const remove = (file: string) => fs.rmSync(path.join(dir, file));

  beforeEach(() => {
    dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'dev-watch-')));
    write('index.js', 'first');
    write('public/logo.svg', 'logo');
  });
  afterEach(() => {
    clock.coarse = false;
    fs.rmSync(dir, { recursive: true, force: true });
  });

  /** One build whose script does `work`. */
  function build(changes: ProjectChanges, work: () => void = () => {}): void {
    changes.script(true);
    work();
    changes.script(false);
  }

  /** Builds as long as the last one asks for the next. */
  function buildsUntilQuiet(changes: ProjectChanges, work: (build: number) => void): number {
    for (let count = 1; count < 30; count++) {
      build(changes, () => work(count));
      if (!changes.changed()) return count;
    }
    return Infinity;
  }

  it('does not take a file with the same content for a change', () => {
    const changes = createProjectChanges(dir);
    write('index.js', 'first');
    expect(changes.changed()).toBe(false);
    write('index.js', 'second');
    expect(changes.changed()).toBe(true);
    expect(changes.changed()).toBe(false);
  });

  it('finds a second save of the same length at the same time', () => {
    clock.coarse = true;
    const changes = createProjectChanges(dir);
    for (const text of ['one', 'two', 'six', 'ten']) {
      write('index.js', text);
      expect(changes.changed()).toBe(true);
    }
    expect(changes.changed()).toBe(false);
  });

  it('builds again for each save while a script runs', () => {
    const changes = createProjectChanges(dir);
    for (const text of ['second', 'third']) {
      build(changes, () => write('index.js', text));
      expect(changes.changed()).toBe(true);
    }
    build(changes);
    expect(changes.changed()).toBe(false);
  });

  it('builds again for a deletion, during a script and right after', () => {
    const changes = createProjectChanges(dir);
    build(changes, () => remove('index.js'));
    expect(changes.changed()).toBe(true);
    build(changes);
    remove('public/logo.svg');
    expect(changes.changed()).toBe(true);
  });

  it('includes a save from before the script in the build', () => {
    const changes = createProjectChanges(dir);
    write('index.js', 'second');
    build(changes);
    expect(changes.changed()).toBe(false);
  });

  it('takes an unchanged file for a retry only after a failed build', async () => {
    const changes = createProjectChanges(dir);
    // Only the time of the file is different, and Windows counts it in steps.
    await new Promise((resolve) => setTimeout(resolve, 50));
    build(changes);
    changes.failed();
    expect(changes.changed()).toBe(false);
    write('index.js', 'first');
    expect(changes.changed()).toBe(true);
    write('index.js', 'first');
    expect(changes.changed()).toBe(false);
  });

  it.each<[string, number, (build: number) => void]>([
    ['the same bundle', 2, () => write('public/bundle.js', 'bundle')],
    ['another bundle each time', 3, (n) => write('public/bundle.js', `bundle ${n}`)],
    [
      'a file with a new name each time',
      3,
      (n) => {
        if (n > 1) remove(`public/assets-${n - 1}/app.js`);
        write(`public/assets-${n}/app.js`, 'bundle');
      },
    ],
    ['the source itself', 3, (n) => write('index.js', `formatted ${n}`)],
    // Neither changes in two builds in a row.
    ['two files by turns', 5, (n) => write(n % 2 ? 'index.js' : 'public/logo.svg', `build ${n}`)],
  ])('comes to an end when the script writes %s', (_what, most, work) => {
    const own: string[] = [];
    const changes = createProjectChanges(dir, (place) => own.push(place));
    expect(buildsUntilQuiet(changes, work)).toBeLessThanOrEqual(most);
    expect(own).toHaveLength(most > 2 ? 1 : 0);

    // The user's next change still counts, also in that place.
    write('public/bundle.js', 'mine');
    write('index.js', 'mine');
    expect(changes.changed()).toBe(true);
  });

  it('follows real changes of files', async () => {
    const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
    const script = "fs.writeFileSync('public/bundle.js', String(Date.now()))";
    const changes = createProjectChanges(dir);
    let builds = 0;
    const run = async () => {
      builds++;
      build(changes, () => execFileSync(process.execPath, ['-e', script], { cwd: dir }));
      queue.notify('web');
      await wait(100);
    };
    const queue = createRebuildQueue(run, 50, { changed: () => changes.changed() });
    const watcher = watchMember(dir, () => queue.notify('web'));
    await wait(300);
    write('index.js', 'second');
    await wait(3000);
    const first = builds;
    expect(first).toBeGreaterThanOrEqual(1);
    expect(first).toBeLessThanOrEqual(3);
    remove('index.js');
    await wait(1500);
    watcher.close();
    queue.close();
    expect(builds).toBeGreaterThan(first);
  }, 10_000);
});
