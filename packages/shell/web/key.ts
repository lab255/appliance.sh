/**
 * The key of this browser, by which Appliance knows it again. It stays in the
 * browser: nothing can read it out, this page neither, only sign with it.
 */

import { broughtBy, KEPT_IN, toProve, written, type Hello } from '../src/serve/api.ts';

const KIND = { name: 'ECDSA', namedCurve: 'P-256' };
const [KEYS, OWN] = ['keys', 'own'];

export interface Key {
  /** The half that everybody may have. */
  readonly jwk: Hello['key'];
  /** That this browser is the one that talks to `origin`, on the connection that was sent this `nonce`. */
  prove(origin: string, nonce: string, its: Pick<Hello, 'build' | 'with'>): Promise<string>;
}

export async function keyOf({ publicKey, privateKey }: CryptoKeyPair): Promise<Key> {
  const { subtle } = crypto;
  const { x, y } = await subtle.exportKey('jwk', publicKey);
  return {
    jwk: { kty: 'EC', crv: 'P-256', x: x!, y: y! },
    async prove(origin, nonce, { build, with: its }) {
      const encode = (text: string) => new TextEncoder().encode(text);
      const [kind, text] = broughtBy(its);
      const hash = written(new Uint8Array(await subtle.digest('SHA-256', encode(text))));
      const said = encode(toProve({ origin, nonce, build, kind, hash }));
      return written(new Uint8Array(await subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, privateKey, said)));
    },
  };
}

export const newPair = () => crypto.subtle.generateKey(KIND, false, ['sign', 'verify']);

const done = <T>(request: IDBRequest<T>) =>
  new Promise<T>((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
class Late extends Error {}
/** Another page can hold on to what is kept for as long as it likes. A slow computer takes seconds too. */
const soon = <T>(work: Promise<T>): Promise<T> => {
  const late = new Late('something holds on to the key');
  return Promise.race([work, new Promise<never>((_, reject) => setTimeout(reject, 10_000, late))]);
};
async function inKeys<T>(work: (keys: IDBObjectStore) => Promise<T>): Promise<T> {
  const asked = indexedDB.open(KEPT_IN, 1);
  asked.onupgradeneeded = () => asked.result.createObjectStore(KEYS);
  const kept = await soon(done(asked));
  try {
    return await work(kept.transaction(KEYS, 'readwrite').objectStore(KEYS));
  } finally {
    kept.close();
  }
}

/** `x`: of its public half, to tell it from another at once. */
type Kept = CryptoKeyPair & { x: string };

/** What is kept as the key, or this one from now on. Another tab can be at the same: whichever is first is the key of both. */
const keep = (own: Kept) =>
  inKeys(async (keys) => {
    const kept: Kept | undefined = await done(keys.get(OWN));
    if (!kept) await done(keys.put(own, OWN));
    return kept ?? own;
  });

/** Another program can have left anything here: a key that can be read out, one of another kind, halves of two, or no key at all. */
async function isGood({ publicKey, privateKey, x }: Kept): Promise<boolean> {
  if ((publicKey.algorithm as EcKeyAlgorithm).namedCurve !== KIND.namedCurve || privateKey.extractable) return false;
  if ((await keyOf({ publicKey, privateKey })).jwk.x !== x) return false;
  const [how, said] = [{ name: 'ECDSA', hash: 'SHA-256' }, new Uint8Array(1)];
  const { subtle } = crypto;
  const signed = await subtle.sign(how, privateKey, said);
  return subtle.verify(how, publicKey, signed, said);
}

/** The one that this browser has, or a new one. Null if it can't keep one. */
export async function readKey(): Promise<Key | null> {
  try {
    const pair = await newPair();
    const own = { ...pair, x: (await keyOf(pair)).jwk.x };
    const kept = await keep(own).catch((error: unknown) => {
      // It can be a good one.
      if (error instanceof Late) throw error;
      return null;
    });
    if (kept && (await isGood(kept).catch(() => false))) return await keyOf(kept);
    await forget();
    return await keyOf(await keep(own));
  } catch (error) {
    console.error(error);
    return null;
  }
}

/** All that is kept where the key is, whatever that is. */
async function forget(): Promise<void> {
  await soon(done(indexedDB.deleteDatabase(KEPT_IN)));
}

/**
 * Whoever had this browser keep something may have used it. The next one is new to Appliance.
 * `only`: if this is still the one. Another tab can have a new one already.
 */
export async function dropKey(only?: Key): Promise<void> {
  try {
    if (!only) return await forget();
    await inKeys(async (keys) => {
      const kept: Kept | undefined = await done(keys.get(OWN));
      if (kept?.x === only.jwk.x) await done(keys.delete(OWN));
    });
  } catch (error) {
    console.error(error);
  }
}
