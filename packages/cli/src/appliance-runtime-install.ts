import { withProfilesLock } from './utils/profiles-lock.js';
import { cachedCatalogueIndex, loadCatalogueIndex } from './utils/catalogue-index.js';
import { catalogueProblem } from './utils/catalogue-problem.js';
import chalk from 'chalk';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as readline from 'node:readline/promises';
import {
  PINNED_CATALOGUE_TRUST,
  fetchCataloguePair,
  freeCatalogueEntries,
  verifyCatalogueBlacklistPair,
  type CatalogueBlacklist,
  type CatalogueEntry,
  type CatalogueIndex,
  type CatalogueTrustPolicy,
  type InstalledApp,
  type VerifiedCatalogue,
} from '@appliance.sh/sdk';
import {
  assertSamePublisher,
  isSameBundle,
  keepsPermissions,
  replacedApp,
  type ReplacedApp,
} from './utils/app-publisher.js';
import { verifyBundle } from './utils/bundle-read.js';
import {
  controlsSummaryForManifest,
  currentWorkspaceTarget,
  findAppWithId,
  findInstalledApp,
  immutableBundlePath,
  installedAppDataDirectory,
  installedTargetDirectory,
  isBundleReferenced,
  listInstalledApps,
  listInstalledTargets,
  readInstalledApps,
  removeInstalledApp,
  removeImmutableFile,
  resolveImmutableBundlePath,
  resolveInstalledApp,
  upsertInstalledApp,
  writeInstalledApps,
  type InstalledCopy,
} from './utils/installed-apps.js';
import { withInstallLock } from './utils/install-lock.js';
import { readRuntimeRegistry, runtimeRoot } from './utils/runtime-registry.js';
import {
  entitlementHomeForRuntimeRoot,
  grantManifestEntitlements,
  markEntitlementUninstalled,
  requestedGrantsForManifest,
} from './utils/entitlements.js';
import {
  EntitlementGrantRequiredError,
  entitlementGrantPrompt,
  grantLine,
  promptForEntitlementGrants,
  type EntitlementGrantPromptDetails,
} from './appliance-runtime-entitlements.js';
import { describeRuntimeApp } from './appliance-runtime-open.js';
import { inQuotes } from './utils/errors.js';
import { appIn } from './utils/runtime-arguments.js';

const DEFAULT_CATALOGUE_ORIGIN = 'https://www.appliance.sh';
const MAX_BUNDLE_BYTES = 2 * 1024 ** 3;
const UNKNOWN_WARNING_MS = 30 * 24 * 60 * 60 * 1000;
const BLACKLIST_REFRESH_MS = 6 * 60 * 60 * 1000;
/** How long after it expires a saved list still opens what is installed. Nothing new is installed with it. */
const BLACKLIST_STALE_LIMIT_MS = 7 * 24 * 60 * 60 * 1000;

export interface UnknownPublisherDetails {
  appId: string;
  name: string;
  version: string;
  license: string;
  source: string;
  digest: string;
  signature: 'valid' | 'unsigned' | 'invalid';
  publisher: string;
  controlsSummary: InstalledApp['controlsSummary'];
  /** An installed app of the same name, whose data it gets. */
  replaces: ReplacedApp | null;
}

export class UnknownPublisherError extends Error {
  readonly code = 'UNKNOWN_PUBLISHER';

  constructor(readonly details: UnknownPublisherDetails) {
    super(`Unknown Publisher: ${details.publisher} (${details.signature})`);
    this.name = 'UnknownPublisherError';
  }

  serialise(): string {
    return `${this.code}:${JSON.stringify(this.details)}`;
  }
}

export class BlacklistedBundleError extends Error {
  constructor(
    readonly selector: string,
    readonly reason: string,
    readonly verifiedAt: string
  ) {
    super(`Install refused: ${selector} is on the verified unsafe-app blacklist (${reason}, verified ${verifiedAt}).`);
    this.name = 'BlacklistedBundleError';
  }
}

/** It is not the app that was asked for, which someone may have looked at and agreed to. */
export class OtherBundleError extends Error {
  /** `found`: what is there instead, or null if the catalogue no longer has it. */
  constructor(expected: string, found: string | null) {
    super(`Install refused: expected ${expected}, ${found ? `found ${found}` : 'which the catalogue no longer has'}.`);
    this.name = 'OtherBundleError';
  }
}

/** The file itself is why it can't be installed, so another try with it says the same. */
export class BundleFileError extends Error {
  constructor(
    readonly code: 'no-file' | 'not-an-app' | 'too-large',
    message: string
  ) {
    super(message);
    this.name = 'BundleFileError';
  }
}

/** Why nothing was installed, for programs. From the type of the error and its code, never from what it says. */
export function installProblem(cause: unknown): string | undefined {
  if (cause instanceof OtherBundleError) return 'changed';
  if (cause instanceof BlacklistedBundleError) return 'blocked';
  if (cause instanceof BundleFileError) return cause.code;
  switch ((cause as NodeJS.ErrnoException | null)?.code) {
    case 'ENOSPC':
    case 'EDQUOT':
      return 'disk-full';
    case 'EACCES':
    case 'EPERM':
    case 'EROFS':
      return 'not-allowed';
    default:
      return undefined;
  }
}

/** What the system said about reading or writing, which is not about what is in the file. */
const isSystemError = (cause: unknown) => typeof (cause as NodeJS.ErrnoException | null)?.syscall === 'string';

export interface InstallBundleOptions {
  target?: string;
  root?: string;
  /** Install only the bundle with this digest, and only with approvals that are about it. */
  expectDigest?: string;
  acceptUnknownPublisher?: boolean;
  /** The digest of what the question said that it replaces, or 'none'. Without this, the yes holds whatever that is. */
  expectReplaced?: string;
  confirmUnknownPublisher?: (details: UnknownPublisherDetails) => Promise<boolean>;
  fetcher?: typeof fetch;
  catalogueOrigin?: string;
  policy?: CatalogueTrustPolicy;
  /** Explicit bundle verification material; catalogue signer pins never grant bundle authority. */
  bundlePublicKeys?: Readonly<Record<string, string>>;
  now?: Date;
  verifiedIndex?: VerifiedCatalogue<CatalogueIndex>;
  verifiedBlacklist?: VerifiedCatalogue<CatalogueBlacklist> | null;
  grantAll?: boolean;
  approvedGrantIds?: string[];
  confirmEntitlementGrants?: (details: EntitlementGrantPromptDetails) => Promise<string[] | null>;
  installer?: 'cli' | 'desktop';
}

export async function installBundle(source: string, options: InstallBundleOptions = {}): Promise<InstalledApp> {
  const now = options.now ?? new Date();
  const root = options.root ?? runtimeRoot();
  const entitlementHome = entitlementHomeForRuntimeRoot(root);
  // Without a workspace, one that is installed stays where it is, whichever machine is active.
  const targetFor = (appId: string) =>
    (!options.target?.trim() && findAppWithId(appId, root)?.target) ||
    currentWorkspaceTarget(options.target, entitlementHome);
  const sourceUrl = parseSourceUrl(source);
  const staging = await stageSource(source, sourceUrl, root, options.fetcher ?? fetch);
  let keepStaging = false;
  try {
    const policy = options.policy ?? PINNED_CATALOGUE_TRUST;
    const index =
      options.verifiedIndex ??
      (sourceUrl
        ? await loadCatalogueIndex({
            root,
            origin: catalogueOrigin(options.catalogueOrigin),
            fetch: options.fetcher,
            policy,
            now,
            // The saved list is for when no new one comes, not for when one came that can't be trusted.
            onSaved: (why) => {
              if (catalogueProblem(why).code === 'unverified') throw why;
            },
          })
        : await readCachedIndex(policy, now, root));
    const expectedEntry = sourceUrl
      ? findCatalogueEntry(index, sourceUrl.toString())
      : readLocal(() => findLocalEvidence(index, staging));
    // The id is a hash of the key, so it does not matter who names the key.
    const resolvePublicKey = (keyId: string) =>
      [expectedEntry?.entry, ...(index?.payload.entries ?? [])].find((entry) => entry?.publisher.keyId === keyId)
        ?.publisher.publicKey ?? options.bundlePublicKeys?.[keyId];
    const verify = () => verifyBundle(staging, { resolvePublicKey });
    // Another download of the same app can be a good one. A file of this computer stays as it is.
    const verified = sourceUrl ? verify() : readLocal(verify);

    if (options.expectDigest) {
      // This is the staged copy, which is the one that is installed. Nothing is downloaded after this.
      if (verified.digest !== options.expectDigest) throw new OtherBundleError(options.expectDigest, verified.digest);
      const offered = sourceUrl ? (expectedEntry?.entry.bundle.digest ?? null) : verified.digest;
      if (offered !== options.expectDigest) throw new OtherBundleError(options.expectDigest, offered);
    }
    if (expectedEntry) assertIndexBinding(expectedEntry.entry, verified.digest, verified.manifest);
    if (sourceUrl && !expectedEntry) {
      throw new Error('Catalogue URL is not bound by the current verified free-app index.');
    }
    if (sourceUrl && (!verified.signature || !verified.signature.valid)) {
      throw new Error('Catalogue bundle signature could not be verified against its current index evidence.');
    }

    const blacklist =
      options.verifiedBlacklist === undefined
        ? await loadBlacklist({
            fetcher: options.fetcher ?? fetch,
            catalogueOrigin: options.catalogueOrigin,
            policy,
            now,
            root,
            networkInstall: Boolean(sourceUrl),
          })
        : options.verifiedBlacklist;
    if (blacklist)
      assertNotBlacklisted(
        blacklist,
        verified.manifest.name,
        verified.manifest.version,
        verified.digest,
        verified.manifest.publisher.keyId
      );

    const publisherRule = { root, outcome: 'Nothing was installed.', resolvePublicKey };
    // Before any question, as no answer changes it.
    assertSamePublisher(verified, publisherRule);

    const signature = verified.signature ? (verified.signature.valid ? 'valid' : 'invalid') : 'unsigned';
    const tier = expectedEntry && signature === 'valid' ? expectedEntry.entry.publisher.tier : 'unknown';
    const controlsSummary = controlsSummaryForManifest(verified.manifest);
    const unknownDetails: UnknownPublisherDetails = {
      appId: verified.manifest.name,
      name: expectedEntry?.entry.name ?? verified.manifest.name,
      version: verified.manifest.version,
      license: verified.manifest.license,
      source: sourceUrl?.toString() ?? 'file',
      digest: verified.digest,
      signature,
      publisher: verified.manifest.publisher.name,
      controlsSummary,
      replaces: null,
    };
    for (;;) {
      const target = targetFor(verified.manifest.name);
      const replaces = replacedApp(verified, target, root);
      const details = { ...unknownDetails, replaces };
      const expected = options.expectReplaced;
      const isAgreed = options.acceptUnknownPublisher && (!expected || expected === digestOf(replaces));
      if (tier === 'unknown' && !isAgreed && !(await options.confirmUnknownPublisher?.(details)))
        throw new UnknownPublisherError(details);
      // The yes was about this one, unless it was given for whatever there is.
      const askedAbout = tier === 'unknown' && (expected || !isAgreed) ? JSON.stringify(replaces) : null;
      const keeps = keepsPermissions(verified, publisherRule);
      const grantPrompt = entitlementGrantPrompt(verified.manifest, {
        home: entitlementHome,
        now,
        keepsPermissions: keeps,
      });
      let approvedGrantIds: string[] = [];
      if (grantPrompt) {
        const approved = options.grantAll
          ? grantPrompt.grants.map((grant) => grant.id)
          : options.approvedGrantIds !== undefined
            ? options.approvedGrantIds
            : await options.confirmEntitlementGrants?.(grantPrompt);
        if (!approved) throw new EntitlementGrantRequiredError({ ...grantPrompt, digest: verified.digest });
        approvedGrantIds = approved;
      }
      if (options.expectDigest) {
        const asked = requestedGrantsForManifest(verified.manifest).map((grant) => grant.id);
        const unknown = options.approvedGrantIds?.find((id) => !asked.includes(id));
        if (unknown) throw new Error(`Install refused: the app does not ask for '${unknown}'.`);
        const missing = grantPrompt?.requiredGrantIds.find((id) => !approvedGrantIds.includes(id));
        if (missing) throw new Error(`Install refused: '${missing}' is required and was not approved.`);
      }

      const done = await withInstallLock(entitlementHome, `installing ${verified.manifest.name}`, async () => {
        // Another one can have been installed during the questions.
        assertSamePublisher(verified, publisherRule);
        const isAsAsked =
          target === targetFor(verified.manifest.name) &&
          (!askedAbout || askedAbout === JSON.stringify(replacedApp(verified, target, root))) &&
          keeps === keepsPermissions(verified, publisherRule);
        // Then the questions are asked again, about what is there now.
        if (!isAsAsked) return null;
        const destination = immutableBundlePath(verified.digest, root);
        fs.mkdirSync(path.dirname(destination), { recursive: true, mode: 0o700 });
        const existing = fs.existsSync(destination) ? verifyBundle(destination) : null;
        if (existing && existing.digest !== verified.digest)
          throw new Error('Existing immutable bundle copy has the wrong digest.');
        if (!existing || !isSameBundle(existing, verified)) {
          // The same content with another signature or none. What is recorded below is about this file.
          removeImmutableFile(destination);
          fs.renameSync(staging, destination);
          keepStaging = true;
          fs.chmodSync(destination, 0o400);
        }
        const immutable = verifyBundle(destination);
        if (!isSameBundle(immutable, verified)) throw new Error('Immutable bundle copy changed during installation.');

        const installed: InstalledApp = {
          appId: verified.manifest.name,
          version: verified.manifest.version,
          name: expectedEntry?.entry.name ?? verified.manifest.name,
          license: verified.manifest.license,
          publisher: {
            name: verified.manifest.publisher.name,
            ...(verified.manifest.publisher.keyId ? { keyId: verified.manifest.publisher.keyId } : {}),
            tier,
          },
          digest: verified.digest,
          bundlePath: destination,
          // Not when the command began: others can have been installed during its questions.
          installedAt: (options.now ?? new Date()).toISOString(),
          source: sourceUrl?.toString() ?? 'file',
          verification: {
            signature,
            ...(expectedEntry ? { indexBound: { generation: expectedEntry.generation } } : {}),
          },
          controlsSummary,
        };
        grantManifestEntitlements(verified.manifest, options.installer ?? 'cli', approvedGrantIds, {
          home: entitlementHome,
          now,
          keepsPermissions: keeps,
        });
        upsertInstalledApp(target, installed, root);
        return installed;
      });
      if (done) return done;
    }
  } finally {
    if (!keepStaging) removeImmutableFile(staging);
  }
}

const digestOf = (replaced: ReplacedApp | null) => replaced?.digest ?? 'none';

function parseSourceUrl(source: string): URL | null {
  if (!/^[A-Za-z][A-Za-z0-9+.-]*:\/\//.test(source)) return null;
  const url = new URL(source);
  if (url.protocol !== 'https:') throw new Error('Runtime install URLs must use HTTPS.');
  if (url.username || url.password) throw new Error('Runtime install URLs must not contain credentials.');
  return url;
}

/** What can't be read in a file of this computer is wrong with that file. */
export function readLocal<T>(read: () => T): T {
  try {
    return read();
  } catch (cause) {
    if (isSystemError(cause)) throw cause;
    throw new BundleFileError('not-an-app', (cause as Error).message);
  }
}

function statOf(local: string): fs.Stats {
  try {
    return fs.statSync(local);
  } catch (cause) {
    const { code, message } = cause as NodeJS.ErrnoException;
    if (code === 'ENOENT' || code === 'ENOTDIR') throw new BundleFileError('no-file', message);
    throw cause;
  }
}

async function stageSource(
  source: string,
  sourceUrl: URL | null,
  root: string,
  fetcher: typeof fetch
): Promise<string> {
  const directory = path.join(root, 'downloads');
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  const staging = path.join(
    directory,
    `install-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}.tmp`
  );
  if (!sourceUrl) {
    const local = path.resolve(source);
    const stat = statOf(local);
    if (!stat.isFile()) throw new BundleFileError('not-an-app', `Bundle is not a regular file: ${local}`);
    if (stat.size > MAX_BUNDLE_BYTES)
      throw new BundleFileError('too-large', 'Bundle exceeds the compressed size limit.');
    fs.copyFileSync(local, staging, fs.constants.COPYFILE_EXCL);
    fs.chmodSync(staging, 0o600);
    return staging;
  }

  const response = await fetcher(sourceUrl, { redirect: 'error', headers: { Accept: 'application/zip' } });
  if (!response.ok) throw new Error(`Bundle download failed (${response.status}).`);
  const descriptor = fs.openSync(staging, 'wx', 0o600);
  let received = 0;
  let failed = false;
  try {
    if (!response.body) throw new Error('Bundle download returned no body.');
    const reader = response.body.getReader();
    for (;;) {
      const chunk = await reader.read();
      if (chunk.done) break;
      received += chunk.value.byteLength;
      if (received > MAX_BUNDLE_BYTES)
        throw new BundleFileError('too-large', 'Bundle exceeds the compressed size limit.');
      fs.writeSync(descriptor, chunk.value);
    }
    fs.fsyncSync(descriptor);
  } catch (cause) {
    failed = true;
    throw cause;
  } finally {
    fs.closeSync(descriptor);
    if (failed) removeImmutableFile(staging);
  }
  return staging;
}

function catalogueOrigin(value?: string): string {
  const url = new URL(value ?? process.env.APPLIANCE_CATALOGUE_URL?.trim() ?? DEFAULT_CATALOGUE_ORIGIN);
  if (url.protocol !== 'https:' && url.hostname !== 'localhost' && url.hostname !== '127.0.0.1') {
    throw new Error('Catalogue origin must use HTTPS.');
  }
  return url.toString().replace(/\/$/, '');
}

function catalogueCacheDirectory(root: string): string {
  return path.join(path.dirname(root), 'catalogue');
}

export async function readCachedIndex(
  policy: CatalogueTrustPolicy,
  now: Date,
  root: string
): Promise<VerifiedCatalogue<CatalogueIndex> | undefined> {
  return cachedCatalogueIndex(root, policy, now);
}

function findCatalogueEntry(
  index: VerifiedCatalogue<CatalogueIndex> | undefined,
  url: string
): { entry: CatalogueEntry; generation: number } | undefined {
  if (!index || index.stale) return undefined;
  const entry = freeCatalogueEntries(index.payload).find((candidate) => candidate.bundle.url === url);
  return entry ? { entry, generation: index.payload.generation } : undefined;
}

export function findLocalEvidence(
  index: VerifiedCatalogue<CatalogueIndex> | undefined,
  stagedPath: string
): { entry: CatalogueEntry; generation: number } | undefined {
  if (!index || index.stale) return undefined;
  const prelim = verifyBundle(stagedPath);
  const entry = freeCatalogueEntries(index.payload).find(
    (candidate) => candidate.appId === prelim.manifest.name && candidate.bundle.digest === prelim.digest
  );
  return entry ? { entry, generation: index.payload.generation } : undefined;
}

export function assertIndexBinding(
  entry: CatalogueEntry,
  digest: string,
  manifest: ReturnType<typeof verifyBundle>['manifest']
): void {
  if (entry.bundle.digest !== digest)
    throw new Error(`Catalogue digest mismatch: expected ${entry.bundle.digest}, received ${digest}.`);
  if (
    entry.appId !== manifest.name ||
    entry.version !== manifest.version ||
    entry.license !== manifest.license ||
    entry.publisher.name !== manifest.publisher.name ||
    entry.publisher.keyId !== manifest.publisher.keyId
  ) {
    throw new Error('Bundle manifest does not match its current catalogue index entry.');
  }
}

interface BlacklistCache {
  blacklistJson: string;
  signatureJson: string;
  verifiedAt: string;
  generation?: number;
}

function blacklistPolicy(cacheFile: string, policy: CatalogueTrustPolicy, now: Date): CatalogueTrustPolicy {
  let cache: BlacklistCache;
  try {
    cache = JSON.parse(fs.readFileSync(cacheFile, 'utf8')) as BlacklistCache;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return policy;
    throw error;
  }
  const generation = cache.generation;
  if (generation !== undefined && (!Number.isSafeInteger(generation) || generation < 1))
    throw new Error('Invalid cached blacklist generation');
  if (!Number.isFinite(Date.parse(cache.verifiedAt)) || now.getTime() < Date.parse(cache.verifiedAt))
    throw new Error('System clock moved backwards or blacklist cache clock is invalid');
  // Legacy caches must recover their generation by verifying the signed pair,
  // never by parsing unverified payload bytes into a rollback floor.
  return generation === undefined
    ? policy
    : { ...policy, highestGeneration: Math.max(policy.highestGeneration ?? 0, generation) };
}

async function readCachedBlacklist(
  cacheFile: string,
  policy: CatalogueTrustPolicy,
  now: Date
): Promise<VerifiedCatalogue<CatalogueBlacklist> | null> {
  try {
    const cache = JSON.parse(fs.readFileSync(cacheFile, 'utf8')) as BlacklistCache;
    if (!cache.verifiedAt || !Number.isFinite(Date.parse(cache.verifiedAt))) return null;
    const verified = await verifyCatalogueBlacklistPair({
      blacklistBytes: new TextEncoder().encode(cache.blacklistJson),
      envelopeBytes: new TextEncoder().encode(cache.signatureJson),
      policy,
      now,
      allowExpired: true,
    });
    return { ...verified, verifiedAt: cache.verifiedAt };
  } catch {
    return null;
  }
}

export function blacklistRefreshDue(verified: VerifiedCatalogue<CatalogueBlacklist>, now: Date): boolean {
  return now.getTime() - Date.parse(verified.verifiedAt) >= BLACKLIST_REFRESH_MS;
}

export function assertBlacklistStaleness(
  verified: VerifiedCatalogue<CatalogueBlacklist>,
  now: Date,
  networkInstall: boolean,
  preOpen = false
): void {
  const staleFor = now.getTime() - Date.parse(verified.payload.expiresAt);
  if (networkInstall && staleFor > 0) {
    throw new Error(
      "The saved list of blocked apps has expired, and no new one could be read. Check the internet connection and the computer's clock, and try again."
    );
  }
  if (preOpen && staleFor > BLACKLIST_STALE_LIMIT_MS)
    throw new Error('Verified unsafe-app blacklist is more than seven days stale; open stopped.');
}

export async function loadBlacklist(options: {
  fetcher: typeof fetch;
  catalogueOrigin?: string;
  policy: CatalogueTrustPolicy;
  now: Date;
  root: string;
  networkInstall: boolean;
  preOpen?: boolean;
}): Promise<VerifiedCatalogue<CatalogueBlacklist> | null> {
  const directory = catalogueCacheDirectory(options.root);
  const cacheFile = path.join(directory, 'verified-blacklist.json');
  const storedPolicy = blacklistPolicy(cacheFile, options.policy, options.now);
  const cached = await readCachedBlacklist(cacheFile, storedPolicy, options.now);
  const policy = {
    ...storedPolicy,
    highestGeneration: Math.max(storedPolicy.highestGeneration ?? 0, cached?.payload.generation ?? 0),
  };
  if (cached && !cached.stale && !blacklistRefreshDue(cached, options.now)) {
    assertBlacklistStaleness(cached, options.now, options.networkInstall, options.preOpen);
    return cached;
  }
  try {
    const origin = catalogueOrigin(options.catalogueOrigin);
    const { payloadBytes, envelopeBytes, verified } = await fetchCataloguePair({
      origin,
      fetch: options.fetcher,
      role: 'blacklist',
      verify: (blacklistBytes, envelopeBytes) =>
        verifyCatalogueBlacklistPair({
          blacklistBytes,
          envelopeBytes,
          policy,
          now: options.now,
        }),
    });
    withProfilesLock(`${cacheFile}.lock`, () => {
      const current = blacklistPolicy(cacheFile, policy, options.now);
      if (verified.payload.generation < Math.max(current.generationFloor, current.highestGeneration ?? 0))
        throw new Error('Blacklist generation regressed during refresh');
      atomicJson(cacheFile, {
        blacklistJson: new TextDecoder().decode(payloadBytes),
        signatureJson: new TextDecoder().decode(envelopeBytes),
        generation: verified.payload.generation,
        verifiedAt: verified.verifiedAt,
      });
    });
    return verified;
  } catch (networkError) {
    // The saved list is for when no new one comes, not for when one came that can't be trusted. What is
    // installed already still opens with the saved one.
    if (options.networkInstall && catalogueProblem(networkError).code === 'unverified') throw networkError;
    // Another process may have advanced the role floor during this request.
    const fallback = await readCachedBlacklist(cacheFile, blacklistPolicy(cacheFile, policy, options.now), options.now);
    if (fallback) {
      assertBlacklistStaleness(fallback, options.now, options.networkInstall, options.preOpen);
      if (fallback.stale) {
        console.error(
          chalk.yellow(
            'Warning: unsafe-app blacklist refresh failed; evaluating the last verified stale blacklist for this operation.'
          )
        );
      }
      return fallback;
    }
    if (options.networkInstall) {
      const detail = networkError instanceof Error ? networkError.message : '';
      throw new Error(
        `A current verified unsafe-app blacklist is required for network installation.${detail ? ` ${detail}` : ''}`
      );
    }
    console.error(chalk.yellow('Warning: no verified unsafe-app blacklist is available; local operation continues.'));
    return null;
  }
}

/** What another command may have saved since. Nothing is downloaded, and an older one never counts. */
export async function newerSavedBlacklist(
  than: VerifiedCatalogue<CatalogueBlacklist> | null,
  policy: CatalogueTrustPolicy,
  root: string
): Promise<VerifiedCatalogue<CatalogueBlacklist> | null> {
  const cacheFile = path.join(catalogueCacheDirectory(root), 'verified-blacklist.json');
  const now = new Date();
  const saved = await readCachedBlacklist(cacheFile, blacklistPolicy(cacheFile, policy, now), now);
  return saved && saved.payload.generation > (than?.payload.generation ?? 0) ? saved : than;
}

function atomicJson(file: string, value: unknown): void {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const temporary = `${file}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(temporary, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600, flag: 'wx' });
  fs.chmodSync(temporary, 0o600);
  fs.renameSync(temporary, file);
  fs.chmodSync(file, 0o600);
}

export function assertNotBlacklisted(
  verified: VerifiedCatalogue<CatalogueBlacklist>,
  appId: string,
  version: string,
  digest: string,
  publisherKeyId?: string
): void {
  for (const entry of verified.payload.entries) {
    const appMatch = entry.appId === appId && (!entry.version || entry.version === version);
    const digestMatch = entry.digest === digest;
    const publisherMatch = Boolean(publisherKeyId && entry.publisherKeyId === publisherKeyId);
    if (appMatch || digestMatch || publisherMatch) {
      const selector = digestMatch
        ? `digest ${digest}`
        : publisherMatch
          ? `publisher ${publisherKeyId}`
          : `app ${appId}`;
      throw new BlacklistedBundleError(selector, entry.reason, verified.verifiedAt);
    }
  }
}

export interface UninstallOptions {
  target?: string;
  root?: string;
  keepData?: boolean;
  stop?: (appId: string) => void | Promise<void>;
  revokePolicy?: (appId: string) => void | Promise<void>;
  /** Deletes what the app stored in the VM. */
  deleteData?: (appId: string) => void | Promise<void>;
  /** Without a target: a yes to deleting its data, also if several workspaces have the app. */
  allTargets?: boolean;
  /** The input is an id, and never the name of another app. */
  byId?: boolean;
  /** Asks for that yes. Without it, such an app stays. */
  confirmSeveral?: (several: SeveralCopies) => Promise<boolean>;
  /** Told which workspaces it was removed from. */
  onRemoved?: (workspaces: string[]) => void;
}

/** An app that several workspaces have, with data that is deleted for all of them. */
export interface SeveralCopies {
  app: InstalledApp;
  workspaces: string[];
}

export class SeveralCopiesError extends Error {
  constructor(public readonly several: SeveralCopies) {
    super(`Nothing was uninstalled. ${severalText(several)}`);
  }
}

const severalText = ({ app, workspaces }: SeveralCopies) =>
  `'${app.name}' is installed in ${workspaces.length} workspaces: ${workspaces.join(', ')}. ` +
  'If you uninstall it, what it has saved is deleted for all of them.';

export async function uninstallInstalledApp(input: string, options: UninstallOptions = {}): Promise<InstalledApp> {
  const root = options.root ?? runtimeRoot();
  const inLock = <T>(act: () => Promise<T>) =>
    withInstallLock(entitlementHomeForRuntimeRoot(root), `uninstalling ${input}`, act);
  const asked = await inLock(async () => {
    const copies = copiesToUninstall(input, options, root);
    const deletes = !options.keepData && copies.some((copy) => hasData(copy, root));
    return copies.length > 1 && deletes && !options.allTargets
      ? { copies }
      : { removed: await uninstallInLock(input, copies, options, root) };
  });
  if (asked.removed) return asked.removed;
  const { app } = asked.copies[0]!;
  const several = { app, workspaces: asked.copies.map(({ target }) => target).sort() };
  if (!(await options.confirmSeveral?.(several))) throw new SeveralCopiesError(several);
  return inLock(async () => {
    // The yes is for this app as it was then, and for no other one that has its name by now.
    const copies = findAppWithId(app.appId, root)?.copies ?? [];
    if (asDescribed(copies) !== asDescribed(asked.copies)) {
      throw new Error(`Nothing was uninstalled, because '${app.name}' changed during the question. Try again.`);
    }
    return uninstallInLock(input, copies, options, root);
  });
}

const asDescribed = (copies: InstalledCopy[]) =>
  JSON.stringify(copies.map(({ target, app }) => [target, app.digest, app.installedAt]).sort());

const hasData = ({ target, app }: InstalledCopy, root: string) =>
  app.controlsSummary.mounts.length > 0 || fs.existsSync(installedAppDataDirectory(target, app.appId, root));

/** With a workspace it goes from there. Without one it goes from this computer, so from each that has it. */
function copiesToUninstall(input: string, options: UninstallOptions, root: string): InstalledCopy[] {
  const target = options.target?.trim();
  if (target === undefined) {
    const found = options.byId ? findAppWithId(input, root) : findInstalledApp(input, root);
    if (!found) throw new Error(`Installed app '${input}' was not found.`);
    return [found, ...found.copies.filter((copy) => copy.target !== found.target)];
  }
  const app = resolveInstalledApp(input, target, root);
  if (!app || (options.byId && app.appId !== input))
    throw new Error(`Installed app '${input}' was not found for target '${target}'.`);
  return [{ target, app }];
}

async function uninstallInLock(
  input: string,
  copies: InstalledCopy[],
  options: UninstallOptions,
  root: string
): Promise<InstalledApp> {
  const { app } = copies[0]!;
  const active = readRuntimeRegistry().some(
    (record) => record.appId === app.appId && ['starting', 'running'].includes(record.state)
  );
  if (active) {
    try {
      await options.stop?.(app.appId);
    } finally {
      // A failed guest stop must not preserve a usable host credential.
      await options.revokePolicy?.(app.appId);
    }
  } else {
    // Revoke even when the local registry says the app is already stopped: a
    // stale/missing record must not leave an effective policy or proxy bearer.
    await options.revokePolicy?.(app.appId);
  }
  const runtimeAppsRoot = path.resolve(root, 'apps');
  const extractedPaths = copies.map((copy) => path.resolve(runtimeAppsRoot, app.appId, copy.app.version));
  if (extractedPaths.some((extracted) => !extracted.startsWith(`${runtimeAppsRoot}${path.sep}`))) {
    throw new Error('Installed app identity cannot address a runtime extraction outside the apps directory.');
  }
  const leaves = new Set(copies.map(({ target }) => installedTargetDirectory(target, root)));
  const remainsInstalledElsewhere = listInstalledTargets(root).some(
    ({ target: candidateTarget, apps }) =>
      !leaves.has(installedTargetDirectory(candidateTarget, root)) &&
      apps.some((candidate) => candidate.appId === app.appId)
  );
  // Before anything is removed, so a failure leaves the app installed and
  // the uninstall can be run again.
  if (
    !options.keepData &&
    !remainsInstalledElsewhere &&
    copies.some((copy) => copy.app.controlsSummary.mounts.length > 0)
  ) {
    try {
      await options.deleteData?.(app.appId);
    } catch (cause) {
      const detail = cause instanceof Error ? cause.message : String(cause);
      throw new Error(
        `Could not delete the data ${app.name} stored, so it is still installed: ${detail}\n` +
          'Use --keep-data to uninstall it and leave its data.'
      );
    }
  }
  if (!remainsInstalledElsewhere) {
    markEntitlementUninstalled(app.appId, { home: entitlementHomeForRuntimeRoot(root) });
  }
  for (const { target } of copies) {
    const removed = removeInstalledApp(target, app.appId, root);
    if (!removed) throw new Error(`Installed app '${input}' disappeared during uninstall.`);
    if (!options.keepData)
      fs.rmSync(installedAppDataDirectory(target, app.appId, root), { recursive: true, force: true });
  }
  const appStillInstalled = listInstalledTargets(root).some(({ apps }) =>
    apps.some((candidate) => candidate.appId === app.appId)
  );
  if (!appStillInstalled) {
    for (const extracted of extractedPaths) fs.rmSync(extracted, { recursive: true, force: true });
  }
  for (const { digest, bundlePath } of copies.map((copy) => copy.app)) {
    const expectedImmutablePath = resolveImmutableBundlePath(digest, root);
    if (path.resolve(bundlePath) === path.resolve(expectedImmutablePath) && !isBundleReferenced(bundlePath, root)) {
      removeImmutableFile(bundlePath);
    }
  }
  options.onRemoved?.(copies.map(({ target }) => target).sort());
  return app;
}

export function formatInstalledAppsTable(rows: Array<{ target: string; app: InstalledApp }>): string {
  if (rows.length === 0) return 'No installed apps.';
  return [
    'TARGET\tAPP\tVERSION\tLICENSE\tPUBLISHER\tINSTALLED',
    ...rows.map(
      ({ target, app }) =>
        `${target}\t${app.name}\t${app.version}\t${app.license}\t${app.publisher.tier === 'unknown' ? 'Unknown Publisher' : app.publisher.name}\t${app.installedAt}`
    ),
  ].join('\n');
}

export function unknownPublisherWarningDue(app: InstalledApp, now = new Date()): boolean {
  if (app.publisher.tier !== 'unknown') return false;
  if (!app.lastWarnedAt) return true;
  return now.getTime() - Date.parse(app.lastWarnedAt) >= UNKNOWN_WARNING_MS;
}

/** False, and nothing is written, if another bundle is installed under its id by now. */
export function markUnknownPublisherWarned(
  app: InstalledApp,
  target: string,
  root = runtimeRoot(),
  now = new Date()
): boolean {
  const apps = readInstalledApps(target, root);
  const present = apps.find((entry) => entry.appId === app.appId && entry.digest === app.digest);
  if (!present) return false;
  present.lastWarnedAt = now.toISOString();
  writeInstalledApps(target, apps, root);
  return true;
}

function replacesText({ name, version, workspace }: ReplacedApp, quote = (text: string) => `'${text}'`): string {
  return workspace
    ? `${quote(name)} ${version} is installed in workspace ${quote(workspace)}. This app gets the same data.`
    : `This app replaces ${quote(name)} ${version} and gets its data.`;
}

const sharesText = ({ name, version }: ReplacedApp) =>
  `This file is not installed, but '${name}' ${version} is. The two share the data that you allowed that app to use.`;

export async function promptForUnknownPublisher(
  details: Omit<UnknownPublisherDetails, 'replaces'> & { replaces?: ReplacedApp | null; sharesDataOf?: ReplacedApp },
  action: 'install' | 'open' = 'install'
): Promise<boolean> {
  if (!process.stdin.isTTY || !process.stdout.isTTY) return false;
  console.error(chalk.yellow('Unknown Publisher'));
  console.error(`${details.name} ${details.version} · ${details.license} · ${details.digest.slice(0, 19)}…`);
  console.error(
    `Signature: ${details.signature === 'valid' ? 'valid; publisher evidence unavailable' : details.signature}`
  );
  console.error('Publisher identity and code origin could not be verified. Requested controls are shown separately.');
  if (details.sharesDataOf) console.error(chalk.yellow(sharesText(details.sharesDataOf)));
  if (details.replaces) console.error(chalk.yellow(replacesText(details.replaces)));
  printControlsSummary(details.controlsSummary, console.error);
  if (action === 'open') {
    console.error(
      'Yes is for this time. To open it without this question for 30 days, use --remember-unknown-publisher.'
    );
  }
  const prompt = readline.createInterface({ input: process.stdin, output: process.stdout });
  try {
    const answer = await prompt.question(`${action === 'open' ? 'Open' : 'Install'} this exact bundle? [y/N] `);
    return /^y(?:es)?$/i.test(answer.trim());
  } finally {
    prompt.close();
  }
}

/** Text that the app chose, as one quoted value. It can not end its quotes, start a line, also not with many spaces, or control the terminal. */
function fromApp(text: string): string {
  const plain = text
    .replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, '')
    .replace(/\p{Zs}+/gu, ' ')
    .replace(/[\p{Quotation_Mark}\u02ba\u02dd\u02ee\u05f4\u2032-\u2037\u275b-\u275e\u3003]/gu, "'");
  return `"${plain.length > 100 ? `${plain.slice(0, 100)}…` : plain}"`;
}

const SIGNATURES = {
  valid: 'The signature is valid, but nobody has confirmed whose it is.',
  unsigned: 'The app is not signed.',
  invalid: 'The signature does not fit the file, which may have been changed.',
};

/** Why nothing was installed when a question got no yes, and how to answer it. */
function openQuestion(cause: UnknownPublisherError | EntitlementGrantRequiredError, args: string[]): string {
  // It was asked here, and the answer was no.
  if (process.stdin.isTTY && process.stdout.isTTY) return 'Nothing was installed.';
  const lines: string[] = [];
  const { digest, version } = cause.details;
  // The yes is about this file, and about nothing that takes its place.
  const answer: [option: string, value?: string][] = [['--expect-digest', digest]];
  const optional: string[] = [];
  // It takes one value, so an earlier one can not stay beside the new one.
  const isStale = ([option, value]: [string, string?]) =>
    option === '--expect-replaced' && args.includes(option) && optionValue(args, option) !== value;
  if (cause instanceof UnknownPublisherError) {
    const { name, publisher, signature, replaces, controlsSummary } = cause.details;
    lines.push(`Nothing was installed: the publisher of ${fromApp(name)} ${version} is not known.`);
    lines.push(`The app names ${fromApp(publisher)} as its publisher. ${SIGNATURES[signature]}`);
    lines.push('Who the publisher is, and where the code comes from, could not be verified.');
    if (replaces) lines.push(replacesText(replaces, fromApp));
    const mounts = controlsSummary.mounts.map((mount) => ({ ...mount, guest: fromApp(mount.guest) }));
    printControlsSummary({ ...controlsSummary, mounts }, (line) => lines.push(line));
    answer.push(['--expect-replaced', digestOf(replaces)], ['--accept-unknown-publisher']);
    if (answer.some(isStale)) {
      lines.push(
        `This is not what --expect-replaced in the command says. ${replaces ? 'The app above is installed now.' : 'No app would be replaced now.'}`
      );
    }
  } else {
    const { appId, grants, requiredGrantIds } = cause.details;
    lines.push(`Nothing was installed: ${fromApp(appId)} ${version} asks for permissions nobody has allowed yet.`);
    for (const grant of grants) {
      const isMount = grant.control === 'mount';
      const shown = isMount ? { ...grant, value: { ...grant.value, guest: fromApp(grant.value.guest) } } : grant;
      lines.push(`  ${grantLine(shown)}`);
      if (!requiredGrantIds.includes(grant.id)) optional.push(`--grant-id ${inQuotes(grant.id)}`);
    }
    answer.push(['--grant-selection'], ...requiredGrantIds.map((id): [string, string] => ['--grant-id', id]));
  }
  lines.push('Next: run the same command in a terminal. It asks before it installs anything.');
  const missing = answer.filter(([option, value]) =>
    value === undefined ? !args.includes(option) : optionValue(args, option) !== value
  );
  const written = (options: typeof answer) =>
    `  ${options.map(([option, value]) => (value ? `${option} ${inQuotes(value)}` : option)).join(' ')}`;
  const [changed, added] = [missing.filter(isStale), missing.filter((entry) => !isStale(entry))];
  lines.push('Where there is no terminal, and only if you trust this app:');
  if (changed.length > 0) lines.push('Look at it again, and change this option in the command to:', written(changed));
  if (added.length > 0) lines.push('Add this to the command:', written(added));
  if (optional.length > 0)
    lines.push('That leaves out what is optional. To allow it too, also add:', `  ${optional.join(' ')}`);
  return lines.join('\n');
}

/** `place`: another one than the home of the user, for tests. */
export async function runRuntimeInstallCommand(
  args: string[],
  place: Pick<InstallBundleOptions, 'root' | 'verifiedBlacklist'> = {}
): Promise<void> {
  if (args.includes('--help') || args.includes('-h')) {
    console.log(
      'Usage: appliance runtime install [--expect-digest <sha256:…>] <path|https-url> [--accept-unknown-publisher] [--grant-all | --grant-selection [--grant-id <id>]…] [--json]'
    );
    console.log('With --expect-digest, nothing but the bundle with that digest is installed.');
    console.log('With --json, a failure that has one of these codes is {"error":{"code":"…"}} on standard output,');
    console.log('and exit code 1: changed, blocked, no-file, not-an-app, too-large, disk-full, not-allowed.');
    console.log(
      'For other programs: --expect-replaced <sha256:…|none>, after a question about an unknown publisher, says'
    );
    console.log('which app that question named. If it is another one by now, the question comes again.');
    return;
  }
  const expectDigest = expectedDigest(args);
  const source = appIn(args, INSTALL_OPTIONS);
  const expectReplaced = optionValue(args, '--expect-replaced');
  const isWrong = expectReplaced !== undefined && !/^(none|sha256:[0-9a-f]{64})$/.test(expectReplaced);
  if (isWrong || args.filter((argument) => argument === '--expect-replaced').length > 1)
    throw new Error("--expect-replaced takes one digest, or 'none'.");
  if (!source) throw new Error('Usage: appliance runtime install <path|https-url>');
  const target = optionValue(args, '--target');
  let installed: InstalledApp;
  try {
    installed = await installBundle(source, {
      ...place,
      target,
      expectDigest,
      expectReplaced,
      acceptUnknownPublisher: args.includes('--accept-unknown-publisher'),
      confirmUnknownPublisher: promptForUnknownPublisher,
      grantAll: args.includes('--grant-all'),
      approvedGrantIds:
        args.includes('--grant-selection') || args.includes('--grant-id')
          ? optionValues(args, '--grant-id')
          : undefined,
      confirmEntitlementGrants: promptForEntitlementGrants,
      installer: args.includes('--desktop') ? 'desktop' : 'cli',
    });
  } catch (cause) {
    const code = installProblem(cause);
    if (code && args.includes('--json')) console.log(JSON.stringify({ error: { code } }));
    if (cause instanceof UnknownPublisherError || cause instanceof EntitlementGrantRequiredError) {
      // The desktop apps read the details and ask with a window of their own.
      const isForProgram = args.includes('--json') || args.includes('--desktop');
      throw new Error(isForProgram ? cause.serialise() : openQuestion(cause, args));
    }
    throw cause;
  }
  if (args.includes('--json')) {
    console.log(JSON.stringify(installed));
    return;
  }
  const workspace = target?.trim() || findAppWithId(installed.appId, place.root)?.target;
  console.log(
    `${chalk.green('✓')} installed ${installed.name} ${installed.version} for ${currentWorkspaceTarget(workspace)}`
  );
  console.log(`Publisher: ${installed.publisher.tier === 'unknown' ? 'Unknown Publisher' : installed.publisher.name}`);
  console.log(`Bundle: ${installed.bundlePath}`);
  printControlsSummary(installed.controlsSummary, console.log);
}

export async function runRuntimeUninstallCommand(
  args: string[],
  stop: (appId: string) => void | Promise<void>,
  revokePolicy: (appId: string) => void | Promise<void>,
  deleteData: (appId: string) => void | Promise<void>
): Promise<void> {
  if (args.includes('--help') || args.includes('-h')) {
    console.log('Usage: appliance runtime uninstall <app> [--target <workspace> | --all-targets] [--keep-data]');
    console.log('Uninstalls the app from this computer, and deletes what it has saved.');
    console.log(
      'If several workspaces have the app and it has saved something, this asks first. --all-targets is a yes.'
    );
    console.log('With --target, the app goes from that workspace only. Its data stays while another one has the app.');
    console.log('With --by-id, <app> is an id, and never the name of another app. For other programs.');
    return;
  }
  const input = appIn(args, { flags: ['--all-targets', '--by-id', '--keep-data'], values: ['--target'] });
  if (!input) throw new Error('Usage: appliance runtime uninstall <app> [--keep-data]');
  const target = optionValue(args, '--target');
  const allTargets = args.includes('--all-targets');
  if (target && allTargets) throw new Error('Use --target or --all-targets, and not both.');
  const keepData = args.includes('--keep-data');
  let asked = false;
  let from: string[] = [];
  let removed: InstalledApp;
  try {
    removed = await uninstallInstalledApp(input, {
      target,
      allTargets,
      byId: args.includes('--by-id'),
      keepData,
      stop,
      revokePolicy,
      deleteData,
      onRemoved: (workspaces) => void (from = workspaces),
      confirmSeveral: async (several) => {
        if (!process.stdin.isTTY || !process.stdout.isTTY) return false;
        asked = true;
        console.error(chalk.yellow(severalText(several)));
        const prompt = readline.createInterface({ input: process.stdin, output: process.stdout });
        try {
          return /^y(?:es)?$/i.test((await prompt.question('Uninstall it and delete its data? [y/N] ')).trim());
        } finally {
          prompt.close();
        }
      },
    });
  } catch (cause) {
    if (!(cause instanceof SeveralCopiesError)) throw cause;
    if (asked) throw new Error('Nothing was uninstalled.');
    const { app, workspaces } = cause.several;
    const command = `appliance runtime uninstall ${app.appId}`;
    throw new Error(
      [
        cause.message,
        'To uninstall it and delete its data:',
        `  ${command} --all-targets`,
        'To uninstall it and keep its data:',
        `  ${command} --keep-data`,
        'To uninstall it from one workspace only, for example:',
        `  ${command} --target ${inQuotes(workspaces[0]!)}`,
      ].join('\n')
    );
  }
  const where = from.length > 1 ? ` from ${from.length} workspaces: ${from.join(', ')}` : '';
  console.log(`${chalk.green('✓')} uninstalled ${removed.name}${where}${keepData ? '; app data kept' : ''}`);
}

export function runRuntimeListCommand(args: string[]): void {
  if (args.includes('--help') || args.includes('-h')) {
    console.log('Usage: appliance runtime list [--target <workspace> | --all-targets] [--json]');
    console.log('Each app on this computer, as it was installed last. --all-targets lists it once for each workspace.');
    return;
  }
  if (appIn(args, { flags: ['--all-targets', '--json'], values: ['--target'] }) !== undefined)
    throw new Error('Usage: appliance runtime list [--target <workspace> | --all-targets] [--json]');
  const root = runtimeRoot();
  const target = optionValue(args, '--target')?.trim();
  if (target && args.includes('--all-targets')) throw new Error('Use --target or --all-targets, and not both.');
  const warn = ({ message }: Error) => console.error(chalk.yellow(message));
  const rows = args.includes('--all-targets')
    ? listInstalledTargets(root).flatMap((group) => group.apps.map((app) => ({ target: group.target, app })))
    : target
      ? readInstalledApps(target, root).map((app) => ({ target, app }))
      : listInstalledApps(root, warn);
  if (args.includes('--json')) {
    const registry = readRuntimeRegistry();
    const described = rows.flatMap((row) => {
      const record = registry.find((one) => one.appId === row.app.appId);
      try {
        return [{ ...row, descriptor: describeRuntimeApp(row.app.appId, row.target, { installed: row.app, record }) }];
      } catch (cause) {
        // One app that can't be read does not hide those of every other workspace.
        if (target) throw cause;
        warn(cause as Error);
        return [];
      }
    });
    console.log(JSON.stringify(described));
    return;
  }
  console.log(formatInstalledAppsTable(rows));
}

function optionValue(args: string[], option: string): string | undefined {
  const index = args.indexOf(option);
  return index >= 0 ? args[index + 1] : undefined;
}

const INSTALL_OPTIONS = {
  flags: ['--accept-unknown-publisher', '--grant-all', '--grant-selection', '--desktop', '--json'],
  values: ['--target'],
  // The last two are checked where they are read.
  lists: ['--grant-id', '--expect-digest', '--expect-replaced'],
};

/** Written in any way but this one it is an error, as leaving it out would install whatever is there. */
function expectedDigest(args: string[]): string | undefined {
  const given = args.filter((argument) => argument.startsWith('--expect-digest'));
  if (given.length === 0) return undefined;
  const digest = optionValue(args, '--expect-digest');
  if (given.length > 1 || !/^sha256:[0-9a-f]{64}$/.test(digest ?? ''))
    throw new Error('--expect-digest takes one digest: sha256: and 64 digits of 0-9 and a-f.');
  return digest;
}

function optionValues(args: string[], option: string): string[] {
  return args.flatMap((value, index) => (value === option && args[index + 1] ? [args[index + 1]!] : []));
}

function printControlsSummary(summary: InstalledApp['controlsSummary'], output: (line: string) => void): void {
  output('Controls summary:');
  output(`  services: ${summary.serviceCount}`);
  output(`  egress: ${summary.egressHosts.join(', ') || 'none'}`);
  output(
    `  mounts: ${summary.mounts.map((mount) => `${mount.name}:${mount.guest}${mount.readOnly ? ' (read-only)' : ''}`).join(', ') || 'none'}`
  );
  output(
    `  published ports: ${summary.publishedPorts.map((port) => `${port.name}:${port.guest}/${port.protocol}`).join(', ') || 'none'}`
  );
}
