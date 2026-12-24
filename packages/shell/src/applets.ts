/**
 * Appliance's two halves. The Catalogue is for getting and using appliances,
 * and everyone has it. The Workspace is for building them, and is there for
 * those who ask for it.
 */

export type Applet = 'catalogue' | 'workspace';
export const TITLES: Record<Applet, string> = { catalogue: 'Catalogue', workspace: 'Workspace' };

export interface Prefs {
  /** Build appliances too, not only use them. */
  workspace: boolean;
  /** Both in one window, or a window each. */
  together: boolean;
}

export const PREFS: Prefs = { workspace: false, together: true };

/** Read saved choices. `builds`: what to take the Workspace for when nothing was chosen. */
export function parsePrefs(json: string | null, builds = false): Prefs {
  const from = (json === null ? null : JSON.parse(json)) as Partial<Prefs> | null;
  return {
    workspace: typeof from?.workspace === 'boolean' ? from.workspace : builds,
    together: typeof from?.together === 'boolean' ? from.together : PREFS.together,
  };
}

/** The windows to open for them, each with the one applet it is for, or null for both. */
export const windowsFor = ({ workspace, together }: Prefs): (Applet | null)[] =>
  workspace && !together ? ['catalogue', 'workspace'] : [null];

/** The pages of the Catalogue. All others are the Workspace's, but for `settings` and `plugins`, which are in both. */
export const BROWSE = 'browse';
export const INSTALLED = 'installed';
export const BUILD = 'build';
export const SETTINGS = 'settings';
export const PLUGINS = 'plugins';
export const PLAYER = 'open:';
export const appletOf = (place: string): Applet | null => {
  if (place === SETTINGS || place === PLUGINS) return null;
  // A plugin's page says where it belongs.
  if (place.startsWith('ext:')) return place.split(':')[1] as Applet;
  const catalogue = [BROWSE, INSTALLED, BUILD].includes(place) || place.startsWith(PLAYER);
  return catalogue ? 'catalogue' : 'workspace';
};
