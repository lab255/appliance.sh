import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createDevChanges, createRebuildQueue, MAX_IN_A_ROW, shouldIgnorePath, type DevChanges } from './dev-watch.js';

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
    expect(shouldIgnorePath('dev.log')).toBe(true);
    expect(shouldIgnorePath('.appliance-tmp-a1b2/requirements.txt')).toBe(true);
  });

  it('keeps real source, including dotfiles like .env.dev', () => {
    expect(shouldIgnorePath('server.js')).toBe(false);
    expect(shouldIgnorePath('src/routes/index.ts')).toBe(false);
    expect(shouldIgnorePath('src/log.ts')).toBe(false);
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
    const q = createRebuildQueue(run, 10, { held: true, toBuild: (m) => (m === 'same' ? [] : [m]) });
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

describe('createDevChanges', () => {
  let dir: string;
  let pauses: string[][];
  const write = (file: string, text: string) => {
    fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
    fs.writeFileSync(path.join(dir, file), text);
  };
  const remove = (file: string) => fs.rmSync(path.join(dir, file));
  /** So that a file written next gets another time. */
  const later = () => new Promise((resolve) => setTimeout(resolve, 50));

  beforeEach(() => {
    dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'dev-watch-')));
    pauses = [];
    write('index.js', 'first');
    write('public/logo.svg', 'logo');
  });
  afterEach(() => {
    clock.coarse = false;
    fs.rmSync(dir, { recursive: true, force: true });
  });

  /** A stack with these members, by default one, that has been deployed. */
  function deployed(...folders: string[]): DevChanges {
    const members = folders.length > 0 ? folders : ['app'];
    const changes = createDevChanges(
      new Map(members.map((name) => [name, path.join(dir, name === 'app' ? '' : name)])),
      (files) => pauses.push(files.map((file) => path.relative(dir, file).replaceAll('\\', '/')))
    );
    for (const name of members) {
      expect(changes.start(name)).toBe(true);
      changes.end(name, true);
    }
    return changes;
  }

  /** Builds until nothing is left to build. `during` gets the number of the
   *  build and its member, and can return false to let it fail. */
  function builds(
    changes: DevChanges,
    during: (build: number, member: string) => boolean | void = () => {},
    member = 'app'
  ): string[] {
    const built: string[] = [];
    const queue = changes.look(member);
    for (let next = queue.shift(); next !== undefined && built.length < 30; next = queue.shift()) {
      if (!changes.start(next)) continue;
      built.push(next);
      const succeeded = during(built.length, next) !== false;
      queue.push(...changes.end(next, succeeded).filter((each) => !queue.includes(each)));
    }
    return built;
  }

  it('builds for another content only', () => {
    const changes = deployed();
    write('index.js', 'first');
    expect(builds(changes)).toHaveLength(0);
    write('index.js', 'second');
    expect(builds(changes)).toHaveLength(1);
    remove('index.js');
    expect(builds(changes)).toHaveLength(1);
    expect(builds(changes)).toHaveLength(0);
  });

  it.skipIf(process.platform === 'win32')('builds when a file becomes executable, or no longer is', () => {
    write('entrypoint.sh', '#!/bin/sh');
    const changes = deployed();
    for (const mode of [0o755, 0o644]) {
      fs.chmodSync(path.join(dir, 'entrypoint.sh'), mode);
      expect(builds(changes)).toHaveLength(1);
    }
    // Who else can read it does not matter.
    fs.chmodSync(path.join(dir, 'entrypoint.sh'), 0o600);
    expect(builds(changes)).toHaveLength(0);
  });

  it('builds when an empty folder comes or goes, but not for its time', () => {
    const changes = deployed();
    fs.mkdirSync(path.join(dir, 'uploads'));
    expect(builds(changes)).toHaveLength(1);
    fs.utimesSync(path.join(dir, 'uploads'), 1, 1);
    expect(builds(changes)).toHaveLength(0);
    fs.rmdirSync(path.join(dir, 'uploads'));
    expect(builds(changes)).toHaveLength(1);
  });

  it('finds a second save of the same length at the same time', () => {
    clock.coarse = true;
    const changes = deployed();
    for (const text of ['one', 'two', 'six', 'ten']) {
      write('index.js', text);
      expect(builds(changes)).toHaveLength(1);
    }
  });

  it('builds what was saved or deleted during a build, though a script writes files too', () => {
    const changes = deployed();
    write('new.js', 'new');
    let last = '';
    const during = (build: number) => {
      last = fs.existsSync(path.join(dir, 'new.js')) ? 'with new.js' : 'without new.js';
      write('public/bundle.js', 'bundle');
      if (build === 1) remove('new.js');
    };
    expect(builds(changes, during)).toHaveLength(2);
    expect(last).toBe('without new.js');
    expect(pauses).toEqual([]);
  });

  it('builds a change made during the first deploy, also of a member that waits', () => {
    write('api/index.js', 'first');
    write('web/index.js', 'first');
    const names = ['api', 'web'];
    const changes = createDevChanges(new Map(names.map((name) => [name, path.join(dir, name)])), () => {});
    changes.start('api');
    write('api/appliance.json', '{}');
    write('web/index.js', 'second');
    changes.end('api', true);
    changes.start('web');
    changes.end('web', true);
    expect(builds(changes, undefined, 'web')).toEqual(['api']);
  });

  it('builds once more when a file was changed and changed back during the build', async () => {
    const changes = deployed();
    write('index.js', 'second');
    await later();
    const seen: string[] = [];
    const during = (build: number) => {
      if (build === 1) write('index.js', 'mistake');
      seen.push(fs.readFileSync(path.join(dir, 'index.js'), 'utf8'));
      if (build === 1) write('index.js', 'second');
    };
    builds(changes, during);
    expect(seen).toEqual(['mistake', 'second']);
  });

  it('builds twice, not for ever, when the script writes the same file each time', async () => {
    write('public/bundle.js', 'bundle');
    const changes = deployed();
    await later();
    write('index.js', 'second');
    expect(builds(changes, () => write('public/bundle.js', 'bundle'))).toHaveLength(2);
    expect(pauses).toEqual([]);
  });

  it('takes any save for a retry after a failed build, but not after a good one', async () => {
    const changes = deployed();
    write('index.js', 'second');
    expect(builds(changes, () => false)).toHaveLength(1);
    expect(builds(changes)).toHaveLength(0);
    await later();
    write('index.js', 'second');
    expect(builds(changes)).toHaveLength(1);
    await later();
    write('index.js', 'second');
    expect(builds(changes)).toHaveLength(0);
  });

  it('finds another content at the same time after a failed build', () => {
    clock.coarse = true;
    const changes = deployed();
    write('index.js', 'one');
    builds(changes, () => false);
    write('index.js', 'two');
    expect(builds(changes, () => false)).toHaveLength(1);
    write('index.js', 'six');
    expect(builds(changes)).toHaveLength(1);
  });

  it('keeps a retry that was asked for while another member is built', async () => {
    write('api/index.js', 'first');
    write('web/index.js', 'first');
    const changes = deployed('api', 'web');
    write('api/index.js', 'second');
    expect(builds(changes, () => false, 'api')).toEqual(['api']);
    await later();
    write('web/index.js', 'second');
    const during = (build: number) => {
      if (build === 1) write('api/index.js', 'second');
    };
    expect(builds(changes, during, 'web')).toEqual(['web', 'api']);
  });

  it.each<[string, (build: number) => void, string[]]>([
    ['another bundle', (n) => write('public/bundle.js', `bundle ${n}`), ['public/bundle.js']],
    ['the source itself', (n) => write('index.js', `formatted ${n}`), ['index.js']],
    [
      'a file with a new name',
      (n) => {
        fs.rmSync(path.join(dir, 'public/assets'), { recursive: true, force: true });
        write(`public/assets/${n}.js`, 'bundle');
      },
      ['public/assets/3.js', 'public/assets/4.js'],
    ],
  ])('pauses when the script writes %s each time, and says what is not deployed', (_what, during, waiting) => {
    const changes = deployed();
    write('index.js', 'second');
    // The one the user asked for, and three that only answer the build before.
    expect(builds(changes, during)).toHaveLength(1 + MAX_IN_A_ROW);
    expect(pauses).toEqual([waiting]);
    expect(builds(changes, during)).toHaveLength(0);
  });

  it('goes on after a pause with the next save, and deploys what was waiting', async () => {
    const changes = deployed();
    write('index.js', 'second');
    const saves = (build: number) => write('index.js', `save ${build}`);
    builds(changes, saves);
    expect(pauses).toEqual([['index.js']]);
    await later();
    write('public/logo.svg', 'logo');
    let last = '';
    const during = () => {
      last = fs.readFileSync(path.join(dir, 'index.js'), 'utf8');
    };
    expect(builds(changes, during)).toHaveLength(1);
    expect(last).toBe(`save ${1 + MAX_IN_A_ROW}`);

    // And the count starts again.
    write('index.js', 'third');
    expect(builds(changes, saves)).toHaveLength(1 + MAX_IN_A_ROW);
    expect(pauses).toHaveLength(2);
  });

  it('counts for all members together, so that nested ones cannot start each other for ever', () => {
    write('app/web/index.js', 'first');
    const changes = deployed('.', 'app/web');
    write('app/web/index.js', 'second');
    const during = (build: number, member: string) =>
      write('app/web/version.txt', `${member === '.' ? 'outer' : 'inner'} ${build}`);
    expect(builds(changes, during, 'app/web').length).toBeLessThanOrEqual(2 + MAX_IN_A_ROW);
    expect(pauses).toEqual([['app/web/version.txt']]);
  });
});
