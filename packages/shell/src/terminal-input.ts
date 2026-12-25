/** What a program in a terminal reads for what the user does in the grid (`CellInput`). */

import type { CellInput, CellPointer, Key, Modifiers } from 'aluminium/wire.js';

/** The xterm mode that says which mouse reports a program wants, or 0. */
export type Mouse = 0 | 9 | 1000 | 1002 | 1003;

/** The modes that say how input is encoded, as they are at the start. */
export const inputModes = () => ({
  appCursor: false,
  bracketed: false,
  focusReports: false,
  mouse: 0 as Mouse,
  sgrMouse: false,
});
type InputModes = ReturnType<typeof inputModes>;

/** The bits of the wire's `Modifiers`. */
const SHIFT = 1;
const CONTROL = 2;
const ALT = 4;
const META = 8;

/** What the program reads for `input` in a grid of that size; '' for nothing. */
export function encode(input: CellInput, modes: InputModes, columns: number, rows: number): string {
  if ('Text' in input) return input.Text;
  if ('Paste' in input) return paste(input.Paste, modes);
  if ('Key' in input) return pressed(input.Key.key, input.Key.modifiers, modes);
  if ('Pointer' in input) return pointer(input.Pointer, modes, columns, rows);
  if (modes.focusReports) return input.Focus ? '\x1b[I' : '\x1b[O';
  return '';
}

/**
 * Pasted text: line ends as Return, and no other control characters but
 * tabs, so what was copied cannot end the bracket or press a key.
 */
function paste(text: string, { bracketed }: InputModes): string {
  // eslint-disable-next-line no-control-regex
  const clean = text.replace(/\r?\n/g, '\r').replace(/[\0-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f]/g, '');
  if (!clean) return '';
  return bracketed ? `\x1b[200~${clean}\x1b[201~` : clean;
}

function pressed(key: Key, modifiers: Modifiers, { appCursor }: InputModes): string {
  const shift = (modifiers & SHIFT) !== 0;
  const control = (modifiers & CONTROL) !== 0;
  const escape = modifiers & (ALT | META) ? '\x1b' : '';
  /** xterm's modifier parameter. */
  const m = 1 + (modifiers & SHIFT) + (modifiers & ALT ? 2 : 0) + (control ? 4 : 0) + (modifiers & META ? 8 : 0);
  const letter = (c: string) => (m > 1 ? `\x1b[1;${m}${c}` : `\x1b${appCursor ? 'O' : '['}${c}`);
  const tilde = (n: number) => (m > 1 ? `\x1b[${n};${m}~` : `\x1b[${n}~`);
  if (typeof key === 'object') {
    if ('F' in key) {
      if (key.F >= 1 && key.F <= 4) {
        const c = 'PQRS'[key.F - 1];
        return m > 1 ? `\x1b[1;${m}${c}` : `\x1bO${c}`;
      }
      const n = [15, 17, 18, 19, 20, 21, 23, 24][key.F - 5];
      return n ? tilde(n) : '';
    }
    return escape + (control ? controlled(key.Character) : key.Character);
  }
  switch (key) {
    case 'Enter':
      return `${escape}\r`;
    case 'Tab':
      return shift ? '\x1b[Z' : `${escape}\t`;
    case 'Space':
      return escape + (control ? '\0' : ' ');
    case 'Escape':
      return `${escape}\x1b`;
    case 'Backspace':
      return escape + (control ? '\b' : '\x7f');
    case 'Insert':
      return tilde(2);
    case 'Delete':
      return tilde(3);
    case 'PageUp':
      return tilde(5);
    case 'PageDown':
      return tilde(6);
    case 'ArrowUp':
      return letter('A');
    case 'ArrowDown':
      return letter('B');
    case 'ArrowRight':
      return letter('C');
    case 'ArrowLeft':
      return letter('D');
    case 'Home':
      return letter('H');
    case 'End':
      return letter('F');
    default:
      return '';
  }
}

function pointer(
  { action, row, column, modifiers }: CellPointer,
  { mouse, sgrMouse }: InputModes,
  columns: number,
  rows: number
): string {
  if (!mouse) return '';
  const moved = 'Move' in action;
  const released = 'Release' in action;
  const button = moved ? action.Move.held : released ? action.Release : action.Press;
  if (moved && (mouse < 1002 || (mouse === 1002 && !button))) return '';
  if (released && mouse === 9) return '';
  let code = button ? ['Primary', 'Middle', 'Secondary'].indexOf(button) : 3;
  if (moved) code += 32;
  if (mouse !== 9) {
    code += (modifiers & SHIFT ? 4 : 0) + (modifiers & (ALT | META) ? 8 : 0) + (modifiers & CONTROL ? 16 : 0);
  }
  const x = Math.max(0, Math.min(column, columns - 1)) + 1;
  const y = Math.max(0, Math.min(row, rows - 1)) + 1;
  if (sgrMouse) return `\x1b[<${code};${x};${y}${released ? 'm' : 'M'}`;
  // The old form has one byte for each, and cannot say more than 94
  // without leaving ASCII.
  if (x > 94 || y > 94) return '';
  if (released) code |= 3;
  return `\x1b[M${String.fromCharCode(32 + code, 32 + x, 32 + y)}`;
}

/** The control character Ctrl makes of a key's character. */
function controlled(char: string): string {
  const upper = char.toUpperCase();
  if (upper >= '@' && upper <= '_') return String.fromCharCode(upper.charCodeAt(0) & 31);
  const digit = '2345678'.indexOf(char);
  if (digit >= 0) return '\0\x1b\x1c\x1d\x1e\x1f\x7f'[digit];
  if (char === ' ') return '\0';
  if (char === '/' || char === '-') return '\x1f';
  if (char === '?') return '\x7f';
  return char;
}
