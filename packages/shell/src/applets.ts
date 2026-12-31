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
export const appletOf = (place: string): Applet | null => {
  if (place === SETTINGS || place === PLUGINS) return null;
  // A plugin's page says where it belongs.
  if (place.startsWith('ext:')) return place.split(':')[1] as Applet;
  const catalogue = [BROWSE, INSTALLED, BUILD].includes(place) || place.startsWith(PLAYER) || place.startsWith(ABOUT);
  return catalogue ? 'catalogue' : 'workspace';
};

export const NEW = 'new';
export const AGENTS_PAGE = 'agents';
export const PROJECT = 'appliance:';

/** Where the person was when Appliance was last open: the half, and the place in each. */
export interface Last {
  half?: Applet;
  catalogue?: string;
  workspace?: string;
}
/** An app or a project, to be looked for in what there is. */
const NAMED = /^(app|appliance):[a-z0-9][a-z0-9._-]{0,199}$/i;
/** What to keep of this place, or null for one that Appliance does not open at. Of an app it is the page about it: opening Appliance starts none. */
export function lastOf(place: string): string | null {
  const to = place.startsWith(PLAYER) ? ABOUT + place.slice(PLAYER.length) : place;
  return [BROWSE, INSTALLED, NEW, AGENTS_PAGE].includes(to) || NAMED.test(to) ? to : null;
}
/** What is opened if what was kept says nothing that is known here. */
export const HOME: Last = { half: 'catalogue' };
/** Read what was kept. If any of it is no such place, none of it counts. */
export function parseLast(json: string): Last {
  const from = JSON.parse(json) as Record<keyof Last, unknown> | null;
  if (typeof from !== 'object' || !from || Array.isArray(from)) return HOME;
  const isHalf = [undefined, 'catalogue', 'workspace'].includes(from.half as string | undefined);
  const { half, catalogue, workspace } = from as Last;
  const isPlace = (place: unknown, its: Applet) =>
    place === undefined || (typeof place === 'string' && lastOf(place) === place && appletOf(place) === its);
  if (!isHalf || !isPlace(catalogue, 'catalogue') || !isPlace(workspace, 'workspace')) return HOME;
  return { ...(half && { half }), ...(catalogue && { catalogue }), ...(workspace && { workspace }) };
}
