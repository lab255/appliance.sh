import * as fs from 'node:fs';
import * as path from 'node:path';

// File watching + rebuild scheduling for `appliance dev`. Pure logic
// (ignore rules, debounce/coalesce queue) is exported for unit tests;
// the thin fs.watch wrapper is the only OS-touching piece.

/** Directory names whose contents never warrant a rebuild: dependency
 *  trees, VCS metadata, build output (which the build itself writes —
 *  watching it would loop), and appliance state. */
export const DEV_IGNORE_DIRS = [
  'node_modules',
  '.git',
  'dist',
  'build',
  'out',
  '.next',
  'target',
  '.appliance',
  '__pycache__',
  '.venv',
];

/** Trailing file patterns that are editor/OS noise, not source. */
const IGNORE_FILES = [/~$/, /\.swp$/, /\.swx$/, /^\.#/, /\.DS_Store$/, /^appliance\.zip$/];

/** Whether a watch event path (relative to the member dir) should be
 *  ignored. Pure — exported for tests. */
export function shouldIgnorePath(relPath: string): boolean {
  const segments = relPath.split(/[\\/]/).filter(Boolean);
  if (segments.some((s) => DEV_IGNORE_DIRS.includes(s))) return true;
  const base = segments.length > 0 ? segments[segments.length - 1] : relPath;
  return IGNORE_FILES.some((re) => re.test(base));
}

/** How long after a build a file that is gone again still counts as its. */
const SETTLE_MS = 1000;

export interface BuildWrites {
  /** Call with true when a build starts, and with false when it has ended. */
  building(running: boolean): void;
  /** Whether a changed path (relative to the member dir) is the build's work. */
  isOwn(relPath: string): boolean;
}

/**
 * Tells what a build writes into the project (a bundle in `public/`, a
 * temporary config file) from what the user saves. Without this, a build
 * would start the next one, for ever.
 *
 * A file changed while a build ran could be either. It counts as a save the
 * first time, so none is lost; when the next build changes the same file
 * again, it is the build's. A file that was gone again at the end is too.
 */
export function createBuildWrites(dir: string): BuildWrites {
  let from = Infinity;
  let to = 0;
  let before = new Set<string>();
  let written = new Set<string>();
  return {
    building(running: boolean): void {
      if (running) {
        from = Date.now();
        to = Infinity;
        before = written;
        written = new Set();
      } else {
        to = Date.now();
      }
    },
    isOwn(relPath: string): boolean {
      // The time of the change itself: a build script blocks this process, so
      // what it did is only reported afterwards.
      let stat: fs.Stats | undefined;
      try {
        stat = fs.lstatSync(path.join(dir, relPath), { throwIfNoEntry: false });
      } catch {
        return false; // cannot tell: better one build too many
      }
      if (!stat) return Date.now() < to + SETTLE_MS && Date.now() >= from;
      const changed = Math.floor(stat.ctimeMs);
      if (changed < from || changed > to) return false;
      written.add(relPath);
      return before.has(relPath);
    },
  };
}

/**
 * Watch a member directory recursively, invoking `onChange` for every
 * change that is neither ignored nor the build's own. Recursive fs.watch is
 * native on win32/darwin and supported on Linux since Node 20 — no chokidar, which keeps the bun
 * single-binary dependency-free. Caveat: events on network/WSL-mounted
 * paths can be dropped by the OS; the escape hatch is re-saving.
 */
export function watchMember(dir: string, onChange: () => void, writes?: BuildWrites): { close(): void } {
  const watcher = fs.watch(dir, { recursive: true }, (_event, filename) => {
    // A null filename (some platforms under load) is still a change —
    // better a redundant no-op rebuild than a missed one.
    if (filename !== null && (shouldIgnorePath(String(filename)) || writes?.isOwn(String(filename)))) return;
    onChange();
  });
  // A watcher error (e.g. the dir vanishing) must not crash the dev
  // session — logs + other members keep going.
  watcher.on('error', () => {});
  return { close: () => watcher.close() };
}

/**
 * Debounced, serialized rebuild scheduler. `notify(member)` marks a
 * member dirty; after `debounceMs` of quiet it is queued. One build
 * runs at a time (builds share the buildkit connection and print to
 * one terminal); a member dirtied *while its own build runs* is queued
 * exactly once more, so a save-during-build is never lost and never
 * duplicated. `run` owns its error handling — a rejected build never
 * stops the queue.
 */
export function createRebuildQueue(
  run: (member: string) => Promise<void>,
  debounceMs = 300
): { notify(member: string): void; close(): void } {
  const timers = new Map<string, NodeJS.Timeout>();
  const queue: string[] = [];
  const queued = new Set<string>();
  const redirty = new Set<string>();
  let running: string | null = null;
  let closed = false;

  const enqueue = (member: string): void => {
    if (closed) return;
    if (running === member) {
      redirty.add(member);
      return;
    }
    if (!queued.has(member)) {
      queued.add(member);
      queue.push(member);
    }
    void pump();
  };

  const pump = async (): Promise<void> => {
    if (running !== null || closed) return;
    const next = queue.shift();
    if (next === undefined) return;
    queued.delete(next);
    running = next;
    try {
      await run(next);
    } catch {
      // run() reports its own failures; the queue only sequences.
    } finally {
      running = null;
      if (redirty.delete(next)) enqueue(next);
      void pump();
    }
  };

  return {
    notify(member: string): void {
      if (closed) return;
      const prior = timers.get(member);
      if (prior) clearTimeout(prior);
      timers.set(
        member,
        setTimeout(() => {
          timers.delete(member);
          enqueue(member);
        }, debounceMs)
      );
    },
    close(): void {
      closed = true;
      for (const t of timers.values()) clearTimeout(t);
      timers.clear();
    },
  };
}
