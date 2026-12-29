import { randomUUID } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';

/**
 * Apps whose files the running VM may still have as they were before, each
 * with the process of that VM. A VM that was started since has the new ones.
 *
 * Not in the registry: there an app has no entry any more once it is stopped.
 */
type Outdated = Record<string, number>;

const fileIn = (root: string) => path.join(root, 'pool-restart.json');

export function readOutdated(root: string): Outdated {
  try {
    const parsed = JSON.parse(fs.readFileSync(fileIn(root), 'utf8')) as unknown;
    if (!parsed || typeof parsed !== 'object') return {};
    return Object.fromEntries(Object.entries(parsed).filter(([, vm]) => typeof vm === 'number'));
  } catch {
    return {};
  }
}

/** `vm`: the process of the VM that has the old files, or null if none has them any more. */
export function noteOutdated(root: string, appId: string, vm: number | null): void {
  const { [appId]: _, ...others } = readOutdated(root);
  const outdated = vm === null ? others : { ...others, [appId]: vm };
  if (Object.keys(outdated).length === 0) return forgetOutdated(root);
  fs.mkdirSync(root, { recursive: true, mode: 0o700 });
  const temporary = `${fileIn(root)}.${randomUUID()}.tmp`;
  fs.writeFileSync(temporary, `${JSON.stringify(outdated)}\n`, { mode: 0o600, flag: 'wx' });
  fs.renameSync(temporary, fileIn(root));
}

/** The VM has stopped. */
export function forgetOutdated(root: string): void {
  fs.rmSync(fileIn(root), { force: true });
}
