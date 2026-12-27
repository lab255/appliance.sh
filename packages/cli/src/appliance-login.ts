import { Command } from 'commander';
import { input, select } from '@inquirer/prompts';
import { apiServerUrlForHostPort } from '@appliance.sh/helper';
import { logInWithBootstrapToken, logInWithExistingKey, logInWithKeyFile } from './utils/login.js';
import { attachProfileOption } from './utils/profile-flag.js';
import { DEFAULT_PROFILE_NAME } from './utils/profile-store.js';
import { readVmPorts } from './utils/microvm-up.js';
import chalk from 'chalk';

const program = new Command();

attachProfileOption(program);
program.option(
  '--key-file <path>',
  'save a new key that Appliance kept in this file, and delete the file (needs --profile)'
);

program.action(async () => {
  const opts = program.opts<{ profile?: string; keyFile?: string }>();
  if (opts.keyFile !== undefined) {
    try {
      // Without the name, the login of another server could be replaced.
      if (!opts.profile) throw new Error('Add the profile to save this key to: --profile <name>');
      await logInWithKeyFile(opts.keyFile, opts.profile);
    } catch (err) {
      console.error(chalk.red((err as Error).message));
      process.exit(1);
    }
    return;
  }
  const profileName = opts.profile ?? process.env.APPLIANCE_PROFILE ?? DEFAULT_PROFILE_NAME;
  console.log(
    chalk.dim('For local development you don’t need to log in — `appliance init` sets everything up automatically.')
  );
  const apiUrl = await input({
    message: 'API URL:',
    // Default to where the local runtime's api-server actually answers
    // (the in-VM ingress route), read from the default VM's spec.
    default: apiServerUrlForHostPort(readVmPorts().hostPort),
  });

  const method = await select({
    message: 'Authentication method:',
    choices: [
      {
        name: 'Bootstrap (create new API key)',
        value: 'bootstrap',
        description: 'First-time setup: exchange the server’s one-time bootstrap token for a new API key.',
      },
      {
        name: 'Existing API key',
        value: 'existing',
        description: 'Paste a key you already have (ak_… id and sk_… secret).',
      },
    ],
  });

  try {
    if (method === 'bootstrap') await logInWithBootstrapToken(apiUrl, profileName);
    else await logInWithExistingKey(apiUrl, profileName);
  } catch (err) {
    console.error(chalk.red((err as Error).message));
    process.exit(1);
  }
});

program.parse(process.argv);
