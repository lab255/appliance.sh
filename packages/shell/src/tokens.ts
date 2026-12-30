/**
 * The colours and text of what Appliance draws itself, by role. Dark only
 * (DS v2, rule 4), and one set for each system, from Aluminium's own presets:
 * `theme/presets.rs` in its core, at the commit in scripts/aluminium.mjs.
 *
 * It holds the values because Aluminium takes token names from TypeScript only
 * on its own components. No other file here may have a colour or a text size of its own:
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
  /** The edge of a text field, which is all that shows where one is: 3:1 or more on every background. */
  fieldBorder: { system: 'tertiaryLabel' },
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

/**
 * Round what has the keyboard's focus: gray, as in the rest of Appliance, and
 * 3:1 or more on everything it is on. The native windows' own controls don't
 * take it: their system draws their ring.
 */
const FOCUS = '#a0a19f';

/** `macos_palette`, and `macos_high_contrast` where that has a value. */
const mac = {
  ...NATIVE,
  elevatedBackground: { system: 'controlBackground' },
  sidebarBackground: '#2a2a2a',
  // Ours: the system's tertiary label is 25%, which is 1.5:1.
  fieldBorder: '#8c8c8c',
  groupBackground: '#ffffff0d',
  fillHover: '#ffffff1f',
  fillPressed: '#ffffff26',
  fillDisabled: '#ffffff0d',
  // The preset's is the solid blue of a list's row. Ours is an icon button's, so it is `FillPressed`.
  selectedBackground: '#ffffff26',
  focusRing: FOCUS,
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

/**
 * Not every pair can be read. These are under 4.5:1 somewhere, and nothing here
 * draws them, so the test does not look at them:
 * - `secondaryLabel`, `mark` or `danger` on `fillHover`, `fillPressed` or
 *   `selectedBackground`, on a Mac or Linux. Text on a fill is `label`.
 * - A state's colour as text on its own `…Background` on a card: any on a Mac,
 *   `info` on Linux. That text is `label` too.
 */
export type Role = keyof typeof mac;
export type Palette = Readonly<Record<Role, Color>>;

/** `fluent_palette`. Its `fluent_high_contrast` is all system colours. */
const windows: Palette = {
  ...NATIVE,
  // The accent of a dark window is light here, with dark text on it. So a mark
  // is as blue as the main buttons and the checkboxes, which the link colour is not.
  mark: { system: 'accent' },
  onMark: { system: 'textOnAccent' },
  // The preset's #2c2c2c does not follow a contrast theme; this is #2b2b2b and does.
  elevatedBackground: { system: 'controlBackground' },
  sidebarBackground: { system: 'windowBackground' },
  groupBackground: '#ffffff0d',
  fillHover: '#ffffff0f',
  fillPressed: '#ffffff0a',
  fillDisabled: '#ffffff0b',
  selectedBackground: '#ffffff0f',
  focusRing: FOCUS,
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
  focusRing: FOCUS,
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
    // The Mac's own is 25%, which is 2:1 on a card. What a page draws can be better.
    tertiaryLabel: '#ffffff6b',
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

/** What changes in them when more contrast is asked for. On Windows that is a contrast theme, here its default. */
export const MORE_CONTRAST: Readonly<Record<System, Partial<Natives>>> = {
  mac: {
    label: '#ffffff',
    secondaryLabel: '#ffffffcc',
    tertiaryLabel: '#ffffff99',
    placeholderText: '#ffffff99',
    separator: '#ffffff4d',
    link: '#66b2ff',
  },
  windows: {
    secondaryLabel: '#a6a6a6',
    tertiaryLabel: '#a6a6a6',
    placeholderText: '#a6a6a6',
    separator: '#a6a6a6',
    link: '#75e9fc',
    accent: '#8ee3f0',
    controlBackground: '#202020',
    selectedContentBackground: '#8ee3f0',
  },
  linux: { secondaryLabel: '#ffffffcc', separator: '#ffffff80' },
};

/** What the web version draws because a browser has no such control of the system's. Each state is one opaque colour. */
type WebRole =
  | 'button'
  | 'buttonHover'
  | 'buttonPressed'
  | 'buttonDisabled'
  | 'markHover'
  | 'markPressed'
  | 'dangerButton'
  | 'dangerButtonHover'
  | 'dangerButtonPressed'
  | 'questionBackground';

/**
 * The web version's own colours, over the palette. This is the one place that
 * makes it lighter or darker: a grey of the palette, `windowBackground` say,
 * can be given here too, and the test checks the text on it.
 */
export const WEB: Readonly<
  Record<System, Readonly<Record<WebRole, HexColor> & Partial<Record<Role | SystemColorName, HexColor>>>>
> = {
  mac: {
    button: '#4c4c4c',
    buttonHover: '#585858',
    buttonPressed: '#626262',
    buttonDisabled: '#3a3a3a',
    markHover: '#74b8ff',
    markPressed: '#8cc4ff',
    dangerButton: '#1e1e1e',
    dangerButtonHover: '#2b2b2b',
    dangerButtonPressed: '#333333',
    // `elevatedBackground` is as dark as the page is under the scrim.
    questionBackground: '#383838',
  },
  windows: {
    button: '#343434',
    buttonHover: '#3d3d3d',
    buttonPressed: '#2e2e2e',
    buttonDisabled: '#2a2a2a',
    markHover: '#80bdeb',
    markPressed: '#99cbf0',
    dangerButton: '#202020',
    dangerButtonHover: '#333333',
    dangerButtonPressed: '#262626',
    questionBackground: '#2b2b2b',
  },
  linux: {
    button: '#454545',
    buttonHover: '#525252',
    buttonPressed: '#5e5e5e',
    buttonDisabled: '#333333',
    markHover: '#8dbaf0',
    markPressed: '#9fc6f3',
    dangerButton: '#1e1e1e',
    dangerButtonHover: '#2b2b2b',
    dangerButtonPressed: '#333333',
    questionBackground: '#383838',
    // GNOME's next darker blue. White on its accent is 3.77:1, too little where there is text on it.
    selectedContentBackground: '#1c71d8',
  },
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
export const colors: Palette =
  typeof document === 'undefined' ? PALETTES[system] : { ...PALETTES[system], ...WEB[system] };
export const text = TEXT[system];

/** The least each system asks of what can be pressed, in points, each way. */
export const TARGETS: Record<System, number> = { mac: 20, windows: 32, linux: 34 };
export const target = TARGETS[system];

/** What a comment's mark is drawn with, where the system could be asked for it. */
export type Marks = Partial<Record<'mark' | 'onMark', HexColor>>;

/**
 * Every role as `--alu-<role>` on `where`, for what a browser draws: the web
 * version, which gives its `WEB` colours too, and marks in an app's page.
 */
export function cssRoles(where: string, on: System, own: Partial<Record<string, HexColor>> = {}): string {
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
      ...own,
    });
  const sizes = named(
    Object.fromEntries(Object.entries(TEXT[on]).map(([role, { size }]) => [`${role}Size`, `${size}px`]))
  );
  const more = palette({ ...REFERENCE[on], ...MORE_CONTRAST[on] });
  return `${where}{${palette(REFERENCE[on])}${sizes}}@media (prefers-contrast:more){${where}{${more}}}`;
}
