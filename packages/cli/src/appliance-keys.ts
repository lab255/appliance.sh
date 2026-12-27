import { Command } from 'commander';
import chalk from 'chalk';
import { readActiveLogin, type ActiveLogin } from './utils/credentials.js';
import { attachProfileOption } from './utils/profile-flag.js';
import { rotateKey, type RotatedKey } from './utils/rotate-key.js';

// `appliance keys` — lifecycle for the cluster's API credentials.
//
// Today this is `rotate`: re-mint the active profile's API key, swap it into
// ~/.appliance/profiles.json and revoke the old one, so a leaked key is
// neutralised by a single command. See utils/rotate-key.ts for the order.
//
// Desktop hand-off: the desktop never holds the authoritative copy of a
// CLI-managed (microVM) credential. Its `sync_microvm_cluster` step —
// which runs on every status poll — compares the profile's `keyId`
// against the `synced_key_id` it last copied into the Keychain. A
// rotation changes `keyId`, so the next poll detects the mismatch and
// refreshes the Keychain entry (service `sh.appliance.desktop`, account
// `cluster:<id>`) from profiles.json. No desktop action is required;
// the rotated key propagates automatically. See packages/desktop/
// src-tauri/src/lib.rs (sync_microvm_cluster + mirror_to_shared_profiles).

const program = new Command();

attachProfileOption(program);

program.description('manage the cluster API key lifecycle (rotate)');

program
  .command('rotate')
  .description("re-mint the active profile's API key and revoke the old one")
  .action(async () => {
    let login: ActiveLogin | null;
    try {
      login = readActiveLogin();
    } catch (err) {
      console.error(chalk.red((err as Error).message));
      process.exit(1);
    }
    if (!login) {
      console.error(chalk.red('Not logged in. Run `appliance login` to authenticate.'));
      console.error(chalk.dim('  (or pass --profile <name> to select a profile)'));
      process.exit(1);
    }

    const { name: profileName, profile, credentials } = login;
    console.log(`Rotating the API key for profile ${chalk.bold(profileName)} (${chalk.dim(credentials.apiUrl)}).`);
    // Never print the secret — only the id, which is safe to surface.
    console.log(chalk.dim(`  Current key: ${credentials.keyId}`));

    let rotated: RotatedKey;
    try {
      rotated = await rotateKey(login);
    } catch (err) {
      console.error(chalk.red(`Rotation failed: ${(err as Error).message}`));
      process.exit(1);
    }

    console.log();
    console.log(
      `${chalk.green('✓')} Rotated. Profile ${chalk.bold(profileName)} now uses key ${chalk.bold(rotated.keyId)}.`
    );
    if (!rotated.oldKeyProblem) console.log(chalk.dim('  The previous key has been revoked server-side.'));
    else console.log(chalk.yellow(rotated.oldKeyProblem.replace(/^/gm, '  ')));
    if (rotated.oldKeyProblem && rotated.isAdmin) process.exitCode = 1;
    if (profile.managed !== 'cli') {
      if (rotated.credentialWriteFailed) {
        // Desktop-managed on macOS, but the canonical Keychain write failed
        // (the new key is only in profiles.json). The desktop reads the
        // Keychain, so it would keep using the old, server-revoked key with
        // no automatic recovery — say so instead of promising auto-pickup.
        console.log(
          chalk.yellow(
            '  Saved to profiles.json, but couldn’t update the macOS Keychain (access may have been denied). ' +
              'The desktop app may keep using the old key until you re-authenticate the cluster there ' +
              'or re-run `appliance keys rotate`.'
          )
        );
      } else {
        console.log(
          chalk.dim(
            '  The desktop app picks up the rotated key automatically on its next cluster sync ' + '(no action needed).'
          )
        );
      }
    }
  });

program.parse(process.argv);
