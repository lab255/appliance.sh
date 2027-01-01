/**
 * Where the pages of each project and of each installed app keep what they keep: cookies, and all else that
 * belongs to a page. Each has a store of its own in the system's web view, which is known by an id.
 *
 * Which store is whose is in a file of this computer that only the person can read. It is not in a board, and
 * not in a project's folder.
 */

import { randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { locked, put } from './put.ts';

/** Remove a store and all that is in it, or without an id all that is in the one that is nobody's own. */
export type RemoveStore = (id?: string) => Promise<void>;

/** `of`: which one of that name it is. Another one that is called the same has another store. */
interface Kept {
  name: string;
  of: string;
  id: string;
}
interface File {
  stores: Kept[];
  /** To be removed. None of them is ever given to a page again. */
  ended: string[];
  /** What pages kept when they all shared one store is gone. */
  cleared?: boolean;
}

const ID = /[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}/g;
/** A page does not wait longer than this for what is removed first. */
const LONGEST = 5000;

/** What can't be read belongs to nobody any more: every page gets a new store, and the old ones are removed. */
export function parseStores(text: string | null): File {
  if (text === null) return { stores: [], ended: [] };
  try {
    const { stores, ended, cleared } = JSON.parse(text) as File;
    const isNamed = stores.every(({ name, of }) => typeof name === 'string' && typeof of === 'string');
    const all = [...stores.map(({ id }) => id), ...ended];
    const good = all.every((id) => typeof id === 'string' && id.replace(ID, '') === '' && id.length === 36);
    if (isNamed && good && Array.isArray(ended) && new Set(all).size === all.length)
      return { stores, ended, ...(cleared === true && { cleared }) };
  } catch {
    // As below.
  }
  return { stores: [], ended: [...new Set(text.match(ID))] };
}

export class PageStores {
  private readonly folder: string;
  private readonly file: string;
  private readonly remove: RemoveStore;
  /** Shared by all windows, for as long as they are open. */
  private readonly open: string;
  private here?: DatabaseSync;
  private starting?: Promise<void>;

  /** `program`: the system keeps what it has of each program apart, so each has a list of its own. */
  constructor(home: string, program: string, remove: RemoveStore) {
    this.folder = join(home, 'shell-pages', program);
    this.file = join(this.folder, 'stores.json');
    this.open = join(this.folder, 'open');
    this.remove = remove;
  }

  /**
   * The store of this one, or a new one if there is none yet. That of another with this name stays as it is: what is
   * known here can be older than what another window knew when it made that one. Only `tidy` ends any.
   */
  async store(name: string, of: string): Promise<string> {
    await this.start();
    return this.change((all) => {
      const kept = all.stores.find((each) => each.name === name && each.of === of);
      if (kept) return kept.id;
      const id = randomUUID();
      all.stores.push({ name, of, id });
      return id;
    });
  }

  /**
   * Those that `isStill` says no of are not there any more. If it can't say, they stay. It is asked after they are
   * read, so what it says is never older than any of them.
   */
  async tidy(isStill: (name: string, of: string) => Promise<boolean>): Promise<void> {
    await this.start();
    const { stores } = await this.read();
    const gone: string[] = [];
    for (const { name, of, id } of stores) {
      if (!(await isStill(name, of).catch(() => true))) gone.push(id);
    }
    if (!gone.length) return;
    await this.change((all) => {
      const ends = all.stores.filter(({ id }) => gone.includes(id)).map(({ id }) => id);
      all.stores = all.stores.filter(({ id }) => !ends.includes(id));
      all.ended.push(...ends);
    });
    // Its page may still be shown, here or in another window. It stays in the list until no window is open.
    for (const id of gone) await this.removed(id);
  }

  /**
   * Before the first page. What is removed while another window has it can come back, as the web view there has it
   * in memory, too. So it leaves the list only when this is the only window.
   */
  start(): Promise<void> {
    return (this.starting ??= this.begin().catch((error) => {
      this.starting = undefined;
      throw error;
    }));
  }

  private async begin(): Promise<void> {
    mkdirSync(this.folder, { recursive: true, mode: 0o700 });
    // Nothing is ever in it. The system lets go of it when this window ends, however it ends.
    this.here ??= new DatabaseSync(this.open, { timeout: 0 });
    let alone = true;
    try {
      this.here.exec('BEGIN EXCLUSIVE');
    } catch {
      alone = false;
    }
    try {
      const { ended, cleared } = await this.read();
      if (!alone) {
        for (const id of ended) void this.removed(id);
      } else if (ended.length || !cleared) {
        const [isClear, ...are] = await Promise.all([
          cleared || this.removed(),
          ...ended.map((id) => this.removed(id)),
        ]);
        const gone = ended.filter((_, n) => are[n]);
        await this.change((all) => {
          all.ended = all.ended.filter((id) => !gone.includes(id));
          if (isClear) all.cleared = true;
        });
      }
    } finally {
      if (alone) this.here.exec('COMMIT');
    }
    // Another that is alone is done in a moment.
    for (const end = performance.now() + 2 * LONGEST; ; await new Promise((done) => setTimeout(done, 20))) {
      try {
        this.here.exec('BEGIN; SELECT count(*) FROM sqlite_master');
        return;
      } catch (error) {
        if (this.here.isTransaction) this.here.exec('ROLLBACK');
        if (performance.now() > end) throw error;
      }
    }
  }

  close(): void {
    this.here?.close();
    this.here = this.starting = undefined;
  }

  /** Whether it is gone, as far as anyone can tell in time. */
  private removed(id?: string): Promise<boolean> {
    return new Promise((resolve) => {
      setTimeout(() => resolve(false), LONGEST).unref();
      this.remove(id).then(
        () => resolve(true),
        () => resolve(false)
      );
    });
  }

  private async read(): Promise<File> {
    try {
      return parseStores(await readFile(this.file, 'utf8'));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return parseStores(null);
      throw error;
    }
  }

  /** What is read there is what is written over, so other windows wait. */
  private change<T>(work: (all: File) => T): Promise<T> {
    return locked(join(this.folder, 'lock'), async () => {
      const all = await this.read();
      const before = JSON.stringify(all);
      const done = work(all);
      if (JSON.stringify(all) !== before) await put(this.file, `${JSON.stringify(all, null, 2)}\n`, 0o600);
      return done;
    });
  }
}
