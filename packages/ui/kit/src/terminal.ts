// The terminal's colours, for xterm.js. @able.online/design has none: these are
// the kit's status text colours, and a magenta to go with them.

/** For `new Terminal({ theme })`. */
export const terminalTheme = {
  background: '#0A0A0A',
  foreground: '#EDEDED',
  // A background, for status bars and selections. As text it is lifted: see below.
  black: '#3D3D3D',
  red: '#FF9998',
  green: '#78E29F',
  yellow: '#F8D177',
  blue: '#7BBAFD',
  magenta: '#D7A6F5',
  cyan: '#71E0F4',
  white: '#C4C4C3',
  brightBlack: '#8A8A8A',
  brightRed: '#FFB4B3',
  brightGreen: '#A5EEC0',
  brightYellow: '#FBE2A6',
  brightBlue: '#A9D2FE',
  brightMagenta: '#E6C7FA',
  brightCyan: '#A6ECF8',
  brightWhite: '#F8F8F8',
} as const;

/** For `new Terminal({ minimumContrastRatio })`: xterm lightens text that has less. */
export const terminalMinimumContrastRatio = 4.5;
