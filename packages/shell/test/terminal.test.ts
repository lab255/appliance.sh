/** The terminal emulator, against a model of the grid that takes its edits. */

import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { CellCursor, CellEdit, CellLine, CellPointerAction, CellStyle, Key } from 'aluminium/wire.js';
import { charWidth, Emulator } from '../src/terminal.ts';

/** A cell's text, '' for the second half of a wide character, and its style. */
interface Cell {
  text: string;
  style: string;
}

interface Line {
  cells: Cell[];
  wrapped: boolean;
}

const PLAIN: CellStyle = {
  foreground: 'Default',
  background: 'Default',
  bold: false,
  dim: false,
  italic: false,
  underline: 'None',
  strikethrough: false,
  inverse: false,
  hidden: false,
};
const plain = JSON.stringify(PLAIN);

/** The cells that `text` takes: a mark is in its character's, a wide character has two. */
function cellsOf(text: string, style: CellStyle): Cell[] {
  const cells: Cell[] = [];
  const own = JSON.stringify(style);
  for (const char of text) {
    const width = charWidth(char.codePointAt(0)!);
    if (width === 0) cells.at(cells.at(-1)?.text === '' ? -2 : -1)!.text += char;
    else cells.push({ text: char, style: own });
    if (width === 2) cells.push({ text: '', style: own });
  }
  return cells;
}

/**
 * What Aluminium's core does with `CellEdit`s, as far as the emulator uses
 * them. The core cuts what is outside of the grid: here it is a fault.
 */
class Grid {
  readonly columns: number;
  readonly rows: number;
  /** The most lines of history it keeps. */
  readonly limit: number;
  lines: Line[];
  history: Line[] = [];
  cursor: CellCursor | null = null;
  title = '';
  echo = false;

  constructor(columns: number, rows: number, limit = 10_000) {
    this.columns = columns;
    this.rows = rows;
    this.limit = limit;
    this.lines = Array.from({ length: rows }, () => this.blank());
  }
  blank(): Line {
    return { cells: Array.from({ length: this.columns }, () => ({ text: ' ', style: plain })), wrapped: false };
  }
  /** Blank a wide character whose halves are on either side of `x`. */
  split({ cells }: Line, x: number): void {
    if (x <= 0 || cells[x]?.text !== '') return;
    cells[x - 1] = { ...cells[x - 1], text: ' ' };
    cells[x] = { ...cells[x], text: ' ' };
  }
  static text(line: Line): string {
    return line.cells
      .map(({ text }) => text)
      .join('')
      .trimEnd();
  }
  apply(edits: CellEdit[]): void {
    this.echo = false;
    assert.ok(!JSON.stringify(edits).includes('undefined'), 'text that no program wrote');
    for (const edit of edits) {
      if (edit === 'Echo') {
        this.echo = true;
        continue;
      }
      assert.ok(typeof edit === 'object', `unexpected edit ${JSON.stringify(edit)}`);
      if ('Put' in edit) {
        const { row, column, text, style } = edit.Put;
        const cells = cellsOf(text, style);
        const end = column + cells.length;
        assert.ok(row < this.rows && cells.length > 0 && end <= this.columns, `outside: ${JSON.stringify(edit)}`);
        this.split(this.lines[row], column);
        this.split(this.lines[row], end);
        this.lines[row].cells.splice(column, cells.length, ...cells);
      } else if ('Clear' in edit) {
        const { row, first, end } = edit.Clear;
        assert.ok(row < this.rows && first < end && end <= this.columns, `outside: ${JSON.stringify(edit)}`);
        this.split(this.lines[row], first);
        this.split(this.lines[row], end);
        this.lines[row].cells.splice(first, end - first, ...this.blank().cells.slice(first, end));
        // A row that is cleared whole ends there.
        if (first === 0 && end === this.columns) this.lines[row].wrapped = false;
      } else if ('Scroll' in edit) {
        const { top, bottom, by } = edit.Scroll;
        assert.ok(top === 0 && bottom === this.rows && by > 0);
        for (let i = 0; i < by; i++) {
          this.history.push(this.lines.shift()!);
          this.lines.push(this.blank());
        }
        this.history.splice(0, this.history.length - this.limit);
      } else if ('Wrapped' in edit) this.lines[edit.Wrapped.row].wrapped = edit.Wrapped.wrapped;
      else if ('Cursor' in edit) {
        this.cursor = edit.Cursor;
        const { row, column, wide } = edit.Cursor ?? { row: 0, column: 0, wide: false };
        assert.ok(row < this.rows && column + (wide ? 2 : 1) <= this.columns, `outside: ${JSON.stringify(edit)}`);
      } else if ('Title' in edit) this.title = edit.Title;
      else if ('ReplaceHistory' in edit) {
        this.history = edit.ReplaceHistory.map(({ runs, wrapped }) => ({
          cells: runs.flatMap(([text, style]) => cellsOf(text, style)),
          wrapped,
        }));
      } else assert.fail(`unexpected edit ${JSON.stringify(edit)}`);
    }
  }
  get screen(): string[] {
    return this.lines.map(Grid.text);
  }
  get past(): string[] {
    return this.history.map(Grid.text);
  }
}

/** An emulator with the grid that shows it. */
function terminal(columns = 20, rows = 5, history = 100) {
  const emulator = new Emulator(columns, rows, history);
  const grid = new Grid(columns, rows, history);
  const show = (lines?: number) => {
    const edits = emulator.paint(lines);
    grid.apply(edits);
    return edits;
  };
  return {
    emulator,
    grid,
    show,
    write(text: string) {
      emulator.write(text);
      return show();
    },
  };
}

/** The screen that `output` makes, without the blank rows at its end. */
function screen(output: string, columns?: number, rows?: number): string[] {
  const t = terminal(columns, rows);
  t.write(output);
  return t.grid.screen.join('\n').trimEnd().split('\n');
}

const puts = (edits: CellEdit[]) => edits.flatMap((e) => (typeof e === 'object' && 'Put' in e ? [e.Put] : []));
const kind = (edit: CellEdit) => (typeof edit === 'string' ? edit : Object.keys(edit)[0]);

test('text wraps, scrolls and moves with the cursor', () => {
  assert.deepEqual(screen('hello\r\nworld\x1b[1;1HJ'), ['Jello', 'world']);
  assert.deepEqual(screen('abcdefgh', 5), ['abcde', 'fgh']);
  assert.deepEqual(screen('1\r\n2\r\n3\r\n4', 5, 3), ['2', '3', '4']);
  assert.deepEqual(screen('a\tb\bc'), ['a       c']);
  assert.deepEqual(screen('abc\x1b[2D\x1b[1P\x1b[5Gx\x1b[2@'), ['ac  x']);
  assert.deepEqual(screen('abcd\x1b[2G\x1b[2@x'), ['ax bcd']);
  assert.deepEqual(screen('abcd\x1b[2G\x1b[2@', 5), ['a  bc']);
  assert.deepEqual(screen('1\r\n2\r\n3\x1b[2;1H\x1b[Lnew'), ['1', 'new', '2', '3']);
  assert.deepEqual(screen('\x1b(0lqk\x1b(B'), ['┌─┐']);
  assert.deepEqual(screen('ab\x1b[3b'), ['abbbb']);
  // `CSI e` goes to a row, past the scrolling region; `CSI B` stops at its end.
  assert.deepEqual(screen('\x1b[1;2r\x1b[9Bb\x1b[ee'), ['', 'b', ' e']);
  assert.deepEqual(screen('\x1b[1;2r\x1b[?6h\x1b[9ee'), ['', 'e']);
});

test('an erase after a full row keeps its last character', () => {
  // `grep --color` and compilers send this after every coloured word.
  assert.deepEqual(screen('abcde\x1b[K\r\nx', 5), ['abcde', 'x']);
});

test('a region scrolls alone, and its rows do not go to the history', () => {
  const t = terminal(5, 4);
  t.write('1\r\n2\r\n3\r\n4\x1b[2;3r\x1b[3;1H\n5');
  assert.deepEqual(t.grid.screen, ['1', '3', '5', '4']);
  assert.deepEqual(t.grid.past, []);
});

test('the alternate screen leaves the main one and the history alone', () => {
  const t = terminal(10, 3);
  t.write('one\r\ntwo');
  t.write('\x1b[?1049h\x1b[H1\r\n2\r\n3\r\n4\r\n5');
  assert.deepEqual(t.grid.screen, ['3', '4', '5']);
  t.write('\x1b[?1049l!');
  assert.deepEqual(t.grid.screen, ['one', 'two!', '']);
  assert.deepEqual(t.grid.past, []);
});

test('wide and combining characters take the cells the grid gives them', () => {
  const t = terminal(5, 2);
  t.write('漢字é漢');
  assert.deepEqual(t.grid.screen, ['漢字é', '漢']);
  assert.deepEqual(
    puts(terminal(6).write('e\u0301x')).map(({ text }) => text),
    ['é', 'x'].map((s) => s.normalize('NFD'))
  );
  // Half of a wide character is none.
  assert.deepEqual(screen('漢字\x1b[2Gx'), [' x字']);
  assert.deepEqual(screen('漢字\x1b[2Gé'), [' é字']);
  assert.deepEqual(screen('漢字\x1b[2G漢!'), [' 漢!']);
  // A pair of surrogates may come in two writes.
  const split = terminal();
  split.write('\ud83d');
  split.write('\ude00!');
  assert.deepEqual(split.grid.screen[0], '😀!');
});

test('a wide character moves whole when others are deleted or inserted', () => {
  // The last columns still held what had moved, and half of it was erased with them.
  assert.deepEqual(screen('a漢\r\x1b[P\x1b[3G!', 3), ['漢!']);
  assert.deepEqual(screen('ab漢c\r\x1b[2P', 5), ['漢c']);
  assert.deepEqual(screen('漢字a\r\x1b[@', 5), [' 漢字']);
  // One that no longer fits is gone, and so is one cut in half.
  assert.deepEqual(screen('ab漢\r\x1b[@', 4), [' ab']);
  assert.deepEqual(screen('漢字\r\x1b[P', 4), [' 字']);
});

test('characters that end a line or hide text show as a blank', () => {
  const t = terminal(8, 2);
  t.write('a\u2028\u2029\ufff9\ufffa\ufffbb');
  assert.deepEqual(t.grid.screen, ['a     b', '']);
  assert.equal(t.grid.cursor?.column, 7);
});

test('only mode 47 finds the alternate screen as it was left', () => {
  const again = (mode: number) => screen(`\x1b[?${mode}h\x1b[Hold\x1b[?${mode}l\x1b[?${mode}h\x1b[2;1Hnew`);
  assert.deepEqual(again(47), ['old', 'new']);
  assert.deepEqual(again(1047), ['', 'new']);
  assert.deepEqual(again(1049), ['', 'new']);
  assert.deepEqual(screen('\x1b[?1047hold\x1b[?1047l\x1b[?47h'), ['']);
  assert.deepEqual(screen('\x1b[?47h\x1b[Hold\x1b[?47l\x1b[?1049h\x1b[2;1Hnew'), ['', 'new']);
  assert.deepEqual(screen('\x1b[?47hold\x1bc\x1b[?47h\x1b[2;1Hnew'), ['', 'new']);
});

test('a reset drops the history', () => {
  const t = terminal(5, 2);
  t.write('1\r\n2\r\n3');
  assert.deepEqual(t.grid.past, ['1']);
  t.write('\x1bc$');
  assert.deepEqual([t.grid.past, t.grid.screen], [[], ['$', '']]);
});

test('that a row goes on does not depend on when it was painted', () => {
  const goesOn = (...writes: string[]) => {
    const t = terminal(3, 3);
    for (const text of writes) t.write(text);
    return t.grid.lines.map(({ wrapped }) => wrapped);
  };
  assert.deepEqual(goesOn('abcX\x1b[H\x1b[3X'), [true, false, false]);
  assert.deepEqual(goesOn('abcX', '\x1b[H\x1b[3X'), [true, false, false]);
  assert.deepEqual(goesOn('abcX', '\x1b[H\x1b[2K'), [false, false, false]);
});

test('styles are the wire styles', () => {
  const style = (sgr: string) => puts(terminal().write(`\x1b[${sgr}mx`))[0].style;
  assert.deepEqual(style('1;3;9;31;104'), {
    foreground: { Ansi: 'Red' },
    background: { Ansi: 'BrightBlue' },
    bold: true,
    dim: false,
    italic: true,
    underline: 'None',
    strikethrough: true,
    inverse: false,
    hidden: false,
  });
  assert.deepEqual(style('38;5;200').foreground, { Indexed: 200 });
  assert.deepEqual(style('48;2;1;2;3').background, { Rgba: { r: 1, g: 2, b: 3, a: 255 } });
  assert.deepEqual(style('38:2::1:2:3').foreground, { Rgba: { r: 1, g: 2, b: 3, a: 255 } });
  assert.equal(style('4:3').underline, 'Curly');
  // The grid has no dotted or dashed underline, and refuses a frame that asks for one.
  assert.deepEqual(
    [style('4:4').underline, style('4:5').underline, style('4:9').underline],
    ['Single', 'Single', 'Single']
  );
  assert.equal(style('4;24').underline, 'None');
  assert.deepEqual(style('31;1;0'), style(''));
});

test('a frame has only what changed', () => {
  const t = terminal(80, 24);
  t.write('$ ');
  const typed = t.write('l');
  assert.deepEqual(typed.map(kind), ['Put', 'Cursor']);
  assert.deepEqual(
    puts(typed).map(({ row, column, text }) => [row, column, text]),
    [[0, 2, 'l']]
  );
  assert.deepEqual(t.show(), []);
  t.write('\x1b[24;1Hlast');
  assert.deepEqual(t.write('\r\nnext').map(kind), ['Scroll', 'Put']);
});

test('random output, split and painted at random, leaves the grid as the emulator', () => {
  let seed = 7;
  const random = (n: number) => {
    seed = (Math.imul(seed, 1103515245) + 12345) & 0x7fffffff;
    return (seed >> 8) % n;
  };
  const words = [
    'hello world ',
    'abcdefghijklmnopqrstuvwxyz',
    '\r\n',
    '\n',
    '\r',
    '\t',
    '\b',
    '漢字',
    '漢',
    'e\u0301',
    '漢\u0301',
    '\u0302',
  ];
  words.push('😀', '\u2028', '\x1bM', '\x1b7', '\x1b8', '\x1bc', '\x1b[r', '\x1b[?1049h', '\x1b[?1049l', '\x1b[?47h');
  words.push('\x1b[?47l', '\x1b[4h', '\x1b[4l', '\x1b[m', '\x1b[7;31m', '\x1b[4:3;48;5;200m', '\x1b]0;title\x1b\\');
  const finals = [...'ABCDGHJKLMPPSTXZ@@bder'];
  /** Lines as a grid of `columns` has them: cut, and without the blanks at their end. */
  const cut = (lines: Line[], columns: number) =>
    lines.map(({ cells, wrapped }) => {
      const within = cells.slice(0, columns);
      const end = within.findLastIndex(({ text, style }) => text !== ' ' || style !== plain) + 1;
      return { cells: within.slice(0, end), wrapped };
    });
  /** The emulator's history, as the grid would have it. */
  const kept = (emulator: Emulator, columns: number) => {
    const grid = new Grid(columns, 1);
    grid.apply([{ ReplaceHistory: emulator['history'].slice(emulator['from']) as CellLine[] }]);
    return cut(grid.history, columns);
  };
  let compared = 0;
  for (let round = 0; round < 500; round++) {
    let [columns, rows] = [2 + random(20), 1 + random(6)];
    // A grid painted now and then, from output in pieces, and one that is given everything at the end.
    const often = new Emulator(columns, rows, 30);
    const once = new Emulator(columns, rows, 30);
    let grid = new Grid(columns, rows, 30);
    const show = (lines?: number) => {
      grid.apply(often.paint(lines));
      if (often.behind) return;
      compared++;
      assert.deepEqual(cut(grid.history, columns), kept(often, columns), `the history in round ${round}`);
    };
    for (let i = 0; i < 80; i++) {
      const word = random(2)
        ? words[random(words.length)]
        : `\x1b[${random(8)};${random(22)}${finals[random(finals.length)]}`;
      once.write(word);
      const at = random(word.length + 1);
      for (const piece of [word.slice(0, at), word.slice(at)]) {
        often.write(piece);
        if (random(8) === 0) show(random(2) ? undefined : random(8));
      }
      if (random(20) === 0) often.catchUp();
      if (random(16) === 0) {
        // Every other time only the width: what it hides comes back when it widens.
        columns = 2 + random(20);
        if (random(2)) rows = 1 + random(6);
        for (const emulator of [often, once]) emulator.resize(columns, rows);
        const { history } = grid;
        grid = new Grid(columns, rows, 30);
        grid.history = history;
      }
    }
    show();
    if (often.behind) {
      often.catchUp();
      show();
    }
    once.repaint();
    const last = new Grid(columns, rows, 30);
    last.apply(once.paint());
    assert.deepEqual(grid.lines, last.lines, `round ${round}`);
    assert.deepEqual(cut(grid.history, columns), cut(last.history, columns), `round ${round}`);
    assert.deepEqual([grid.cursor, grid.title], [last.cursor, last.title]);
  }
  assert.ok(compared > 1000, `${compared} histories compared`);
});

test('a flood shows its end at once, and its lines when it is over', () => {
  const t = terminal(20, 5, 1000);
  let text = '';
  for (let i = 1; i <= 5000; i++) text += `line ${i}\r\n`;
  const edits = t.write(text);
  assert.deepEqual(t.grid.screen, ['line 4997', 'line 4998', 'line 4999', 'line 5000', '']);
  assert.ok(edits.length < 20, `${edits.length} edits`);
  assert.equal(t.grid.echo, false, 'new output is read out');
  assert.equal(t.emulator.behind, true);
  t.emulator.catchUp();
  t.show();
  assert.equal(t.emulator.behind, false);
  assert.equal(t.grid.echo, true, 'old lines are not read out');
  assert.equal(t.grid.past.length, 1000);
  assert.deepEqual([t.grid.past[0], t.grid.past.at(-1)], ['line 3997', 'line 4996']);
});

test('a new size keeps every line, as the core does', () => {
  const t = terminal(20, 6, 100);
  t.write('1\r\n2\r\n3\r\n4');
  let { grid } = t;
  const resized = (columns: number, rows: number) => {
    t.emulator.resize(columns, rows);
    grid = new Grid(columns, rows);
    t.emulator.catchUp();
    grid.apply(t.emulator.paint());
  };
  resized(10, 4); // the blank rows go first
  assert.deepEqual([grid.past, grid.screen], [[], ['1', '2', '3', '4']]);
  resized(10, 2);
  assert.deepEqual(
    [grid.past, grid.screen],
    [
      ['1', '2'],
      ['3', '4'],
    ]
  );
  assert.deepEqual([grid.cursor?.row, grid.cursor?.column], [1, 1]);
  resized(10, 4);
  assert.deepEqual(
    [grid.past, grid.screen],
    [
      ['1', '2'],
      ['3', '4', '', ''],
    ]
  );
  resized(3000, 5000);
  assert.deepEqual([t.emulator['columns'], t.emulator['height']], [2000, 2000], 'limited');
});

test('a narrower grid cuts lines, and the cursor stays in them', () => {
  /** What the grid shows for `before`, a new size, then `after`. */
  const resized = (from: [number, number], before: string, to: [number, number], after: string) => {
    const { emulator } = terminal(...from);
    emulator.write(before);
    emulator.resize(...to);
    emulator.write(after);
    const grid = new Grid(...to);
    emulator.catchUp();
    grid.apply(emulator.paint());
    return [...grid.past, ...grid.screen];
  };
  // As in xterm: the cursor is in the new last column, and writes there.
  assert.deepEqual(resized([5, 2], 'abc', [3, 2], 'X'), ['abX', '']);
  // One that waited past the last column still does.
  assert.deepEqual(resized([5, 2], 'abcde', [3, 2], 'X'), ['abc', 'X']);
  // The same for the cursor that was saved.
  assert.deepEqual(resized([5, 2], 'abc\x1b7', [3, 2], '\r\x1b8X'), ['abX', '']);
  // Half a wide character is none.
  assert.deepEqual(resized([4, 2], 'ab漢', [3, 2], ''), ['ab', '']);
  assert.deepEqual(resized([4, 2], 'ab漢', [3, 2], '\r\x1b[P'), ['b', '']);
  /** A row of five columns, after a delete while it had three. */
  const hidden = (before: string, after: string) => {
    const { emulator, grid } = terminal(5, 1);
    emulator.write(before);
    emulator.resize(3, 1);
    emulator.write('\r\x1b[P');
    emulator.resize(5, 1);
    emulator.write(after);
    grid.apply(emulator.paint());
    return grid.screen[0];
  };
  // What was cut comes back.
  const { emulator } = terminal(5, 1);
  emulator.write('abcde');
  emulator.resize(3, 1);
  emulator.resize(6, 1);
  assert.deepEqual(
    puts(emulator.paint()).map(({ text }) => text),
    ['abcde']
  );
  // With its marks, though the row moved meanwhile, and another mark goes on them.
  assert.deepEqual(hidden('abc漢\u0301', ''), 'bc 漢\u0301');
  assert.deepEqual(hidden('abce\u0301', '\x1b[5G\u0302'), 'bc e\u0301\u0302');
  // A cursor that waited has room in a wider grid.
  assert.deepEqual(resized([3, 2], 'abc', [5, 2], 'X'), ['abcX', '']);
  // The alternate screen's cursor moves with its row, and only once.
  const four = '\x1b[Ha\r\nb\r\nc\r\nd';
  for (const mode of [47, 1047, 1049]) {
    assert.deepEqual(resized([5, 4], `1\r\n2\r\n3\r\n4\x1b[?${mode}h${four}`, [5, 3], '!'), ['1', 'b', 'c', 'd!']);
  }
});

test('no output is answered, and no string reaches the screen', () => {
  const t = terminal(20, 3);
  const attack = [
    '\x1b]52;c;ZXZpbA==\x07',
    '\x1b]52;c;?\x1b\\',
    '\x1b]8;;file:///etc/passwd\x07',
    '\x1b]9;note\x07',
    '\x1b]777;notify;a;b\x07',
    '\x1b]10;?\x07',
    '\x1b]4;1;?\x07',
    '\x1b]1337;File=:AAAA\x07',
    '\x1b[c',
    '\x1b[>c',
    '\x1b[5n',
    '\x1b[6n',
    '\x1b[21t',
    '\x1b[?1$p',
    '\x1b[?u',
    '\x1bP$qm\x1b\\',
    '\x1bP+q544e\x1b\\',
    '\x1b_Gi=1;AAAA\x1b\\',
    '\x1b^x\x1b\\',
    '\x1bXx\x1b\\',
    '\x05',
    '\x1bZ',
  ];
  // Its whole surface: `write` gives nothing back, and what is painted is
  // cells, a cursor and a title.
  for (const text of attack) assert.equal(t.emulator.write(text), undefined);
  for (const name of new Set(t.show().map(kind))) assert.ok(['Clear', 'Wrapped', 'Cursor'].includes(name), name);
  assert.deepEqual(t.grid.screen, ['', '', '']);
  assert.equal(t.emulator.title, '');
});

test('a title is plain text of a limited length', () => {
  const { emulator } = terminal();
  emulator.write('\x1b]0;safe\u202egnp.exe\u0085\x07');
  assert.equal(emulator.title, 'safegnp.exe');
  emulator.write(`\x1b]2;${'x'.repeat(1e6)}\x1b\\`);
  assert.ok(emulator.title.length <= 256, `${emulator.title.length}`);
});

test('pasted text cannot press keys or leave its bracket', () => {
  const { emulator } = terminal();
  assert.equal(emulator.encode({ Paste: 'a\r\nb\nc\td' }), 'a\rb\rc\td');
  emulator.write('\x1b[?2004h');
  assert.equal(emulator.encode({ Paste: 'x\x1b[201~\x03rm\u009b' }), '\x1b[200~x[201~rm\x1b[201~');
  assert.equal(emulator.encode({ Paste: '\x1b' }), '');
});

test('hostile output keeps memory and time within limits', () => {
  const { emulator, show } = terminal(100, 50, 1000);
  const started = Date.now();
  // A string and a sequence that never end, marks without end, counts
  // without limit, and a style for every character.
  emulator.write(`\x1b]0;${'x'.repeat(5e6)}`);
  assert.ok(emulator['osc'].length <= 300);
  emulator.write(`\x1b\\\x1b[${'1;'.repeat(1e6)}m`);
  assert.ok(emulator['params'].length <= 32);
  emulator.write(`e${'\u0301'.repeat(1e6)}`);
  assert.ok(puts(show()).every((p) => p.text.length <= 100));
  // Marks on characters that are gone are too, and not those of one that stays.
  const marks = terminal(10, 1);
  marks.write(`a\u0302${'\x1b[5Ge\u0301'.repeat(1000)}`);
  assert.equal(marks.grid.screen[0], 'a\u0302   e\u0301');
  assert.ok(marks.emulator['rows'][0]['marked'].length <= 20);
  for (const c of 'ABCDEFGIJKLMPSTXZ@bdr') emulator.write(`y\x1b[99999999999999${c}`);
  let colours = '';
  for (let i = 0; i < 3e5; i++) colours += `\x1b[38;2;${i & 255};${(i >> 8) & 255};${i >> 16}mz`;
  emulator.write(colours);
  emulator.write('\r\n'.repeat(3e5));
  // Nothing was painted meanwhile.
  assert.ok(emulator['left'].length - emulator['leftFrom'] <= 1000);
  show();
  // And as many again as one frame scrolls through the grid.
  emulator.write('\r\n'.repeat(200));
  show();
  assert.ok(emulator['history'].length - emulator['from'] <= 1000);
  assert.ok(emulator['spare'].length <= 100);
  const repeated = terminal(20, 5);
  repeated.write('y\x1b[65535b');
  assert.deepEqual(repeated.grid.screen, ['y'.repeat(20), 'y', '', '', ''], 'a repeat is a line at most');
  assert.ok(Date.now() - started < 10_000, `${Date.now() - started} ms`);
});

test('the history has a limit however its lines are made', () => {
  const runs = ({ emulator }: ReturnType<typeof terminal>) =>
    emulator['history'].reduce((sum, line) => sum + (line?.runs.length ?? 0), 0);
  // A colour of its own for every cell: 300,000 of them.
  const colours = terminal(2000, 2, 10_000);
  for (let line = 0; line < 150; line++) {
    let text = `${line} `;
    for (let i = text.length; i < 2000; i++) text += `\x1b[38;2;${line};${i >> 8};${i & 255}mz`;
    colours.write(`${text}\x1b[m\r\n`);
  }
  assert.ok(runs(colours) <= 200_000, `${runs(colours)} runs`);
  assert.equal(runs(colours), colours.emulator['runs']);
  let styles = 0;
  for (const row of colours.emulator['styles'].values()) styles += row.size;
  assert.ok(styles <= 4096, `${styles} styles`);
  // The oldest went first.
  colours.emulator.catchUp();
  colours.show();
  assert.match(colours.grid.past.at(-1)!, /^148 z/);
  assert.ok(colours.grid.past.length >= 75 && colours.grid.past.length <= 101, `${colours.grid.past.length} lines`);

  // The grid does not know of that limit: when lines go that it still has, it is said.
  const letters = terminal(2000, 2, 10_000);
  let dropped = 0;
  for (let line = 0; line < 130; line++) {
    letters.write(`${'\u05d0'.repeat(2000)}\r\n`);
    const lines = letters.emulator['history'].length - letters.emulator['from'];
    if (letters.emulator.behind) {
      dropped++;
      letters.emulator.catchUp();
      letters.show();
    }
    assert.equal(letters.grid.past.length, lines, `line ${line}`);
  }
  // Not for each line that follows: that would send the whole history each time.
  assert.ok(dropped > 0 && dropped < 3, `${dropped} times`);

  // Lines that wait to be painted take the room of whole rows: the oldest go, and all before them.
  const waiting = terminal(2000, 2, 10_000);
  waiting.write('older\r\n\r\n\r\n');
  for (let line = 0; line < 3000; line++) waiting.emulator.write(`${line}\r\n`);
  const rows = waiting.emulator['left'].length - waiting.emulator['leftFrom'];
  assert.ok(rows > 1000 && rows * 2000 <= 3 << 20, `${rows} rows`);
  // However many lines a frame may scroll, some are missing: it says so.
  waiting.show(10_000);
  assert.equal(waiting.emulator.behind, true);
  waiting.emulator.catchUp();
  waiting.show();
  assert.deepEqual(
    waiting.grid.past,
    Array.from({ length: rows }, (_, i) => `${2999 - rows + i}`)
  );
  // Rows stay as wide as they were: a narrower screen does not make room for more.
  const { emulator } = terminal(2000, 2000, 10_000);
  emulator.resize(80, 2000);
  emulator.write('\r\n'.repeat(3700));
  const cells = emulator['left'].reduce((sum, row) => sum + (row?.columns ?? 0), 0);
  assert.ok(cells > 3e6 && cells <= 3 << 20, `${cells} cells`);
  assert.equal(cells, emulator['waiting']);
  emulator.clear();
  assert.equal(emulator['waiting'], 0);
});

test('keys are what xterm sends', () => {
  const { emulator } = terminal();
  const key = (k: Key, modifiers = 0) => emulator.encode({ Key: { key: k, modifiers } });
  const [shift, control, alt] = [1, 2, 4];
  assert.equal(emulator.encode({ Text: 'é漢' }), 'é漢');
  assert.deepEqual(
    [key('Enter'), key('Backspace'), key('Tab'), key('Tab', shift), key('Escape'), key('Space', control)],
    ['\r', '\x7f', '\t', '\x1b[Z', '\x1b', '\0']
  );
  assert.deepEqual(
    [key({ Character: 'c' }, control), key({ Character: '[' }, control), key({ Character: 'b' }, alt)],
    ['\x03', '\x1b', '\x1bb']
  );
  assert.deepEqual(
    [key('ArrowUp'), key('ArrowUp', shift | control), key('Home'), key('Delete'), key('PageUp')],
    ['\x1b[A', '\x1b[1;6A', '\x1b[H', '\x1b[3~', '\x1b[5~']
  );
  assert.deepEqual(
    [key({ F: 1 }), key({ F: 5 }), key({ F: 12 }, shift), key({ F: 1 }, control)],
    ['\x1bOP', '\x1b[15~', '\x1b[24;2~', '\x1b[1;5P']
  );
  emulator.write('\x1b[?1h');
  assert.equal(key('ArrowUp'), '\x1bOA');
  emulator.write('\x1bc');
  assert.equal(key('ArrowUp'), '\x1b[A');
});

test('the focus and the mouse are reported only when asked for', () => {
  const { emulator } = terminal();
  const pointer = (action: CellPointerAction, modifiers = 0) =>
    emulator.encode({ Pointer: { action, row: 2, column: 4, modifiers } });
  assert.deepEqual([emulator.mouse, pointer({ Press: 'Primary' }), emulator.encode({ Focus: true })], [0, '', '']);
  emulator.write('\x1b[?1004h\x1b[?1000h');
  assert.equal(emulator.encode({ Focus: false }), '\x1b[O');
  assert.equal(pointer({ Press: 'Primary' }), '\x1b[M %#');
  assert.equal(pointer({ Move: { held: 'Primary' } }), '');
  emulator.write('\x1b[?1002h\x1b[?1006h');
  assert.equal(emulator.mouse, 1002);
  assert.deepEqual(
    [pointer({ Press: 'Secondary' }, 2), pointer({ Move: { held: 'Primary' } }), pointer({ Release: 'Primary' })],
    ['\x1b[<18;5;3M', '\x1b[<32;5;3M', '\x1b[<0;5;3m']
  );
  emulator.write('\x1b[?1002l');
  assert.equal(emulator.mouse, 0);
});

test('clear leaves the line with the cursor', () => {
  const t = terminal(20, 3);
  t.write('1\r\n2\r\n3\r\n$ ls');
  t.emulator.clear();
  t.show();
  assert.deepEqual([t.grid.past, t.grid.screen, t.grid.cursor?.row], [[], ['$ ls', '', ''], 0]);
});
