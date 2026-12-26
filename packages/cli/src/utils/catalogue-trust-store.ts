import * as fs from 'node:fs';
import * as path from 'node:path';
import {
  ROOT_CATALOGUE_ID,
  isCatalogueId,
  openCatalogueTrust,
  storeCatalogueTrust,
  verifyCatalogueBlacklistPair,
  verifyCatalogueIndexPair,
  type CataloguePins,
  type CatalogueTrust,
  type CatalogueTrustStore,
} from '@appliance.sh/sdk';
import { withProfilesLock } from './profiles-lock.js';

/** Enough for any real contention. More means that something writes without end. */
const MAX_ATTEMPTS = 20;

/**
 * The file for one catalogue, beside the files that 1.68 and earlier use. The
 * prefix keeps an id like `con`, which Windows takes for a device, a file.
 */
export function catalogueTrustFile(root: string, catalogue: string): string {
  if (!isCatalogueId(catalogue)) throw new Error('Not a catalogue id.');
  return path.join(path.dirname(root), 'catalogue', `trust-${catalogue}.json`);
}

function readText(file: string): string | undefined {
  try {
    return fs.readFileSync(file, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
}

/** The trust state of `catalogue`, in a file. Nothing in it is trusted more than what `pins` allows. */
export function catalogueTrustStore(root: string, catalogue: string, pins: CataloguePins): CatalogueTrustStore {
  const file = catalogueTrustFile(root, catalogue);

  async function open(text: string | undefined): Promise<CatalogueTrust> {
    let stored: unknown;
    try {
      stored = text === undefined ? undefined : JSON.parse(text);
    } catch {
      throw new Error(`The saved catalogue state is not valid JSON: ${file}`);
    }
    const trust = await openCatalogueTrust(stored, catalogue, pins);
    return catalogue === ROOT_CATALOGUE_ID ? withEarlierFiles(trust, path.dirname(file), pins) : trust;
  }

  return {
    pins,
    read: () => open(readText(file)),
    async update(change) {
      for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt += 1) {
        const before = readText(file);
        const trust = await open(before);
        const next = await change(trust);
        if (next === trust) return trust;
        const body = `${JSON.stringify(storeCatalogueTrust(next, pins), null, 2)}\n`;
        // Checking signatures takes a while and the lock cannot wait for it, so
        // the lock is only held to see that nothing changed, and to write.
        const written = withProfilesLock(`${file}.lock`, () => {
          if (readText(file) !== before) return false;
          const temporary = `${file}.${process.pid}.tmp`;
          fs.writeFileSync(temporary, body, { mode: 0o600 });
          fs.renameSync(temporary, file);
          return true;
        });
        if (written) return next;
      }
      throw new Error(`The saved catalogue state keeps changing: ${file}`);
    },
  };
}

/**
 * What 1.68 and earlier saved for Appliance's catalogue. They go on using those
 * files, so they are only read here. The site counts generations once for the
 * old and the new documents, so the highest one seen carries over; so does the
 * block list, which has not changed, and must not be missing until the next
 * fetch.
 *
 * Only what the pinned keys signed counts. After a succession nothing here
 * does: the old key may be in other hands.
 */
async function withEarlierFiles(trust: CatalogueTrust, directory: string, pins: CataloguePins) {
  if (trust.succession) return trust;
  const policy = { keys: pins.keys, generationFloor: pins.generationFloor };
  let result = trust;
  for (const [name, role] of [
    ['verified-cli-index.json', 'index'],
    ['verified-pair.json', 'index'],
    ['verified-blacklist.json', 'blacklist'],
  ] as const) {
    try {
      const text = readText(path.join(directory, name));
      if (text === undefined) continue;
      const saved = JSON.parse(text) as Record<string, string>;
      const json = saved[role === 'index' ? 'indexJson' : 'blacklistJson']!;
      const seenAt = new Date(saved[role === 'index' ? 'maxSeenWallClock' : 'verifiedAt']!).toISOString();
      const payloadBytes = Buffer.from(json);
      const envelopeBytes = Buffer.from(saved.signatureJson!);
      // As of when it was saved: the clock is compared later, for every document.
      const options = { envelopeBytes, policy, now: new Date(seenAt), allowExpired: true };
      const { payload, envelope } =
        role === 'index'
          ? await verifyCatalogueIndexPair({ indexBytes: payloadBytes, ...options })
          : await verifyCatalogueBlacklistPair({ blacklistBytes: payloadBytes, ...options });
      const highest = result.highestGeneration[role];
      const newer = payload.generation > highest || (payload.generation === highest && !result.saved[role]);
      result = {
        ...result,
        highestGeneration: { ...result.highestGeneration, [role]: Math.max(highest, payload.generation) },
        maxSeenWallClock:
          result.maxSeenWallClock && Date.parse(result.maxSeenWallClock) > Date.parse(seenAt)
            ? result.maxSeenWallClock
            : seenAt,
        // An old index is not one of the new format, so there is no copy to keep.
        ...(role === 'blacklist' && newer
          ? {
              saved: {
                ...result.saved,
                blacklist: { json, signatureJson: saved.signatureJson!, keyId: envelope.keyId, verifiedAt: seenAt },
              },
            }
          : {}),
      };
    } catch {
      // Damaged, or not signed by a pinned key: it proves nothing.
    }
  }
  return result;
}
