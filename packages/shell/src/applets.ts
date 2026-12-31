/**
 * Appliance's two halves. The Catalogue is for getting and using appliances,
 * and everyone has it. The Workspace is for building them, and is there for
 * those who ask for it.
 */

export type Applet = 'catalogue' | 'workspace';

/** The appliance that holds Appliance's own source, for changing it. */
export const SELF = 'appliance-desktop';

export interface Prefs {
  /** Build appliances too, not only use them. */
  workspace: boolean;
  /** Both in one window, or a window each. */
  together: boolean;
  /** Change Appliance itself, and use plugins with code. It counts only where people are asked: see `mayChange`. */
  changes: boolean;
  /** The welcome was shown. */
  welcomed?: true;
  /** It was said once how to comment on Appliance itself. */
  hinted?: true;
  /** Use Appliance from a browser. Not there: it never was. From then on its port is held, also while it is `off`. */
  browser?: 'on' | 'off';
}

export const PREFS: Prefs = { workspace: false, together: true, changes: false };

/**
 * Whether people can change Appliance itself, and use plugins that have code.
 * `asked`: only once they turned it on in Settings. Both run as part of
 * Appliance, with all their access to this computer.
 */
export type Changeable = 'always' | 'asked' | 'never';

export const mayChange = (changeable: Changeable, { changes }: Prefs): boolean =>
  changeable === 'always' || (changeable === 'asked' && changes);

/** Read saved choices. `builds`: what to take the Workspace for when nothing was chosen. */
export function parsePrefs(json: string | null, builds = false): Prefs {
  const from = (json === null ? null : JSON.parse(json)) as Partial<Prefs> | null;
  return {
    workspace: typeof from?.workspace === 'boolean' ? from.workspace : builds,
    together: typeof from?.together === 'boolean' ? from.together : PREFS.together,
    changes: from?.changes === true,
    ...(from?.welcomed === true ? { welcomed: true } : {}),
    ...(from?.hinted === true ? { hinted: true } : {}),
    ...(from?.browser === 'on' || from?.browser === 'off' ? { browser: from.browser } : {}),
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
/** The page about an app. */
export const ABOUT = 'app:';
/** The app that this place is about, by its id. */
export const appOf = (place: string): string | null =>
  [PLAYER, ABOUT].flatMap((kind) => (place.startsWith(kind) ? [place.slice(kind.length)] : []))[0] ?? null;
export const appletOf = (place: string): Applet | null => {
  if (place === SETTINGS || place === PLUGINS) return null;
  // A plugin's page says where it belongs.
  if (place.startsWith('ext:')) return place.split(':')[1] as Applet;
  const catalogue = [BROWSE, INSTALLED, BUILD].includes(place) || place.startsWith(PLAYER) || place.startsWith(ABOUT);
  return catalogue ? 'catalogue' : 'workspace';
};
