/**
 * A small terminal emulator: what a program prints, turned into the edits a
 * cell grid takes (`CellEdit`), and what the user does in the grid
 * (`CellInput`), turned into what the program reads. It knows about no views
 * or hosts. Nothing shows it yet: Aluminium has no cell grid for TypeScript.
 *
 * It covers what shells, editors and full-screen programs use of xterm:
 * cursor movement, erasing, inserting and deleting, scrolling regions, the
 * alternate screen, colours and text styles, the line-drawing characters,
 * application cursor keys, bracketed paste, focus and mouse reports.
 *
 * **Output is untrusted.** Whatever a program prints, this file only ever
 * changes its own screen, its title and the modes that say how the user's
 * own input is encoded. No sequence is answered (a query gets nothing), so
 * output can never type into the program. The clipboard (OSC 52), links
 * (OSC 8), notifications, window operations and every string sequence but
 * the title are read past and dropped. Everything kept has a limit: the
 * screen, the history, a sequence's parameters, the title, and the marks on
 * one character.
 *
 * Time has none. Some output costs far more than plain text: a few bytes can
 * clear a whole screen, as in any terminal. Whoever connects a program has to
 * `write` in slices, stop when a time is up, and go on after the next frame.
 */

import type {
  Ansi,
  CellColor,
  CellCursor,
  CellEdit,
  CellInput,
  CellLine,
  CellStyle,
  CursorShape,
  Underline,
} from 'aluminium/wire.js';
import { cellWidths } from './cell-widths.ts';
import { encode, inputModes, type Mouse } from './terminal-input.ts';

// ---------------------------------------------------------------------------
// Cells. A row is a Uint32Array with three numbers a cell:
//   0  the character (bits 0-20) and the flags below; 0 is a blank
//   1  the text colour and most attributes
//   2  the background colour and the underline
// A colour is a tag (none, palette index, RGB) and 24 bits.

const CELL = 3;
const CODE = 0x1fffff;
const WIDE = 1 << 24; // takes this cell and the next
const TRAIL = 1 << 25; // the second half of a wide character
const MARKED = 1 << 26; // has combining marks: the character is a place in the row's `marked`

const INDEXED = 1 << 24;
const RGB = 2 << 24;
const COLOR = 0x3ffffff;

const BOLD = 1 << 26;
const DIM = 1 << 27;
const ITALIC = 1 << 28;
const INVERSE = 1 << 29;
const HIDDEN = 1 << 30;
const STRIKE = 0x80000000;
const UNDERLINE_SHIFT = 26;
/** By number in `CSI 4:n m`. The grid has no dotted (4) or dashed (5) one. */
const UNDERLINES: Underline[] = ['None', 'Single', 'Double', 'Curly', 'Single', 'Single'];

/** The largest screen, whatever the grid says. */
const MAX_SIDE = 2000;
/** A character of this many code units, with its combining marks, takes no more. */
const MAX_MARKED = 9;
/** The most parameters of one control sequence. */
const MAX_PARAMS = 32;
/** The most runs of one style the history keeps, however few its lines. */
const MAX_RUNS = 200_000;
/** The most cells in rows that wait to be painted. */
const MAX_WAITING = 3 << 20;
/** The most styles kept to be used again. */
const MAX_STYLES = 4096;
/** The longest title. */
const MAX_TITLE = 256;

const clamp = (n: number, low: number, high: number) => (n < low ? low : n > high ? high : n);

// ---------------------------------------------------------------------------
// Character widths, by the core's own table.

/** Widths of the characters below 0x10000, 1 unless set. */
let narrow: Uint8Array | null = null;
/** `[first, last, width]` above that, in order. */
const astral: [first: number, last: number, width: number][] = [];

function loadWidths(): Uint8Array {
  const table = new Uint8Array(0x10000).fill(1);
  for (const [text, width] of [
    [cellWidths.zero, 0],
    [cellWidths.wide, 2],
  ] as const) {
    for (const range of text.split(',')) {
      const [first, last] = range.split('-').map(Number);
      if (first < 0x10000) table.fill(width, first, last + 1);
      if (last >= 0x10000) astral.push([first, last, width]);
    }
  }
  astral.sort((a, b) => a[0] - b[0]);
  return table;
}

/** How many cells the grid gives a character: 0, 1 or 2. */
export function charWidth(code: number): number {
  narrow ??= loadWidths();
  if (code < 0x10000) return narrow[code];
  let low = 0;
  let high = astral.length;
  while (low < high) {
    const mid = (low + high) >> 1;
    if (astral[mid][1] < code) low = mid + 1;
    else high = mid;
  }
  return low < astral.length && astral[low][0] <= code ? astral[low][2] : 1;
}

/**
 * Zero-width characters that are dropped rather than kept on the character
 * before them. Joiners and variation selectors would change how many cells
 * the grid gives the character, which the program counted without them; the
 * others are invisible or reorder text.
 */
const dropped = (code: number) =>
  code === 0xad ||
  code === 0x61c ||
  code === 0x180e ||
  (code >= 0x200b && code <= 0x200f) ||
  (code >= 0x2028 && code <= 0x202e) ||
  (code >= 0x2060 && code <= 0x206f) ||
  (code >= 0xfe00 && code <= 0xfe0f) ||
  code === 0xfeff ||
  code >= 0xe0000;

/**
 * Characters the grid gives a cell that are no mark to see, and that end a
 * line or hide text where they are read or copied. They show as a blank.
 */
const unseen = (code: number) => code === 0x2028 || code === 0x2029 || (code >= 0xfff9 && code <= 0xfffb);

/**
 * Characters the grid never joins with their neighbours, so a run of them
 * can be written at once. Any other is written on its own, in its own
 * column: the grid gives an emoji and its skin tone two cells together,
 * where a program counted four.
 */
const plain = (code: number) =>
  code < 0x300 ||
  (code >= 0x370 && code < 0x530) ||
  (code >= 0x2010 && code < 0xa000) ||
  (code >= 0xac00 && code < 0xd7a4);

/** The line-drawing set (`ESC ( 0`), from `_` to `~`. */
const LINES = ' ◆▒␉␌␍␊°±␤␋┘┐┌└┼⎺⎻─⎼⎽├┤┴┬│≤≥π≠£·';

// ---------------------------------------------------------------------------
// Rows.

/** Told of each run: its columns, its text and its style. */
type EachRun = (first: number, end: number, text: string, a: number, b: number) => void;

class Row {
  cells: Uint32Array;
  /** Characters with their marks. Cells say which, so they move and go with their cells. */
  private marked: string[] = [];
  /** The text goes on in the next row. */
  wrapped = false;
  /** `wrapped` as the grid has it. */
  sentWrapped = false;
  /** The columns changed since they were painted (none when empty). */
  low = Infinity;
  high = 0;

  constructor(columns: number) {
    this.cells = new Uint32Array(columns * CELL);
  }

  get columns(): number {
    return this.cells.length / CELL;
  }

  touch(low: number, high: number): void {
    if (low < this.low) this.low = low;
    if (high > this.high) this.high = high;
  }

  /** Blank it all, in the background `bg`, for use as another line. */
  reset(bg: number): void {
    this.cells.fill(0);
    if (bg) for (let i = 2; i < this.cells.length; i += CELL) this.cells[i] = bg;
    if (this.marked.length) this.marked = [];
    this.wrapped = false;
    this.low = 0;
    this.high = this.columns;
  }

  widen(columns: number): void {
    if (columns <= this.columns) return;
    const cells = new Uint32Array(columns * CELL);
    cells.set(this.cells);
    this.cells = cells;
  }

  /** Blank the columns `low..high`, and the other half of a character cut. */
  erase(low: number, high: number, bg: number): void {
    this.split(low);
    this.split(high);
    this.blank(low, high, bg);
  }

  private blank(low: number, high: number, bg: number): void {
    const { cells } = this;
    cells.fill(0, low * CELL, high * CELL);
    if (bg) for (let x = low; x < high; x++) cells[x * CELL + 2] = bg;
    this.touch(low, high);
  }

  /** Blank a wide character whose halves are on either side of `x`. */
  split(x: number): void {
    const { cells } = this;
    if (x <= 0 || x >= this.columns || !(cells[x * CELL] & TRAIL)) return;
    cells[x * CELL] = 0;
    cells[(x - 1) * CELL] = 0;
    this.touch(x - 1, x + 1);
  }

  /** Move the cells from `x` on by `by` (left if negative), up to `end`. */
  shift(x: number, by: number, end: number, bg: number): void {
    this.split(x);
    const { cells } = this;
    if (by > 0) {
      this.split(end - by);
      cells.copyWithin((x + by) * CELL, x * CELL, (end - by) * CELL);
    } else {
      this.split(x - by);
      cells.copyWithin(x * CELL, (x - by) * CELL, end * CELL);
    }
    this.touch(x, end);
    // What is still there was copied: nothing beside it is cut in half.
    if (by > 0) this.blank(x, x + by, bg);
    else this.blank(end + by, end, bg);
  }

  /** The character in a cell, with its marks. */
  private text(cell: number): string {
    return cell & MARKED ? this.marked[cell & CODE] : String.fromCodePoint(cell & CODE);
  }

  /** Put a combining mark on the character at `x`, if there is one. */
  mark(x: number, mark: string): void {
    const { cells } = this;
    const cell = cells[x * CELL];
    if (cell === 0) return;
    const text = this.text(cell);
    if (text.length >= MAX_MARKED) return;
    if (cell & MARKED) this.marked[cell & CODE] = text + mark;
    else {
      // Many may be of characters that are gone: keep those that are not.
      if (this.marked.length >= 2 * this.columns) {
        const { marked } = this;
        this.marked = [];
        for (let i = 0; i < cells.length; i += CELL) {
          if (cells[i] & MARKED) cells[i] = (cells[i] & ~CODE) | (this.marked.push(marked[cells[i] & CODE]) - 1);
        }
      }
      cells[x * CELL] = (cell & ~CODE) | MARKED | (this.marked.push(text + mark) - 1);
    }
    this.touch(x, x + (cell & WIDE ? 2 : 1));
  }

  /**
   * The columns `low..high` as runs to write: `each(first, end, text, a, b)`,
   * with an empty text for blanks in the default style.
   */
  runs(low: number, high: number, each: EachRun): void {
    const { cells } = this;
    let x = low;
    while (x < high) {
      const a = cells[x * CELL + 1];
      const b = cells[x * CELL + 2];
      const start = x;
      let n = 0;
      // After the last character that is not a blank.
      let used = 0;
      let end = x;
      let alone = 0;
      for (; x < high && cells[x * CELL + 1] === a && cells[x * CELL + 2] === b; x++) {
        const code = cells[x * CELL];
        if (code & TRAIL) continue;
        const char = code & CODE;
        if (code & MARKED || !plain(char)) {
          // By itself: end the run before it, or be the run.
          if (x === start) alone = code & WIDE ? 2 : 1;
          break;
        }
        if (char <= 0x20) {
          units[n++] = 0x20;
          continue;
        }
        units[n++] = char;
        used = n;
        end = code & WIDE ? x + 2 : x + 1;
      }
      if (alone) {
        each(x, x + alone, this.text(cells[x * CELL]), a, b);
        x += alone;
      } else if (a === 0 && b === 0) {
        if (used > 0) each(start, end, string(used), a, b);
        if (end < x) each(end, x, '', a, b);
      } else {
        each(start, x, string(n), a, b);
      }
    }
  }
}

/** Where `runs` gathers text: plain characters are one code unit each. */
const units = new Uint16Array(MAX_SIDE);
const string = (n: number) => Reflect.apply(String.fromCharCode, null, units.subarray(0, n)) as string;

// ---------------------------------------------------------------------------
// Styles and colours on the wire.

const ANSI: Ansi[] = [
  'Black',
  'Red',
  'Green',
  'Yellow',
  'Blue',
  'Magenta',
  'Cyan',
  'White',
  'BrightBlack',
  'BrightRed',
  'BrightGreen',
  'BrightYellow',
  'BrightBlue',
  'BrightMagenta',
  'BrightCyan',
  'BrightWhite',
];

function wireCellColor(bits: number): CellColor {
  const value = bits & 0xffffff;
  if (bits & INDEXED) return value < 16 ? { Ansi: ANSI[value] } : { Indexed: value };
  if (bits & RGB) return { Rgba: { r: value >> 16, g: (value >> 8) & 255, b: value & 255, a: 255 } };
  return 'Default';
}

const wireStyle = (a: number, b: number): CellStyle => ({
  foreground: wireCellColor(a & COLOR),
  background: wireCellColor(b & COLOR),
  bold: (a & BOLD) !== 0,
  dim: (a & DIM) !== 0,
  italic: (a & ITALIC) !== 0,
  underline: UNDERLINES[b >>> UNDERLINE_SHIFT],
  strikethrough: (a & STRIKE) !== 0,
  inverse: (a & INVERSE) !== 0,
  hidden: (a & HIDDEN) !== 0,
});

/** The style of plain text. */
const PLAIN = Object.freeze(wireStyle(0, 0));

// ---------------------------------------------------------------------------
// The emulator.

/** Where in a sequence the output is. */
type State =
  | 'ground'
  | 'escape'
  | 'escapeMore' // after an intermediate byte: one more ends it
  | 'csi'
  | 'osc'
  | 'string' // DCS, SOS, PM, APC: read past
  | 'stringEscape'; // ESC inside an OSC or a string

/** A number of a control sequence, or -1 for none. `sub`: it came after a colon. */
interface Param {
  value: number;
  sub: boolean;
}

/** What `ESC 7` keeps. */
interface Saved {
  x: number;
  y: number;
  a: number;
  b: number;
  origin: boolean;
  charset: 0 | 1;
  lines: [boolean, boolean];
}

/** The main or the alternate screen, with a cursor of its own to go back to. */
interface Screen {
  rows: Row[];
  saved: Saved | null;
}

/** The modes a program sets, as they are at the start. */
const modes = () => ({
  insert: false,
  origin: false,
  wrap: true,
  visible: true,
  shape: 'Block' as CursorShape,
  blink: true,
  /** Which of the two character sets draw lines, and the one in use. */
  lines: [false, false] as [boolean, boolean],
  charset: 0 as 0 | 1,
});

/** What a row the grid shows holds: nothing, or something not known. */
const BLANK: unique symbol = Symbol('blank');
const UNKNOWN: unique symbol = Symbol('unknown');
type Shown = Row | typeof BLANK | typeof UNKNOWN;

/** The screen and history that a program's output makes. */
export class Emulator {
  private columns: number;
  private height: number;
  /** The most lines the history keeps. */
  private readonly limit: number;
  /** The history, oldest first, from `from` on. What is before it is dropped. */
  private history: (CellLine | null)[] = [];
  private from = 0;
  /** How many runs it has. */
  private runs = 0;
  /** Rows that left the screen and are not in the history yet, from `leftFrom` on. */
  private left: (Row | null)[] = [];
  private leftFrom = 0;
  /** The cells they keep: a row stays as wide as it ever was. */
  private waiting = 0;
  /** Some were dropped before they were painted. */
  private skipped = false;
  /** Rows to use again. */
  private spare: Row[] = [];
  private name = '';
  private readonly styles = new Map<number, Map<number, CellStyle>>();
  private styled = 0;

  /** What the grid shows, by row. */
  private shown: Shown[];
  private sentCursor = '';
  private sentTitle: string | null = '';
  /** The next frame replaces the grid's history with this one. */
  private stale = false;
  private late = false;
  /** The next frame shows old text again: screen readers skip it. */
  private quiet = false;

  private main: Screen;
  /** Null until it is used. */
  private alternate: Screen | null = null;
  /** The one of them in use. */
  private screen: Screen;

  // The sequence being read.
  private state: State = 'ground';
  private params: Param[] = [];
  /** Its private marker or intermediate byte: 0 for none, -1 for one that means nothing here. */
  private marker = 0;
  private osc = '';
  private wasOsc = false;
  /** A surrogate whose other half has not come. */
  private high = 0;

  // The cursor and its pen, as in a cell.
  private x = 0;
  private y = 0;
  private a = 0;
  private b = 0;
  /** The scrolling region. */
  private top = 0;
  private bottom: number;
  private modes = modes();
  private input = inputModes();
  /** The character printed just before, or 0. */
  private last = 0;

  /** A screen of `columns` by `rows` (2,000 at most) and `history` lines, as many as the grid keeps. */
  constructor(columns: number, rows: number, history = 10000) {
    this.columns = clamp(columns, 1, MAX_SIDE);
    this.height = clamp(rows, 1, MAX_SIDE);
    this.bottom = this.height - 1;
    this.limit = history;
    this.shown = new Array<Shown>(this.height).fill(UNKNOWN);
    this.main = this.blankScreen();
    this.screen = this.main;
  }

  /** The title the program set, without controls, or `''`. */
  get title(): string {
    return this.name;
  }

  /** The program wants the mouse: 0 for no, or the xterm mode that says which reports. */
  get mouse(): Mouse {
    return this.input.mouse;
  }

  /**
   * The grid's history is not this one: more scrolled past than one frame
   * shows, the size changed, or old lines were dropped to save memory. Call `catchUp` when output has been quiet
   * for a moment.
   */
  get behind(): boolean {
    return this.late;
  }

  private get rows(): Row[] {
    return this.screen.rows;
  }

  private blankScreen(): Screen {
    return { rows: Array.from({ length: this.height }, () => new Row(this.columns)), saved: null };
  }

  /** Modes, cursor and pen as at the start. */
  private reset(): void {
    this.x = 0;
    this.y = 0;
    this.a = 0;
    this.b = 0;
    this.top = 0;
    this.bottom = this.height - 1;
    this.last = 0;
    this.screen.saved = null;
    this.modes = modes();
    this.input = inputModes();
  }

  private get bg(): number {
    return this.b & COLOR;
  }

  // ---- text ---------------------------------------------------------------

  /** Take output. Bytes need a streaming `TextDecoder` first. */
  write(text: string): void {
    const n = text.length;
    let i = 0;
    while (i < n) {
      const c = text.charCodeAt(i);
      if (this.state === 'ground') {
        if (c >= 0x20 && c < 0x7f) {
          this.high = 0;
          i = this.ascii(text, i, n);
          continue;
        }
        i++;
        if (c < 0x20) {
          this.high = 0;
          this.control(c);
        } else if (c >= 0xd800 && c < 0xdc00) {
          this.high = c;
        } else if (c >= 0xdc00 && c < 0xe000) {
          if (this.high) this.print(((this.high - 0xd800) << 10) + (c - 0xdc00) + 0x10000);
          this.high = 0;
        } else if (c >= 0xa0) {
          this.high = 0;
          this.print(c);
        }
        continue;
      }
      if (this.state === 'osc' || this.state === 'string') {
        i = this.string(text, i, n);
        continue;
      }
      i++;
      this.sequence(c);
    }
  }

  /** Write the printable ASCII from `i`; returns where it ends. */
  private ascii(text: string, i: number, n: number): number {
    const { lines, charset, insert } = this.modes;
    if (lines[charset] || insert) {
      const c = text.charCodeAt(i);
      this.print(lines[charset] && c >= 0x5f ? LINES.charCodeAt(c - 0x5f) : c);
      return i + 1;
    }
    const { a, b, columns } = this;
    while (i < n) {
      let c = text.charCodeAt(i);
      if (c < 0x20 || c >= 0x7f) break;
      this.fit(1);
      const row = this.rows[this.y];
      const { cells } = row;
      const start = this.x;
      row.split(start);
      let x = start;
      let at = x * CELL;
      while (x < columns && c >= 0x20 && c < 0x7f) {
        cells[at] = c;
        cells[at + 1] = a;
        cells[at + 2] = b;
        at += CELL;
        x++;
        i++;
        if (i >= n) break;
        c = text.charCodeAt(i);
      }
      // The second half of a character whose first half is gone.
      if (x < row.columns && cells[at] & TRAIL) {
        cells[at] = 0;
        row.touch(x, x + 1);
      }
      row.touch(start, x);
      this.x = x;
      this.last = text.charCodeAt(i - 1);
    }
    return i;
  }

  /** Make room for `width` cells, on the next row if need be; false if there is none. */
  private fit(width: number): boolean {
    if (this.x + width <= this.columns) return true;
    if (!this.modes.wrap) {
      this.x = this.columns - 1;
      return width === 1;
    }
    const row = this.rows[this.y];
    // The column a wide character did not fit in.
    if (this.x < this.columns) row.erase(this.x, this.columns, this.bg);
    row.wrapped = true;
    this.x = 0;
    this.lineFeed();
    return true;
  }

  private print(code: number): void {
    const width = charWidth(code);
    if (width === 0) return this.combine(code);
    if (width > this.columns || !this.fit(width)) return;
    const row = this.rows[this.y];
    const { x } = this;
    if (this.modes.insert) row.shift(x, Math.min(width, this.columns - x), this.columns, this.bg);
    row.split(x);
    row.split(x + width);
    const at = x * CELL;
    if (unseen(code)) code = 0x20;
    row.cells[at] = width === 2 ? code | WIDE : code;
    row.cells[at + 1] = this.a;
    row.cells[at + 2] = this.b;
    if (width === 2) {
      row.cells[at + 3] = TRAIL;
      row.cells[at + 4] = this.a;
      row.cells[at + 5] = this.b;
    }
    row.touch(x, x + width);
    this.x = x + width;
    this.last = code;
  }

  /** Put a combining mark on the character before the cursor. */
  private combine(code: number): void {
    if (dropped(code)) return;
    const row = this.rows[this.y];
    let x = this.x - 1;
    if (x > 0 && row.cells[x * CELL] & TRAIL) x--;
    if (x >= 0) row.mark(x, String.fromCodePoint(code));
  }

  private control(c: number): void {
    if (c !== 0x1b) this.last = 0;
    switch (c) {
      case 0x08:
        this.x = Math.max(0, Math.min(this.x, this.columns - 1) - 1);
        break;
      case 0x09:
        this.tab(1);
        break;
      case 0x0a:
      case 0x0b:
      case 0x0c:
        this.lineFeed();
        break;
      case 0x0d:
        this.x = 0;
        break;
      case 0x0e:
        this.modes.charset = 1;
        break;
      case 0x0f:
        this.modes.charset = 0;
        break;
      case 0x1b:
        this.state = 'escape';
        break;
    }
  }

  private tab(n: number): void {
    if (n > 0 && this.x >= this.columns) return;
    const x = Math.min(this.x, this.columns - 1);
    const stop = n > 0 ? (x >> 3) + n : ((x + 7) >> 3) + n;
    this.x = clamp(stop * 8, 0, this.columns - 1);
  }

  private lineFeed(): void {
    this.x = Math.min(this.x, this.columns - 1);
    if (this.y === this.bottom) this.scroll(this.top, 1);
    else if (this.y < this.height - 1) this.y++;
  }

  // ---- rows ---------------------------------------------------------------

  private row(): Row {
    const row = this.spare.pop() ?? new Row(this.columns);
    row.reset(this.bg);
    return row;
  }

  private free(row: Row): void {
    // One from before the screen narrowed would have more columns than a new one.
    if (row.columns === this.columns && this.spare.length < 2 * this.height) this.spare.push(row);
  }

  /** Scroll the rows from `top` to the region's bottom up by `n`. */
  private scroll(top: number, n: number): void {
    const { rows, bottom } = this;
    n = Math.min(n, bottom - top + 1);
    const whole = top === 0 && bottom === this.height - 1;
    for (let i = 0; i < n; i++) {
      const gone = whole ? rows.shift()! : rows.splice(top, 1)[0];
      if (top === 0 && this.screen === this.main && this.limit > 0) this.leave(gone);
      else this.free(gone);
      if (whole) rows.push(this.row());
      else rows.splice(bottom, 0, this.row());
    }
  }

  /** Scroll the rows from `top` to the region's bottom down by `n`. */
  private scrollDown(top: number, n: number): void {
    n = Math.min(n, this.bottom - top + 1);
    for (let i = 0; i < n; i++) {
      this.free(this.rows.splice(this.bottom, 1)[0]);
      this.rows.splice(top, 0, this.row());
    }
  }

  /** A row goes to the history, once it is painted. */
  private leave(row: Row): void {
    this.left.push(row);
    this.waiting += row.columns;
    while (this.left.length - this.leftFrom > this.limit || this.waiting > MAX_WAITING) {
      // The oldest goes, and what is before it: the history has no gaps.
      this.free(this.next());
      this.dropLines();
      this.skipped = true;
    }
  }

  // ---- sequences ----------------------------------------------------------

  /** Read past a string sequence, keeping the start of an OSC. */
  private string(text: string, i: number, n: number): number {
    const start = i;
    let c = 0;
    for (; i < n; i++) {
      c = text.charCodeAt(i);
      if (c === 0x07 || c === 0x1b || c === 0x18 || c === 0x1a) break;
    }
    if (this.state === 'osc') {
      this.osc += text.slice(start, Math.min(i, start + MAX_TITLE + 2 - this.osc.length));
    }
    if (i === n) return n;
    if (c === 0x1b) {
      this.wasOsc = this.state === 'osc';
      this.state = 'stringEscape';
    } else {
      if (c === 0x07 && this.state === 'osc') this.setTitle();
      this.state = 'ground';
    }
    return i + 1;
  }

  /** OSC 0 and 2 set the title. Every other OSC is dropped. */
  private setTitle(): void {
    const text = /^[02];(.*)$/su.exec(this.osc);
    if (!text) return;
    // Without controls, characters that reorder text, and half characters.
    // eslint-disable-next-line no-control-regex
    this.name = text[1].replace(/[\0-\x1f\x7f-\x9f\u061c\u200e\u200f\u2028-\u202e\u2066-\u2069\ud800-\udfff]/gu, '');
  }

  private sequence(c: number): void {
    if (this.state === 'stringEscape') {
      this.state = 'ground';
      if (c === 0x5c) {
        if (this.wasOsc) this.setTitle();
        return;
      }
      // Not the string's end: a sequence of its own.
      this.state = 'escape';
    }
    if (c === 0x18 || c === 0x1a) {
      this.state = 'ground';
      return;
    }
    if (c === 0x1b) {
      this.state = 'escape';
      return;
    }
    if (c < 0x20) {
      // Controls act in the middle of a sequence.
      this.control(c);
      return;
    }
    if (this.state === 'escape') return this.escape(c);
    if (this.state === 'escapeMore') {
      if (c < 0x30) return; // another intermediate
      this.state = 'ground';
      if (this.marker === 0x28) this.modes.lines[0] = c === 0x30;
      else if (this.marker === 0x29) this.modes.lines[1] = c === 0x30;
      return;
    }
    // CSI.
    const { params } = this;
    if (c >= 0x30 && c <= 0x39) {
      const last = params.length - 1;
      params[last].value = Math.min(Math.max(params[last].value, 0) * 10 + c - 0x30, 65535);
    } else if (c === 0x3b || c === 0x3a) {
      if (params.length < MAX_PARAMS) params.push({ value: -1, sub: c === 0x3a });
      else this.marker = -1; // too long to mean anything
    } else if (c < 0x40) {
      // A private marker or an intermediate byte: one is remembered.
      this.marker = this.marker === 0 ? c : -1;
    } else {
      this.state = 'ground';
      if (c <= 0x7e) this.csi(c);
    }
  }

  private escape(c: number): void {
    this.state = 'ground';
    if (c !== 0x5b) this.last = 0;
    switch (c) {
      case 0x5b: // [
        this.state = 'csi';
        this.marker = 0;
        this.params = [{ value: -1, sub: false }];
        break;
      case 0x5d: // ]
        this.state = 'osc';
        this.osc = '';
        break;
      case 0x50: // P
      case 0x58: // X
      case 0x5e: // ^
      case 0x5f: // _
        this.state = 'string';
        break;
      case 0x37: // 7
        this.save();
        break;
      case 0x38: // 8
        this.restore();
        break;
      case 0x44: // D
        this.lineFeed();
        break;
      case 0x45: // E
        this.x = 0;
        this.lineFeed();
        break;
      case 0x4d: // M
        this.x = Math.min(this.x, this.columns - 1);
        if (this.y === this.top) this.scrollDown(this.top, 1);
        else if (this.y > 0) this.y--;
        break;
      case 0x63: // c
        this.screen = this.main;
        this.alternate = null;
        this.reset();
        for (const row of this.rows) row.reset(0);
        this.forget();
        break;
      default:
        if (c < 0x30) {
          this.marker = c;
          this.state = 'escapeMore';
        }
    }
  }

  private save(): void {
    const { x, y, a, b } = this;
    const { origin, charset, lines } = this.modes;
    this.screen.saved = { x, y, a, b, origin, charset, lines: [...lines] };
  }

  private restore(): void {
    const { saved } = this.screen;
    this.x = Math.min(saved?.x ?? 0, this.columns);
    this.a = saved?.a ?? 0;
    this.b = saved?.b ?? 0;
    this.modes.origin = saved?.origin ?? false;
    this.y = Math.min(saved?.y ?? 0, this.modes.origin ? this.bottom : this.height - 1);
    this.modes.charset = saved?.charset ?? 0;
    this.modes.lines = saved ? [...saved.lines] : [false, false];
  }

  /** As in xterm, 1047 clears the alternate screen as it goes, 1049 as it comes, and 47 never. */
  private switch(mode: number, on: boolean): void {
    if (on === (this.screen === this.alternate)) return;
    if (mode === 1047 && !on) this.eraseScreen(2);
    this.screen = on ? (this.alternate ??= this.blankScreen()) : this.main;
    if (mode === 1049 && on) this.eraseScreen(2);
  }

  private moveTo(x: number, y: number): void {
    const low = this.modes.origin ? this.top : 0;
    const high = this.modes.origin ? this.bottom : this.height - 1;
    this.x = clamp(x, 0, this.columns - 1);
    this.y = clamp(low + y, low, high);
  }

  private csi(c: number): void {
    const { params, marker, last } = this;
    // Only a character printed just before can be repeated.
    this.last = 0;
    /** Parameter `i`, where 0 and none mean `none`. */
    const p = (i: number, none = 1) => (i < params.length && params[i].value > 0 ? params[i].value : none);
    if (marker === 0x3f) {
      if (c === 0x68 || c === 0x6c) for (const { value } of params) this.setMode(value, c === 0x68);
      return;
    }
    if (marker === 0x20) {
      if (c === 0x71) this.cursorStyle(p(0, 0));
      return;
    }
    if (marker === 0x21) {
      if (c === 0x70) this.softReset();
      return;
    }
    if (marker !== 0) return;
    const { rows, columns } = this;
    const row = rows[this.y];
    // The cursor waits past the last column until the next character; for
    // every sequence it is in the last one.
    const x = Math.min(this.x, columns - 1);
    const inside = this.y >= this.top && this.y <= this.bottom;
    switch (String.fromCharCode(c)) {
      case '@':
        row.shift(x, Math.min(p(0), columns - x), columns, this.bg);
        this.x = x;
        break;
      case 'P':
        row.shift(x, -Math.min(p(0), columns - x), columns, this.bg);
        this.x = x;
        break;
      case 'X':
        row.erase(x, Math.min(columns, x + p(0)), this.bg);
        this.x = x;
        break;
      case 'A':
      case 'F':
        this.y = Math.max(this.y >= this.top ? this.top : 0, this.y - p(0));
        this.x = c === 0x46 ? 0 : x;
        break;
      case 'B':
      case 'E':
        this.y = Math.min(this.y <= this.bottom ? this.bottom : this.height - 1, this.y + p(0));
        this.x = c === 0x45 ? 0 : x;
        break;
      case 'C':
      case 'a':
        this.x = Math.min(columns - 1, x + p(0));
        break;
      case 'D':
        this.x = Math.max(0, x - p(0));
        break;
      case 'G':
      case '`':
        this.x = Math.min(columns, p(0)) - 1;
        break;
      case 'H':
      case 'f':
        this.moveTo(p(1) - 1, p(0) - 1);
        break;
      case 'd':
        this.moveTo(x, p(0) - 1);
        break;
      case 'e':
        this.moveTo(x, this.y - (this.modes.origin ? this.top : 0) + p(0));
        break;
      case 'I':
        this.tab(p(0));
        break;
      case 'Z':
        this.tab(-p(0));
        break;
      case 'J':
        this.eraseScreen(p(0, 0));
        break;
      case 'K':
        this.eraseLine(row, p(0, 0));
        break;
      case 'L':
        if (inside) this.scrollDown(this.y, p(0));
        this.x = inside ? 0 : this.x;
        break;
      case 'M':
        if (inside) this.deleteLines(p(0));
        break;
      case 'S':
        this.scroll(this.top, p(0));
        break;
      case 'T':
        if (params.length === 1) this.scrollDown(this.top, p(0));
        break;
      case 'b':
        // Never more than a line's width, whatever it asks for: this is much
        // work for few bytes, and programs repeat within a line.
        if (last) for (let i = Math.min(p(0), columns); i > 0; i--) this.print(last);
        this.last = 0;
        break;
      case 'h':
      case 'l':
        if (params.some(({ value }) => value === 4)) this.modes.insert = c === 0x68;
        break;
      case 'm':
        this.style();
        break;
      case 'r': {
        const top = p(0) - 1;
        const bottom = Math.min(p(1, this.height), this.height) - 1;
        if (top < bottom) {
          this.top = top;
          this.bottom = bottom;
          this.moveTo(0, 0);
        }
        break;
      }
      case 's':
        this.save();
        break;
      case 'u':
        this.restore();
        break;
    }
  }

  /** Deleted lines are gone, also from the top row: not history. */
  private deleteLines(n: number): void {
    n = Math.min(n, this.bottom - this.y + 1);
    for (let i = 0; i < n; i++) {
      this.free(this.rows.splice(this.y, 1)[0]);
      this.rows.splice(this.bottom, 0, this.row());
    }
    this.x = 0;
  }

  private eraseLine(row: Row, what: number): void {
    if (what > 2) return;
    // Erasing to the end keeps the last column's character while the cursor
    // waits past it: `grep` and compilers erase after every coloured word.
    const end = what === 1 ? Math.min(this.x, this.columns - 1) + 1 : row.columns;
    row.erase(what === 0 ? this.x : 0, end, this.bg);
    if (what !== 1) row.wrapped = false;
  }

  private eraseScreen(what: number): void {
    if (what === 3) {
      this.forget();
      return;
    }
    if (what > 2) return;
    this.rows.forEach((row, y) => {
      if (y === this.y && what !== 2) this.eraseLine(row, what);
      else if (what === 2 || (what === 0 ? y > this.y : y < this.y)) this.eraseLine(row, 2);
    });
  }

  private dropLines(): void {
    if (!this.history.length) return;
    this.history = [];
    this.from = 0;
    this.runs = 0;
  }

  /** Drop the history, and the grid's. */
  private forget(): void {
    this.dropLines();
    this.left = [];
    this.leftFrom = 0;
    this.waiting = 0;
    this.stale = true;
  }

  /** Drop the history and all but the cursor's line, which goes to the top. */
  clear(): void {
    if (this.screen === this.main) {
      const { rows } = this;
      const [line] = rows.splice(this.y, 1);
      for (const row of rows) row.reset(0);
      rows.unshift(line);
      this.y = 0;
    }
    this.forget();
  }

  private softReset(): void {
    const { x, y, input } = this;
    this.reset();
    this.x = x;
    this.y = y;
    this.input = { ...input, appCursor: false };
  }

  private cursorStyle(n: number): void {
    if (n > 6) return;
    this.modes.shape = n <= 2 ? 'Block' : n <= 4 ? 'Underline' : 'Bar';
    this.modes.blink = n === 0 || n % 2 === 1;
  }

  private setMode(mode: number, on: boolean): void {
    switch (mode) {
      case 1:
        this.input.appCursor = on;
        break;
      case 6:
        this.modes.origin = on;
        this.moveTo(0, 0);
        break;
      case 7:
        this.modes.wrap = on;
        break;
      case 12:
        this.modes.blink = on;
        break;
      case 25:
        this.modes.visible = on;
        break;
      case 47:
      case 1047:
        this.switch(mode, on);
        break;
      case 1048:
        if (on) this.save();
        else this.restore();
        break;
      case 1049:
        if (on) {
          this.save();
          this.switch(mode, true);
        } else {
          this.switch(mode, false);
          this.restore();
        }
        break;
      case 9:
      case 1000:
      case 1002:
      case 1003:
        this.input.mouse = on ? mode : 0;
        break;
      case 1004:
        this.input.focusReports = on;
        break;
      case 1006:
        this.input.sgrMouse = on;
        break;
      case 2004:
        this.input.bracketed = on;
        break;
    }
  }

  /** `CSI m`: colours and attributes. */
  private style(): void {
    const { params } = this;
    const attribute = (bit: number, on: boolean) => {
      this.a = (on ? this.a | bit : this.a & ~bit) >>> 0;
    };
    const underline = (n: number) => {
      this.b = ((this.b & COLOR) | (n << UNDERLINE_SHIFT)) >>> 0;
    };
    const color = (background: boolean, bits: number) => {
      if (background) this.b = ((this.b & ~COLOR) | bits) >>> 0;
      else this.a = ((this.a & ~COLOR) | bits) >>> 0;
    };
    for (let i = 0; i < params.length; i++) {
      const n = Math.max(params[i].value, 0);
      // The parts after a colon belong to this parameter.
      const subs: number[] = [];
      while (i + 1 < params.length && params[i + 1].sub) subs.push(params[++i].value);
      switch (n) {
        case 0:
          this.a = 0;
          this.b = 0;
          break;
        case 1:
          attribute(BOLD, true);
          break;
        case 2:
          attribute(DIM, true);
          break;
        case 3:
          attribute(ITALIC, true);
          break;
        case 4:
          underline(subs.length ? clamp(subs[0], 0, 5) : 1);
          break;
        case 7:
          attribute(INVERSE, true);
          break;
        case 8:
          attribute(HIDDEN, true);
          break;
        case 9:
          attribute(STRIKE, true);
          break;
        case 21:
          underline(2);
          break;
        case 22:
          attribute(BOLD | DIM, false);
          break;
        case 23:
          attribute(ITALIC, false);
          break;
        case 24:
          underline(0);
          break;
        case 27:
          attribute(INVERSE, false);
          break;
        case 28:
          attribute(HIDDEN, false);
          break;
        case 29:
          attribute(STRIKE, false);
          break;
        case 38:
        case 48:
        case 58: {
          // `38;2;r;g;b` and `38;5;n`, or with colons, where RGB may have
          // a colour space before it.
          let parts = subs;
          if (!subs.length) {
            const count = params[i + 1]?.value === 2 ? 4 : params[i + 1]?.value === 5 ? 2 : 0;
            parts = params.slice(i + 1, i + 1 + count).map(({ value }) => value);
            i += count;
          }
          if (n === 58) break; // the underline's colour: the grid has none
          if (parts[0] === 5 && parts.length >= 2 && parts[1] <= 255) {
            color(n === 48, INDEXED | Math.max(parts[1], 0));
          } else if (parts[0] === 2 && parts.length >= 4) {
            const [r, g, b] = parts.slice(-3).map((v) => clamp(v, 0, 255));
            color(n === 48, RGB | (r << 16) | (g << 8) | b);
          }
          break;
        }
        case 39:
          color(false, 0);
          break;
        case 49:
          color(true, 0);
          break;
        default:
          if (n >= 30 && n <= 37) color(false, INDEXED | (n - 30));
          else if (n >= 40 && n <= 47) color(true, INDEXED | (n - 40));
          else if (n >= 90 && n <= 97) color(false, INDEXED | (n - 82));
          else if (n >= 100 && n <= 107) color(true, INDEXED | (n - 92));
      }
    }
  }

  // ---- size ---------------------------------------------------------------

  /**
   * Take the grid's new size, as the grid did: blank rows below the cursor
   * go first, then rows from the top, to the history. Lines are not
   * wrapped again; what a narrower grid cuts comes back when it widens.
   */
  resize(columns: number, rows: number): void {
    while (this.leaving) this.keep(this.next());
    columns = clamp(columns, 1, MAX_SIDE);
    rows = clamp(rows, 1, MAX_SIDE);
    if (columns !== this.columns || rows !== this.height) {
      const was = this.columns;
      this.columns = columns;
      this.height = rows;
      this.top = 0;
      this.bottom = rows - 1;
      this.spare = [];
      // A cursor that waits past the last column goes on waiting.
      const column = (x: number) => (columns < was ? Math.min(x, x === was ? columns : columns - 1) : x);
      this.x = column(this.x);
      for (const screen of [this.main, this.alternate]) {
        if (!screen) continue;
        const { saved } = screen;
        const gone = this.fitRows(screen, screen === this.screen ? this.y : (saved?.y ?? 0));
        if (screen === this.screen) this.y = clamp(this.y - gone, 0, rows - 1);
        if (saved) Object.assign(saved, { x: column(saved.x), y: Math.max(0, saved.y - gone) });
      }
      // And the rows that no longer fit.
      while (this.leaving) this.keep(this.next());
    }
    // The grid moved its own rows, and may have taken a frame made for the
    // old size: nothing it shows is known, and its history may differ.
    this.unknown();
    this.late = true;
  }

  /** Make a screen's rows fit the size; returns how many left at the top. */
  private fitRows({ rows }: Screen, cursor: number): number {
    const { columns, height } = this;
    const blank = (row: Row) => !row.wrapped && row.cells.every((v) => v === 0);
    while (rows.length > height && rows.length - 1 > cursor && blank(rows[rows.length - 1])) rows.pop();
    const gone = rows.splice(0, Math.max(0, rows.length - height));
    if (rows === this.main.rows && this.limit > 0) for (const row of gone) this.leave(row);
    for (const row of rows) {
      // Half a wide character does not stay at the edge.
      row.split(columns);
      row.widen(columns);
    }
    while (rows.length < height) rows.push(new Row(columns));
    return gone.length;
  }

  // ---- painting -----------------------------------------------------------

  /** Another grid shows this now, or it lost its rows: send it everything. */
  repaint(): void {
    this.unknown();
    this.catchUp();
  }

  /** The grid's rows are not what was last painted. */
  private unknown(): void {
    this.shown = new Array<Shown>(this.height).fill(UNKNOWN);
    this.sentCursor = '';
    this.sentTitle = null;
    this.quiet = true;
  }

  /** Have the next frame replace the grid's history with this one. */
  catchUp(): void {
    this.stale = true;
  }

  private get leaving(): boolean {
    return this.left.length > this.leftFrom;
  }

  private wire(a: number, b: number): CellStyle {
    if (a === 0 && b === 0) return PLAIN;
    if (this.styled >= MAX_STYLES) {
      this.styles.clear();
      this.styled = 0;
    }
    let row = this.styles.get(a);
    if (!row) this.styles.set(a, (row = new Map()));
    let style = row.get(b);
    if (!style) {
      row.set(b, (style = wireStyle(a, b)));
      this.styled++;
    }
    return style;
  }

  /** The edits that make the grid's row `y` show `row`. */
  private paintRow(edits: CellEdit[], y: number, row: Row): void {
    const was = this.shown[y];
    let wrapped = was === row ? row.sentWrapped : was === BLANK ? false : undefined;
    const low = was === row ? row.low : 0;
    const high = Math.min(was === row ? row.high : this.columns, this.columns);
    if (low < high) {
      // Never from the middle of a wide character.
      const { cells } = row;
      const from = cells[low * CELL] & TRAIL ? low - 1 : low;
      const to = high < this.columns && cells[high * CELL] & TRAIL ? high + 1 : high;
      row.runs(from, to, (first, end, text, a, b) => {
        if (text) edits.push({ Put: { row: y, column: first, text, style: this.wire(a, b) } });
        else if (was !== BLANK) {
          edits.push({ Clear: { row: y, first, end } });
          // The grid takes a row that is cleared whole for one that ends.
          if (first === 0 && end === this.columns) wrapped = false;
        }
      });
    }
    if (wrapped !== row.wrapped) edits.push({ Wrapped: { row: y, wrapped: row.wrapped } });
    row.sentWrapped = row.wrapped;
    row.low = Infinity;
    row.high = 0;
    this.shown[y] = row;
  }

  /** Keep a row that left the screen as a line of the history. */
  private keep(row: Row): void {
    const runs: CellLine['runs'] = [];
    let end = row.columns;
    const { cells } = row;
    while (end > 0 && !cells[end * CELL - 3] && !cells[end * CELL - 2] && !cells[end * CELL - 1]) end--;
    row.runs(0, end, (first, last, text, a, b) => {
      runs.push([text || ' '.repeat(last - first), this.wire(a, b)]);
    });
    this.history.push({ runs, wrapped: row.wrapped });
    this.runs += runs.length;
    const drop = () => {
      this.runs -= this.history[this.from]!.runs.length;
      this.history[this.from++] = null;
    };
    // The grid drops this one too: it keeps as many lines.
    if (this.history.length - this.from > this.limit) drop();
    if (this.runs > MAX_RUNS) {
      // But it does not count runs. It has to be given the history again, so
      // drop many at once: not every line that follows should ask for that.
      while (this.runs > MAX_RUNS * 0.75) drop();
      this.late = true;
    }
    if (this.from > 1024 && this.from > this.history.length / 2) {
      this.history.splice(0, this.from);
      this.from = 0;
    }
  }

  /**
   * The edits that make the grid show the screen as it is now. Up to
   * `lines` rows that left the screen scroll into the grid's history. When
   * more did, nobody could have read them: the grid goes straight to the
   * latest screen, and its history is `behind` until `catchUp`.
   */
  paint(lines = 200): CellEdit[] {
    const edits: CellEdit[] = [];
    const { height, shown, rows } = this;
    const left = this.left.length - this.leftFrom;
    if (this.stale || this.skipped || left > lines) {
      while (this.leaving) this.keep(this.next());
      if (this.stale) edits.push({ ReplaceHistory: this.history.slice(this.from) as CellLine[] });
      this.late = !this.stale;
      this.skipped = false;
      this.quiet ||= this.stale;
      this.stale = false;
      this.shown = new Array<Shown>(height).fill(UNKNOWN);
      this.sentCursor = '';
    } else {
      for (let done = 0; done < left; ) {
        const step = Math.min(height, left - done);
        for (let i = 0; i < step; i++) {
          const row = this.next();
          this.paintRow(edits, i, row);
          this.keep(row);
          this.free(row);
        }
        edits.push({ Scroll: { top: 0, bottom: height, by: step } });
        shown.splice(0, step);
        for (let i = 0; i < step; i++) shown.push(BLANK);
        done += step;
      }
    }
    for (let y = 0; y < height; y++) this.paintRow(edits, y, rows[y]);
    if (this.quiet) edits.push('Echo');
    this.quiet = false;
    this.paintCursor(edits);
    if (this.sentTitle !== this.name) {
      edits.push({ Title: this.name });
      this.sentTitle = this.name;
    }
    return edits;
  }

  private next(): Row {
    const row = this.left[this.leftFrom]!;
    this.left[this.leftFrom++] = null;
    this.waiting -= row.columns;
    if (this.leftFrom === this.left.length || (this.leftFrom > 1024 && this.leftFrom > this.left.length / 2)) {
      this.left.splice(0, this.leftFrom);
      this.leftFrom = 0;
    }
    return row;
  }

  private paintCursor(edits: CellEdit[]): void {
    const column = Math.min(this.x, this.columns - 1);
    const code = this.rows[this.y].cells[column * CELL];
    const cursor: CellCursor | null = !this.modes.visible
      ? null
      : { row: this.y, column, shape: this.modes.shape, wide: (code & WIDE) !== 0, blink: this.modes.blink };
    const sent = JSON.stringify(cursor);
    if (sent === this.sentCursor) return;
    this.sentCursor = sent;
    edits.push({ Cursor: cursor });
  }

  /** What the program reads for what the user did; '' for nothing. */
  encode(input: CellInput): string {
    return encode(input, this.input, this.columns, this.height);
  }
}
