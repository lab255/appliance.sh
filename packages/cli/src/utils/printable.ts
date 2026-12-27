/** Line breaks, escape codes, and what turns the direction of the text around. */
// eslint-disable-next-line no-control-regex
const HIDDEN = /[\u0000-\u001f\u007f-\u009f\u061c\u200b-\u200f\u2028-\u202e\u2060-\u2069\ufeff]/g;

/**
 * For the terminal: text that someone else wrote, in a manifest or in a
 * catalogue. It shows what could otherwise hide a line, add one, or move the
 * cursor, as `\u{a}`.
 */
export const printable = (text: string): string =>
  text.replace(HIDDEN, (character) => `\\u{${character.codePointAt(0)!.toString(16)}}`);
