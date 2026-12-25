/**
 * The colours and text of what Appliance draws itself, by role. Dark only
 * (DS v2, rule 4), and one set for each system, from Aluminium's own presets:
 * `theme/presets.rs` in its core, at the commit in scripts/aluminium.mjs.
 *
 * It holds the values because Aluminium takes token names from TypeScript only
 * on its icons. No other file here may have a colour or a text size of its own:
 * test/tokens.test.ts looks. A web page is built with this too, so it imports
 * nothing that runs.
 */

import type { Color, HexColor, SystemColorName } from 'aluminium';

export type System = 'mac' | 'windows' | 'linux';

/** From `navigator.platform`, as Aluminium's web backend does. Pages get it as text, so it uses nothing else. */
export const systemOf = (platform: string): System =>
  /mac|iphone|ipad/i.test(platform) ? 'mac' : /win/i.test(platform) ? 'windows' : 'linux';

/**
 * What the system itself decides, and changes with its contrast setting. A
 * preset's fixed values can't follow that setting from here, so below, where a
 * preset has two, it is the one for more contrast. `fillPressed` is the usual
 * one: the stronger is too light for the text on it.
 */
const NATIVE = {
  label: { system: 'label' },
  secondaryLabel: { system: 'secondaryLabel' },
  /** Only for what is turned off. */
  tertiaryLabel: { system: 'tertiaryLabel' },
  windowBackground: { system: 'windowBackground' },
  controlBackground: { system: 'controlBackground' },
  separator: { system: 'separator' },
  // The presets' own borders are fixed, and on Windows and Linux a card's all but disappears.
  border: { system: 'separator' },
  groupBorder: { system: 'separator' },
  /**
   * The accent in what we draw: comment marks, what is chosen, an icon button
   * that is on. It is the accent as text, which the link colour is, because
   * nothing small can be read on the accent as a fill: white on it is 3.65:1
   * on a Mac and 3.77:1 on Linux.
   */
  mark: { system: 'link' },
  onMark: { system: 'controlBackground' },
  /** No fill at all, for one that comes and goes. */
  clear: '#ffffff00',
} satisfies Record<string, Color>;

/** `macos_palette`, and `macos_high_contrast` where that has a value. */
const mac = {
  ...NATIVE,
  elevatedBackground: { system: 'controlBackground' },
  sidebarBackground: '#2a2a2a',
  groupBackground: '#ffffff0d',
  fillHover: '#ffffff1f',
  fillPressed: '#ffffff26',
  fillDisabled: '#ffffff0d',
  // The preset's is the solid blue of a list's row. Ours is an icon button's, so it is `FillPressed`.
  selectedBackground: '#ffffff26',
  focusRing: { system: 'accent' },
  success: '#30db5b',
  warning: '#ffb340',
  // Ours: the preset's #409cff and #ff6961 are 3.9:1 as text on a card.
  info: '#6cb4ff',
  danger: '#ff847c',
  successBackground: '#30d1582e',
  warningBackground: '#ff9f0a2e',
  infoBackground: '#0a84ff2e',
  dangerBackground: '#ff453a2e',
  scrim: '#00000066',
  shadow: '#00000066',
} satisfies Record<string, Color>;

export type Role = keyof typeof mac;
export type Palette = Readonly<Record<Role, Color>>;

/** `fluent_palette`. Its `fluent_high_contrast` is all system colours. */
const windows: Palette = {
  ...NATIVE,
  // The preset's #2c2c2c does not follow a contrast theme; this is #2b2b2b and does.
  elevatedBackground: { system: 'controlBackground' },
  sidebarBackground: { system: 'windowBackground' },
  groupBackground: '#ffffff0d',
  fillHover: '#ffffff0f',
  fillPressed: '#ffffff0a',
  fillDisabled: '#ffffff0b',
  selectedBackground: '#ffffff0f',
  // White, as in the preset, and the text's own colour in a contrast theme.
  focusRing: { system: 'label' },
  success: '#6ccb5f',
  warning: '#fce100',
  info: '#60cdff',
  danger: '#ff99a4',
  successBackground: '#393d1b',
  warningBackground: '#433519',
  infoBackground: '#ffffff08',
  dangerBackground: '#442726',
  scrim: '#0000004d',
  shadow: '#00000042',
};

/** `adwaita_palette`, and `adwaita_high_contrast` where that has a value. */
const linux: Palette = {
  ...NATIVE,
  elevatedBackground: '#383838',
  sidebarBackground: '#303030',
  groupBackground: '#ffffff14',
  fillHover: '#ffffff1f',
  fillPressed: '#ffffff29',
  fillDisabled: '#ffffff0d',
  selectedBackground: '#ffffff1a',
  focusRing: { system: 'accent' },
  success: '#8ff0a4',
  warning: '#f8e45c',
  info: '#78aeed',
  danger: '#ff7b63',
  successBackground: '#26a26933',
  warningBackground: '#cd930933',
  infoBackground: '#3584e433',
  dangerBackground: '#c01c2833',
  scrim: '#00000080',
  shadow: '#0000065c',
};

export const PALETTES: Readonly<Record<System, Palette>> = { mac, windows, linux };

type Natives = Readonly<Record<SystemColorName, HexColor>>;

/**
 * What each system's own colours are, for a web page, which can't ask for them,
 * and for the test. From `reference_system_color` in `theme/kit/contrast.rs`.
 */
export const REFERENCE: Readonly<Record<System, Natives>> = {
  mac: {
    label: '#ffffffd9',
    secondaryLabel: '#ffffff8c',
    tertiaryLabel: '#ffffff40',
    placeholderText: '#ffffff3f',
    link: '#419cff',
    accent: '#0a84ff',
    windowBackground: '#323232',
    controlBackground: '#1e1e1e',
    separator: '#ffffff1a',
    selectedContentBackground: '#0058d0',
    textOnAccent: '#ffffff',
    selectedContentText: '#ffffff',
  },
  windows: {
    label: '#ffffff',
    secondaryLabel: '#ffffffc5',
    tertiaryLabel: '#ffffff87',
    placeholderText: '#ffffffc5',
    link: '#99ebff',
    accent: '#66aee5',
    windowBackground: '#202020',
    controlBackground: '#2b2b2b',
    separator: '#ffffff29',
    selectedContentBackground: '#66aee5',
    textOnAccent: '#000000',
    selectedContentText: '#000000',
  },
  linux: {
    label: '#ffffff',
    secondaryLabel: '#ffffff8c',
    tertiaryLabel: '#ffffff80',
    placeholderText: '#ffffff80',
    link: '#78aeed',
    accent: '#3584e4',
    windowBackground: '#242424',
    controlBackground: '#1e1e1e',
    separator: '#ffffff26',
    selectedContentBackground: '#3584e4',
    textOnAccent: '#ffffff',
    selectedContentText: '#ffffff',
  },
};

/** What changes in them when more contrast is asked for. A browser on Windows puts in the theme's colours itself. */
export const MORE_CONTRAST: Readonly<Record<System, Partial<Natives>>> = {
  mac: {
    label: '#ffffff',
    secondaryLabel: '#ffffffcc',
    tertiaryLabel: '#ffffff99',
    placeholderText: '#ffffff99',
    separator: '#ffffff4d',
    link: '#66b2ff',
  },
  windows: {},
  linux: { secondaryLabel: '#ffffffcc', separator: '#ffffff80' },
};

/** A size in points, and a weight if it is not the regular one. */
export interface TextRole {
  size: number;
  weight?: number;
}
export type TextRoles = Readonly<Record<'title' | 'heading' | 'body' | 'caption' | 'mono', TextRole>>;

/**
 * `*_type_scale`: title is its `title1`, heading `headline`, caption
 * `footnote`. The Mac's title is bold and its heading semibold, which is the
 * design standard's choice. The scales have no mono: it is a point under body.
 */
export const TEXT: Readonly<Record<System, TextRoles>> = {
  mac: {
    title: { size: 22, weight: 700 },
    heading: { size: 13, weight: 600 },
    body: { size: 13 },
    caption: { size: 11 },
    mono: { size: 12 },
  },
  windows: {
    title: { size: 28, weight: 600 },
    heading: { size: 14, weight: 600 },
    body: { size: 14 },
    caption: { size: 12 },
    mono: { size: 13 },
  },
  // Adwaita's 20, 11, 9 and 10, made larger by 13/11 as Aluminium does: its body on GTK is 13.
  linux: {
    title: { size: 24, weight: 800 },
    heading: { size: 13, weight: 700 },
    body: { size: 13 },
    caption: { size: 11 },
    mono: { size: 12 },
  },
};

const system = systemOf(navigator.platform);
export const colors = PALETTES[system];
export const text = TEXT[system];

/** Every role as `--alu-<role>` on `where`, for what a browser draws: the web version, and marks in an app's page. */
export function cssRoles(where: string, on: System): string {
  const named = (all: Partial<Record<string, string>>) =>
    Object.entries(all)
      .map(([name, value]) => `--alu-${name.replace(/[A-Z]/g, (letter) => `-${letter.toLowerCase()}`)}:${value};`)
      .join('');
  const palette = (natives: Natives) =>
    named({
      ...natives,
      ...Object.fromEntries(
        Object.entries(PALETTES[on]).map(([role, color]) => [
          role,
          typeof color === 'string' ? color : natives[color.system],
        ])
      ),
    });
  const sizes = named(
    Object.fromEntries(Object.entries(TEXT[on]).map(([role, { size }]) => [`${role}Size`, `${size}px`]))
  );
  const more = palette({ ...REFERENCE[on], ...MORE_CONTRAST[on] });
  return `${where}{${palette(REFERENCE[on])}${sizes}}@media (prefers-contrast:more){${where}{${more}}}`;
}
