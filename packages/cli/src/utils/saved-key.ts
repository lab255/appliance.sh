import { createApplianceClient } from '@appliance.sh/sdk';
import { resolveProfileSecret } from './credential-store.js';
import type { Profile } from './profile-store.js';

/** Whether the server still accepts the key saved for this profile, wherever this system keeps it. */
export async function savedKeyWorks(name: string, profile: Profile): Promise<boolean> {
  const result = await createApplianceClient({
    baseUrl: profile.apiUrl,
    credentials: resolveProfileSecret(name, profile),
    product: 'cli',
  }).whoami();
  return result.success;
}
