// Which distribution channel is this `appliance` process running from?
// Drives `appliance upgrade`'s instructions — print the fix for the
// channel the user actually has, instead of a generic wall of options.

export type UpgradeChannel = 'desktop' | 'source' | 'standalone';

/**
 * Classify by executable path — dumb and honest:
 *  - `desktop`:    the Bun-compiled sidecar bundled inside the desktop
 *                  app (macOS `.app` bundle, or the Tauri install dir on
 *                  Windows). Upgrading the app upgrades this CLI.
 *  - `source`:     running under a `node`/`bun` interpreter (a repo
 *                  checkout or npm install executing dist JS).
 *  - `standalone`: a compiled `appliance` binary anywhere else (npm
 *                  postinstall download, curl install, manual copy).
 */
export function detectUpgradeChannel(execPath: string): UpgradeChannel {
  const p = execPath.replace(/\\/g, '/');
  if (/\.app\/Contents\//.test(p) || /\/(appliance(\s+desktop)?|Appliance)\/appliance(\.exe)?$/i.test(p)) {
    return 'desktop';
  }
  if (/\/(node|bun)(\.exe)?$/i.test(p)) return 'source';
  return 'standalone';
}

/** pnpm, and npm from version 12, run the install script that downloads the
 *  program only when they are told to. */
const PACKAGE_COMMANDS = [
  '  npm install -g --allow-scripts=@appliance.sh/cli @appliance.sh/cli@latest',
  '  or: pnpm add -g --allow-build=@appliance.sh/cli @appliance.sh/cli@latest',
];

/** The instructions per channel, as printable lines. */
export function upgradeInstructions(channel: UpgradeChannel): string[] {
  switch (channel) {
    case 'desktop':
      return [
        'This CLI is bundled with the Appliance desktop app — it updates with the app:',
        '  1. Open the desktop app and accept the update prompt, or run the install script again.',
        '  2. Click "Update now" in the app, or run `appliance vm update`, to update the Dev Machine too.',
        '     https://github.com/lab255/appliance.sh/releases',
      ];
    case 'source':
      return [
        'This CLI runs from source / an npm install:',
        ...PACKAGE_COMMANDS,
        'From a repo checkout: git pull && pnpm install && pnpm build.',
      ];
    case 'standalone':
      return [
        'Installed with npm or pnpm:',
        ...PACKAGE_COMMANDS,
        'Installed with the install script or by hand on Linux:',
        '  curl -fsSL https://github.com/lab255/appliance.sh/releases/latest/download/install.sh | sh',
        'All downloads: https://github.com/lab255/appliance.sh/releases',
      ];
  }
}
