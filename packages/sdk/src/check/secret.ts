/** How the tools that make a private key write it. It is the same list for a file and for a value in one. */
const PRIVATE_KEYS = [
  /-{4,5} ?BEGIN [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)? ?-{4,5}/,
  /"privateKey"\s*:\s*"ed25519:/,
  /PuTTY-User-Key-File-\d/,
  /AGE-SECRET-KEY-1[0-9A-Z]{20}/,
];

/** Whether a text holds a private key. */
export const holdsPrivateKey = (text: string): boolean =>
  PRIVATE_KEYS.some((key) => key.test(text)) || (/"kty"\s*:/.test(text) && /"d"\s*:\s*"[\w-]{20}/.test(text));

/**
 * Whether the value of a variable looks like a key or a password. The floor in
 * length avoids short texts that look random, and the one in entropy avoids
 * ordinary values, such as addresses and names of modes.
 */
export function looksLikeSecret(value: string): boolean {
  return value.length >= 20 && entropy(value) >= 4;
}

/**
 * The same for an app, where it is only a note: addresses, paths and names of
 * several words are long, too, and many notes would hide the one that matters.
 * So a part without a break has to look random, or an address has a password.
 */
export const holdsSecret = (value: string): boolean =>
  /:\/\/[^/\s:@]*:[^/\s@]+@/.test(value) ||
  // Base64 as a whole: a slash in it is no break.
  (/^[A-Za-z0-9+/]{32,}={0,2}$/.test(value) && /\d/.test(value) && /[a-z]/.test(value) && looksLikeSecret(value)) ||
  value
    .split(/[^A-Za-z0-9+~]+/)
    .some(
      (part) =>
        looksLikeSecret(part) || (part.length >= 16 && /\d/.test(part) && /[a-z]/i.test(part) && entropy(part) >= 3.5)
    );

/** Shannon entropy for each character. */
function entropy(text: string): number {
  const counts = new Map<string, number>();
  for (const character of text) counts.set(character, (counts.get(character) ?? 0) + 1);
  let sum = 0;
  for (const count of counts.values()) {
    const part = count / text.length;
    sum -= part * Math.log2(part);
  }
  return sum;
}
