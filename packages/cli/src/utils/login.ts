import { input, password } from '@inquirer/prompts';
import { createApplianceClient } from '@appliance.sh/sdk';
import chalk from 'chalk';
import { saveCredentials } from './credentials.js';
import { checkKey, saveKeyFromFile, saveNewKey } from './new-key.js';

/** Exchange the one-time bootstrap token of a server for a key, and save that. */
export async function logInWithBootstrapToken(apiUrl: string, profileName: string): Promise<void> {
  const token = await password({ message: 'Bootstrap token:' });
  const keyName = await input({ message: 'API key name:', default: 'cli' });
  const make = async () => {
    const result = await createApplianceClient({ baseUrl: apiUrl, product: 'cli' }).bootstrap(token, keyName);
    if (!result.success) throw new Error(`Bootstrap failed: ${result.error.message}`);
    return result.data;
  };
  const { id } = await saveNewKey({ apiUrl, names: [profileName], makeActive: true }, make, ({ id: keyId, secret }) => {
    saveCredentials({ apiUrl, keyId, secret }, profileName);
    return [profileName];
  });
  console.log(chalk.green(`API key created: ${id}`));
  sayLoggedIn(profileName);
}

/** Ask for a key that the person has already, and save it. */
export async function logInWithExistingKey(apiUrl: string, profileName: string): Promise<void> {
  const id = await input({ message: 'API key ID (ak_...):' });
  const secret = await password({ message: 'API key secret (sk_...):' });
  await checkKey(apiUrl, { id, secret });
  saveCredentials({ apiUrl, keyId: id, secret }, profileName);
  sayLoggedIn(profileName);
}

/** Save a new key that could not be saved when it was made. */
export async function logInWithKeyFile(file: string, profileName: string): Promise<void> {
  await saveKeyFromFile(file, profileName, (credentials) => saveCredentials(credentials, profileName));
  sayLoggedIn(profileName);
}

const sayLoggedIn = (profileName: string) =>
  console.log(chalk.green(`Credentials saved to profile "${profileName}". You are now logged in.`));
