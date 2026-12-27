import { createApplianceClient, type AuthFailureCause } from '@appliance.sh/sdk';
import { resolveProfileSecret, savedCredentials } from './credential-store.js';
import type { Profile } from './profile-store.js';

/**
 * Whether the server still accepts the key saved for this profile, wherever this system keeps it.
 * Throws when the server did not say so either way: only a refused key may be replaced.
 */
export async function savedKeyWorks(name: string, profile: Profile): Promise<boolean> {
  if (savedCredentials(name, profile).some(({ key }) => !key)) {
    throw new Error(
      `The saved key of profile "${name}" is damaged, so it was not replaced. ` +
        `Log in again with \`appliance login --profile ${name}\`, or remove it with \`appliance profile remove ${name}\`.`
    );
  }
  const result = await createApplianceClient({
    baseUrl: profile.apiUrl,
    credentials: resolveProfileSecret(name, profile),
    product: 'cli',
  }).whoami();
  if (result.success) return true;
  if (isKeyRefusal(result.error)) return false;
  throw new Error(
    `Could not check the saved key of profile "${name}": ${result.error.message}\nIt was not replaced. Try again.`
  );
}

/** Whether the server says that it does not know the key, or that its secret is wrong. */
export function isKeyRefusal(error: Error): boolean {
  const body = /^HTTP 401: (.*)$/s.exec(error.message)?.[1];
  if (!body) return false;
  try {
    const refusals: (AuthFailureCause | undefined)[] = ['unknown_key', 'signature_mismatch'];
    return refusals.includes(JSON.parse(body)?.cause);
  } catch {
    return false;
  }
}
