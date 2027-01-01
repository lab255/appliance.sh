/** Whether a text holds a private key, as the tools that make one write it. */
export const holdsPrivateKey = (text: string): boolean =>
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----|"privateKey"\s*:\s*"ed25519:/.test(text);

/**
 * Whether the value of a variable looks like a key or a password. The floor in
 * length avoids short texts that look random, and the one in entropy avoids
 * ordinary values, such as addresses and names of modes.
 */
export function looksLikeSecret(value: string): boolean {
  return value.length >= 20 && entropy(value) >= 4;
}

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
