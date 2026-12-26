import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { TEMP_PREFIX } from './temp-folder.js';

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

/** Trailing file patterns that are editor/OS noise, not source. Logs too:
 *  one can hold the output of `appliance dev` itself, which grows with
 *  each message. */
const IGNORE_FILES = [/~$/, /\.swp$/, /\.swx$/, /^\.#/, /\.DS_Store$/, /^appliance\.zip$/, /\.log$/];

/** Whether a watch event path (relative to the member dir) should be
 *  ignored. Pure — exported for tests. */
export function shouldIgnorePath(relPath: string): boolean {
  const segments = relPath.split(/[\\/]/).filter(Boolean);
  if (segments.some((s) => DEV_IGNORE_DIRS.includes(s) || s.startsWith(TEMP_PREFIX))) return true;
  const base = segments.length > 0 ? segments[segments.length - 1] : relPath;
  return IGNORE_FILES.some((re) => re.test(base));
}

/** After this many builds in a row that only answer changes made during a
 *  build, `appliance dev` waits for the user. */
export const MAX_IN_A_ROW = 3;

/** Larger files are compared by size and time, not by content. */
const MAX_COMPARED = 16 * 1024 * 1024;

/** Two saves this close together can have the same time: some disks count in
 *  steps of two seconds. */
const TIME_STEP_MS = 3000;

/** `stamp`: size and times. Once it is `settled`, the same one means the same
 *  content. That includes whether the file can be executed. */
type Files = Map<string, { stamp: string; settled: boolean; content: string }>;

/** An empty folder counts, but not its times: they change with what is in it. */
const FOLDER = { stamp: 'folder', settled: true, content: 'folder' };

export interface DevChanges {
  /** Look for changes after an event. Returns the members to build now. */
  look(member: string): string[];
  /** Call before anything of a build is read. False: there is nothing to build. */
  start(member: string): boolean;
  /** Call when the build has ended. Returns the members to build next. */
  end(member: string, succeeded: boolean): string[];
}

/**
 * Tells which members of a stack need a build, by comparing their files with
 * those that the last build started from. Any difference counts, whoever made
 * it: during a build that can be the user or the build script, and a save must
 * not get lost.
 *
 * So a script that writes something else each time would start the next build
 * for ever, also that of a member in the same folder. After MAX_IN_A_ROW builds
 * that only answer changes made during a build, of all members together,
 * nothing more is built until something changes while no build runs. `onPause`
 * is told which files are waiting.
 */
export function createDevChanges(dirs: Map<string, string>, onPause: (files: string[]) => void): DevChanges {
  interface Member {
    dir: string;
    /** As of the last look. */
    files: Files;
    /** Changed since the last build of the member started. */
    changed: Set<string>;
    /** Who made the changes that need a build. */
    due: 'user' | 'build' | null;
    failed: boolean;
  }
  const members = new Map<string, Member>();
  for (const [name, dir] of dirs) {
    members.set(name, { dir, files: readProject(dir), changed: new Set(), due: 'user', failed: false });
  }
  let running: { byUser: boolean } | null = null;
  let inARow = 0;
  let paused = false;

  const dueMembers = () => (paused ? [] : [...members].filter(([, { due }]) => due).map(([name]) => name));

  /** Whether anything changed since the last look. With `anySave`, a save that
   *  left the content as it was counts too. */
  const hasChanged = (member: Member, anySave: boolean): boolean => {
    const files = readProject(member.dir, member.files);
    const changed = differences(member.files, files, anySave);
    member.files = files;
    for (const file of changed) member.changed.add(path.join(member.dir, file));
    return changed.length > 0;
  };

  /** While no build runs, it is the user who changes files. */
  const lookWhileIdle = (list: Iterable<Member>): void => {
    const wasPaused = paused;
    for (const member of list) {
      if (!hasChanged(member, member.failed || wasPaused)) continue;
      member.due = 'user';
      paused = false;
    }
  };

  return {
    look(name) {
      const member = members.get(name);
      if (running || !member) return []; // the end of the build looks at everything
      lookWhileIdle([member]);
      return dueMembers();
    },

    start(name) {
      const member = members.get(name);
      if (!member) return false;
      lookWhileIdle(members.values());
      if (paused || !member.due) return false;
      running = { byUser: member.due === 'user' };
      inARow = running.byUser ? 0 : inARow + 1;
      member.changed.clear();
      member.due = null;
      return true;
    },

    end(name, succeeded) {
      const built = members.get(name);
      for (const member of members.values()) {
        // A file can also have been changed and changed back, with the build
        // seeing what was there between. One more build is enough for that.
        const anySave = member === built ? running?.byUser === true : member.failed;
        if (hasChanged(member, anySave)) member.due ??= 'build';
      }
      if (built) built.failed = !succeeded;
      running = null;

      const due = [...members.values()].filter((member) => member.due);
      if (inARow >= MAX_IN_A_ROW && due.length > 0 && due.every((member) => member.due === 'build')) {
        paused = true;
        onPause([...new Set(due.flatMap((member) => [...member.changed]))].sort());
      }
      return dueMembers();
    },
  };
}

/** The files and folders of the project that can start a build. */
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
        files.set(file, FOLDER);
        walk(file);
        continue;
      }
      const full = path.join(dir, file);
      try {
        const { size, mode, mtimeNs, ctimeNs } = fs.lstatSync(full, { bigint: true });
        const executable = (Number(mode) & 0o111) !== 0 ? 'executable ' : '';
        const stamp = `${executable}${size} ${mtimeNs} ${ctimeNs}`;
        const known = before?.get(file);
        if (known?.settled && known.stamp === stamp) {
          files.set(file, known);
          continue;
        }
        const latest = Math.max(Number(mtimeNs), Number(ctimeNs)) / 1e6;
        const settled = Date.now() - latest > TIME_STEP_MS;
        const content = contentOf(full, entry, size);
        files.set(file, { stamp, settled, content: content === undefined ? stamp : executable + content });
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

function differences(before: Files, now: Files, anySave: boolean): string[] {
  return [...new Set([...before.keys(), ...now.keys()])].filter((file) => {
    const [one, other] = [before.get(file), now.get(file)];
    return one?.content !== other?.content || (anySave && one?.stamp !== other?.stamp);
  });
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
 * stops the queue. With `held`, nothing runs before `release()`. `toBuild`
 * tells which members to queue for a dirty one.
 */
export function createRebuildQueue(
  run: (member: string) => Promise<void>,
  debounceMs = 300,
  opts: { held?: boolean; toBuild?: (member: string) => string[] } = {}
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
          for (const each of opts.toBuild?.(member) ?? [member]) enqueue(each);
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
