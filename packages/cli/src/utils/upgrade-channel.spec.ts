import { describe, it, expect } from 'vitest';
import { detectUpgradeChannel, upgradeInstructions } from './upgrade-channel';

describe('detectUpgradeChannel', () => {
  it('classifies the desktop-bundled sidecar (macOS .app bundle)', () => {
    expect(detectUpgradeChannel('/Applications/Appliance.app/Contents/Resources/binaries/appliance')).toBe('desktop');
    expect(detectUpgradeChannel('/Applications/Appliance.app/Contents/MacOS/appliance')).toBe('desktop');
  });

  it('classifies the desktop install dir on Windows', () => {
    expect(detectUpgradeChannel('C:\\Users\\me\\AppData\\Local\\Appliance\\appliance.exe')).toBe('desktop');
  });

  it('classifies interpreter-run source as source', () => {
    expect(detectUpgradeChannel('/usr/local/bin/node')).toBe('source');
    expect(detectUpgradeChannel('/opt/homebrew/bin/bun')).toBe('source');
    expect(detectUpgradeChannel('C:\\Program Files\\nodejs\\node.exe')).toBe('source');
  });

  it('classifies everything else as a standalone binary', () => {
    expect(detectUpgradeChannel('/usr/local/bin/appliance')).toBe('standalone');
  });

  it('classifies what the npm package downloaded', () => {
    expect(detectUpgradeChannel('/opt/homebrew/lib/node_modules/@appliance.sh/cli/bin/appliance-bin')).toBe('package');
    expect(detectUpgradeChannel('C:\\npm\\node_modules\\@appliance.sh\\cli\\bin\\appliance-bin.exe')).toBe('package');
  });
});

describe('upgradeInstructions', () => {
  it('prints instructions (not commands to run) for every channel', () => {
    for (const channel of ['desktop', 'source', 'package', 'standalone'] as const) {
      const said = upgradeInstructions(channel).join('\n');
      expect(said).toMatch(/^Nothing was updated/);
      // Neither of the two is updated with the CLI.
      expect(said).toContain('The VM engine comes with the desktop app');
      expect(said).toContain('`appliance vm update`');
      expect(said.includes('npm install -g')).toBe(channel === 'package' || channel === 'standalone');
    }
    // The desktop channel points at the app updater, not npm.
    expect(upgradeInstructions('desktop').join('\n')).toContain('desktop app');
  });
});
