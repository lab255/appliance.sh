// Which distribution channel is this `appliance` process running from?
// Drives `appliance upgrade`'s instructions — print the fix for the
// channel the user actually has, instead of a generic wall of options.

export type UpgradeChannel = 'desktop' | 'source' | 'package' | 'standalone';

/**
 * Classify by executable path — dumb and honest:
 *  - `desktop`:    the Bun-compiled sidecar bundled inside the desktop
 *                  app (macOS `.app` bundle, or the Tauri install dir on
 *                  Windows). Upgrading the app upgrades this CLI.
 *  - `source`:     running under a `node`/`bun` interpreter, so from a
 *                  repo checkout: the npm package has no JS of its own.
 *  - `package`:    the compiled `appliance` that the install script of the
 *                  npm package put into `node_modules`.
 *  - `standalone`: a compiled `appliance` binary anywhere else (a
 *                  download, a manual copy).
 */
export function detectUpgradeChannel(execPath: string): UpgradeChannel {
  const p = execPath.replace(/\\/g, '/');
  if (/\.app\/Contents\//.test(p) || /\/(appliance(\s+desktop)?|Appliance)\/appliance(\.exe)?$/i.test(p)) {
    return 'desktop';
  }
  if (/\/(node|bun)(\.exe)?$/i.test(p)) return 'source';
  return /\/node_modules\//.test(p) ? 'package' : 'standalone';
}

const RELEASES = 'https://github.com/lab255/appliance.sh/releases/latest';

/** pnpm, and npm from version 12, run the install script that downloads the
 *  program only when they are told to. */
const PACKAGE_COMMANDS = [
  '  npm install -g --allow-scripts=@appliance.sh/cli @appliance.sh/cli@latest',
  '  or: pnpm add -g --allow-build=@appliance.sh/cli @appliance.sh/cli@latest',
];

/** What none of the ways above brings along. */
const REST = [
  'The VM engine comes with the desktop app. The app updates it when it starts the Sandbox.',
  'The server in the VM: `appliance vm update`.',
];

/** The instructions per channel, as printable lines. */
export function upgradeInstructions(channel: UpgradeChannel): string[] {
  const nothing = 'Nothing was updated: this command only says how.';
  switch (channel) {
    case 'desktop':
      return [
        `${nothing} This CLI is part of the Appliance desktop app and is updated with it:`,
        '  Open the app and accept the update that it offers, or install the latest one over it:',
        `  ${RELEASES}`,
        ...REST,
      ];
    case 'source':
      return [`${nothing} This CLI runs from its source:`, '  git pull && pnpm install && pnpm build', ...REST];
    case 'package':
      return [`${nothing} This CLI was installed as a package:`, ...PACKAGE_COMMANDS, ...REST];
    case 'standalone':
      return [
        `${nothing} This CLI is a single file. Replace it with the latest one:`,
        `  ${RELEASES}`,
        'Or install it as a package, and delete this file:',
        ...PACKAGE_COMMANDS,
        ...REST,
      ];
  }
}
