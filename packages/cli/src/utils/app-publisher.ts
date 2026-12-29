import type { InstalledApp } from '@appliance.sh/sdk';
import { verifyBundle, type VerifyBundleResult } from './bundle-read.js';
import { listInstalledTargets } from './installed-apps.js';

type ResolvePublicKey = (keyId: string) => string | undefined;

interface Place {
  root: string;
  resolvePublicKey: ResolvePublicKey;
}

/**
 * A name belongs to one publisher at a time, on the whole computer: an app takes
 * the place of an installed one of the same name only if it is from the same
 * publisher. No option skips this.
 */
export function assertSamePublisher(
  offered: VerifyBundleResult,
  { root, outcome, resolvePublicKey }: Place & { outcome: string }
): void {
  const installed = installedAs(offered.manifest.name, root);
  for (const { target, app } of installed) {
    const why = isSameFile(app, offered) ? null : difference(app, offered, resolvePublicKey);
    if (!why) continue;
    const isOne = installed.length === 1;
    const how = isOne
      ? 'If you want this one in its place, uninstall that one first, which also deletes its data:'
      : 'If you want this one in its place, uninstall that one first in every workspace. The last time also deletes its data:';
    const commands = installed.map((one) => `appliance runtime uninstall ${app.appId} --target ${one.target}`);
    throw new Error(
      `${outcome} An app with the name '${app.appId}' from another publisher is installed: ${app.name} ${app.version} ` +
        `in workspace '${target}'. ${why}\n${how}${isOne ? ' ' : '\n  '}${commands.join('\n  ')}`
    );
  }
}

/**
 * What the person allowed the installed app holds for this one too: it is the
 * same file, or both were checked and are signed with the same key. The
 * permissions are one set for all workspaces, so this is about every one of them.
 */
export function keepsPermissions(offered: VerifyBundleResult, { root, resolvePublicKey }: Place): boolean {
  const installed = installedAs(offered.manifest.name, root);
  const keyId = offered.signature?.valid && offered.manifest.publisher.keyId;
  const isTheirs = ({ app }: Installed) =>
    isSameFile(app, offered) ||
    Boolean(keyId && app.publisher.keyId === keyId && wasProven(app, true, resolvePublicKey));
  return installed.length > 0 && installed.every(isTheirs);
}

/** The app whose place it takes, or else one in another workspace, which has the same data. */
export function replacedApp(offered: VerifyBundleResult, target: string, root: string): ReplacedApp | null {
  const others = installedAs(offered.manifest.name, root).filter(({ app }) => !isSameFile(app, offered));
  const other = others.find((one) => one.target === target) ?? others[0];
  if (!other) return null;
  const { name, version, digest } = other.app;
  return { name, version, digest, ...(other.target !== target && { workspace: other.target }) };
}

export interface ReplacedApp {
  name: string;
  version: string;
  digest: string;
  /** Only if it is not the one that is installed to, so that both stay. */
  workspace?: string;
}

/** The digest says nothing about who signed it, and a signed file can have the same one as a file without a signature. */
export function isSameBundle(one: VerifyBundleResult, other: VerifyBundleResult): boolean {
  return one.digest === other.digest && one.signature?.sig === other.signature?.sig;
}

function isSameFile(app: InstalledApp, offered: VerifyBundleResult): boolean {
  if (app.digest !== offered.digest) return false;
  try {
    return isSameBundle(verifyBundle(app.bundlePath), offered);
  } catch {
    return false;
  }
}

interface Installed {
  target: string;
  app: InstalledApp;
}

function installedAs(appId: string, root: string): Installed[] {
  return listInstalledTargets(root).flatMap(({ target, apps }) =>
    apps.filter((app) => app.appId === appId).map((app) => ({ target, app }))
  );
}

/** Why it does not count as the same publisher, or null. */
function difference(app: InstalledApp, offered: VerifyBundleResult, resolvePublicKey: ResolvePublicKey): string | null {
  const wasSigned = app.verification.signature !== 'unsigned';
  if (wasSigned !== Boolean(offered.signature))
    return wasSigned ? 'That one is signed, and this one is not.' : 'That one is not signed, and this one is.';
  // What a file without a signature says about its key means nothing.
  if (!wasSigned) return null;
  const [before, now] = [app.publisher.keyId, offered.manifest.publisher.keyId];
  if (before && now && before !== now) return 'The two name different keys.';
  // Anyone can name a key. Only a signature that was checked shows that they have it.
  const isProven = offered.signature?.valid === true;
  if (wasProven(app, isProven, resolvePublicKey) === isProven) return null;
  return isProven
    ? 'The signature of that one does not belong to the key that it names.'
    : 'The signature of this one could not be checked, and that of the installed one was good.';
}

/** An app installed while its key was not known can be checked later, when it is. */
function wasProven({ verification, bundlePath }: InstalledApp, isWorthReading: boolean, resolve: ResolvePublicKey) {
  if (verification.signature !== 'invalid' || !isWorthReading) return verification.signature === 'valid';
  try {
    return verifyBundle(bundlePath, { resolvePublicKey: resolve }).signature?.valid === true;
  } catch {
    return false;
  }
}
