import { createHash } from 'node:crypto';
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
  '.svelte-kit',
  '.astro',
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

/** How many builds in a row must change a file before it counts as theirs. */
const OWN_AFTER = 3;

/** Larger files are compared by size and time, not by content. */
const MAX_COMPARED = 16 * 1024 * 1024;

/** Two saves this close together can have the same time: some disks count in
 *  steps of two seconds. */
const TIME_STEP_MS = 3000;

export interface ProjectChanges {
  /** Whether there is something to build that no build has seen yet. */
  changed(): boolean;
  /** Call with true before the build script starts, and with false when it has ended. */
  script(running: boolean): void;
  /** Call when a build failed: saving a file again, even unchanged, is then a retry. */
  failed(): void;
}

/** `stamp`: size and times. Once it is `settled`, the same one means the same content. */
type Files = Map<string, { stamp: string; settled: boolean; content: string }>;

/**
 * Tells what the user changed in a project from what the build script writes
 * into it (a bundle in `public/`, say), which would otherwise start the next
 * build, for ever.
 *
 * - A file with the same content as before has not changed.
 * - What changed while no script ran was the user.
 * - What changed while one ran could be either, so it gets another build. Only
 *   when several builds in a row change the same file, or make new files in the
 *   same folder, that is the script's work and starts no more of them.
 *   `onOwn` is told once.
 */
export function createProjectChanges(dir: string, onOwn: (place: string) => void = () => {}): ProjectChanges {
  let files = readProject(dir);
  let due = false;
  let hasFailed = false;
  /** Whether the next build is only there for what the last one changed. */
  let automatic = false;
  const made = new Set<string>();
  const inARow = new Map<string, number>();

  return {
    changed(): boolean {
      const now = readProject(dir, files);
      const byUser = differences(files, now, hasFailed).length > 0;
      if (byUser) automatic = false;
      const answer = byUser || due;
      files = now;
      due = false;
      if (answer) hasFailed = false;
      return answer;
    },

    script(running: boolean): void {
      const now = readProject(dir, files);
      const changes = differences(files, now);
      if (running) {
        if (changes.length > 0) automatic = false;
        files = now;
        due = false; // this build sees it all
        return;
      }
      const places = new Set(changes.map(placesIn(files, made)));
      for (const file of changes) if (!files.has(file)) made.add(file);
      files = now;
      // Without this limit, two builds that take turns would never end.
      if (!automatic) for (const place of inARow.keys()) if (!places.has(place)) inARow.delete(place);
      for (const place of places) {
        const count = (inARow.get(place) ?? 0) + 1;
        inARow.set(place, count);
        if (count < OWN_AFTER) due = true;
        if (count === OWN_AFTER) onOwn(place);
      }
      automatic = due;
    },

    failed(): void {
      hasFailed = true;
    },
  };
}

/** The files of the project that can start a build. */
function readProject(dir: string, before?: Files): Files {
  const files: Files = new Map();
  const walk = (folder: string): void => {
    let entries: fs.Dirent[] = [];
    try {
      entries = fs.readdirSync(path.join(dir, folder), { withFileTypes: true });
    } catch {
      // Deleted meanwhile, or not ours to read: then it is not built either.
    }
    for (const entry of entries) {
      const file = folder ? `${folder}/${entry.name}` : entry.name;
      if (shouldIgnorePath(file)) continue;
      if (entry.isDirectory()) {
        walk(file);
        continue;
      }
      const full = path.join(dir, file);
      try {
        const { size, mtimeNs, ctimeNs } = fs.lstatSync(full, { bigint: true });
        const stamp = `${size} ${mtimeNs} ${ctimeNs}`;
        const known = before?.get(file);
        if (known?.settled && known.stamp === stamp) {
          files.set(file, known);
          continue;
        }
        const latest = Math.max(Number(mtimeNs), Number(ctimeNs)) / 1e6;
        const settled = Date.now() - latest > TIME_STEP_MS;
        files.set(file, { stamp, settled, content: contentOf(full, entry, size) ?? stamp });
      } catch {
        // Deleted meanwhile.
      }
    }
  };
  walk('');
  return files;
}

function contentOf(full: string, entry: fs.Dirent, size: bigint): string | undefined {
  try {
    if (entry.isSymbolicLink()) return fs.readlinkSync(full);
    if (!entry.isFile() || size > MAX_COMPARED) return undefined;
    return createHash('sha256').update(fs.readFileSync(full)).digest('hex');
  } catch {
    return undefined; // such as a file that another program has locked
  }
}

function differences(before: Files, now: Files, evenIfSame = false): string[] {
  const key = evenIfSame ? 'stamp' : 'content';
  return [...new Set([...before.keys(), ...now.keys()])].filter((f) => before.get(f)?.[key] !== now.get(f)?.[key]);
}

/**
 * What to count a changed file under: itself, or for a file that a build made,
 * the closest folder that was there without it. Such files may have a new name
 * each time.
 */
function placesIn(before: Files, made: Set<string>): (file: string) => string {
  const own = new Set(['.']);
  for (const file of before.keys()) {
    if (made.has(file)) continue;
    for (let up = path.posix.dirname(file); !own.has(up); up = path.posix.dirname(up)) own.add(up);
  }
  return (file) => {
    if (before.has(file) && !made.has(file)) return file;
    let place = path.posix.dirname(file);
    while (!own.has(place)) place = path.posix.dirname(place);
    return `${place}/`;
  };
}

/**
 * Watch a member directory recursively, invoking `onChange` for every
 * non-ignored change. Recursive fs.watch is native on win32/darwin and
 * supported on Linux since Node 20 — no chokidar, which keeps the bun
 * single-binary dependency-free. Caveat: events on network/WSL-mounted
 * paths can be dropped by the OS; the escape hatch is re-saving.
 */
export function watchMember(dir: string, onChange: () => void): { close(): void } {
  const watcher = fs.watch(dir, { recursive: true }, (_event, filename) => {
    // A null filename (some platforms under load) is still a change —
    // better a redundant no-op rebuild than a missed one.
    if (filename !== null && shouldIgnorePath(String(filename))) return;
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
 * stops the queue. With `held`, nothing runs before `release()`. `changed`
 * has the last word on whether a dirty member needs a build.
 */
export function createRebuildQueue(
  run: (member: string) => Promise<void>,
  debounceMs = 300,
  opts: { held?: boolean; changed?: (member: string) => boolean } = {}
): { notify(member: string): void; release(): void; close(): void } {
  const timers = new Map<string, NodeJS.Timeout>();
  const queue: string[] = [];
  const queued = new Set<string>();
  const redirty = new Set<string>();
  let running: string | null = null;
  let closed = false;
  let held = opts.held ?? false;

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
    if (running !== null || closed || held) return;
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
          if (opts.changed?.(member) ?? true) enqueue(member);
        }, debounceMs)
      );
    },
    release(): void {
      held = false;
      void pump();
    },
    close(): void {
      closed = true;
      for (const t of timers.values()) clearTimeout(t);
      timers.clear();
    },
  };
}
