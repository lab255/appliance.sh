/** The terminal emulator, against a model of the grid that takes its edits. */

import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { CellCursor, CellEdit, CellPointerAction, Key } from 'aluminium/wire.js';
import { charWidth, Emulator } from '../src/terminal.ts';

interface Line {
  cells: string[];
  wrapped: boolean;
}

/** What Aluminium's core does with `CellEdit`s, as far as the emulator uses them. */
class Grid {
  readonly columns: number;
  readonly rows: number;
  lines: Line[];
  history: Line[] = [];
  cursor: CellCursor | null = null;
  title = '';
  echo = false;

  constructor(columns: number, rows: number) {
    this.columns = columns;
    this.rows = rows;
    this.lines = Array.from({ length: rows }, () => this.blank());
  }
  blank(): Line {
    return { cells: new Array(this.columns).fill(' '), wrapped: false };
  }
  static text(line: Line): string {
    return line.cells.join('').trimEnd();
  }
  apply(edits: CellEdit[]): void {
    this.echo = false;
    for (const edit of edits) {
      if (edit === 'Echo') {
        this.echo = true;
        continue;
      }
      assert.ok(typeof edit === 'object', `unexpected edit ${JSON.stringify(edit)}`);
      if ('Put' in edit) {
        const { row, column, text } = edit.Put;
        assert.ok(row < this.rows && text !== '', JSON.stringify(edit));
        const { cells } = this.lines[row];
        let x = column;
        for (const char of text) {
          const width = charWidth(char.codePointAt(0)!);
          if (width === 0) {
            cells[cells[x - 1] === '' ? x - 2 : x - 1] += char;
            continue;
          }
          assert.ok(x + width <= this.columns, `past the edge: ${JSON.stringify(edit)}`);
          cells[x] = char;
          if (width === 2) cells[x + 1] = '';
          x += width;
        }
      } else if ('Clear' in edit) {
        const { row, first, end } = edit.Clear;
        this.lines[row].cells.fill(' ', first, end);
        if (first === 0 && end === this.columns) this.lines[row].wrapped = false;
      } else if ('Scroll' in edit) {
        const { top, bottom, by } = edit.Scroll;
        assert.ok(top === 0 && bottom === this.rows && by > 0);
        for (let i = 0; i < by; i++) {
          this.history.push(this.lines.shift()!);
          this.lines.push(this.blank());
        }
      } else if ('Wrapped' in edit) this.lines[edit.Wrapped.row].wrapped = edit.Wrapped.wrapped;
      else if ('Cursor' in edit) this.cursor = edit.Cursor;
      else if ('Title' in edit) this.title = edit.Title;
      else if ('ReplaceHistory' in edit) {
        this.history = edit.ReplaceHistory.map(({ runs, wrapped }) => ({
          cells: [...runs.map(([text]) => text).join('')],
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
  const grid = new Grid(columns, rows);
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
  assert.deepEqual(screen('1\r\n2\r\n3\x1b[2;1H\x1b[Lnew'), ['1', 'new', '2', '3']);
  assert.deepEqual(screen('\x1b(0lqk\x1b(B'), ['┌─┐']);
  assert.deepEqual(screen('ab\x1b[3b'), ['abbbb']);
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

test('random output, painted at random moments, leaves the grid as the emulator', () => {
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
    'e\u0301',
    '\x1bM',
    '\x1b7',
    '\x1b8',
    '\x1b[r',
    '\x1b[?1049h',
    '\x1b[?1049l',
    '\x1b[4h',
    '\x1b[4l',
    '\x1b[m',
    '\x1b[7;31m',
  ];
  const finals = [...'ABCDGHJKLMPSTXZ@bdr'];
  for (let round = 0; round < 300; round++) {
    // A grid painted now and then, and one that is given everything at the end.
    const often = terminal(20, 6, 30);
    const once = terminal(20, 6, 30);
    for (let i = 0; i < 80; i++) {
      const word = random(2)
        ? words[random(words.length)]
        : `\x1b[${random(8)};${random(22)}${finals[random(finals.length)]}`;
      often.emulator.write(word);
      once.emulator.write(word);
      if (random(4) === 0) often.show(random(2) ? undefined : random(8));
      if (random(20) === 0) often.emulator.catchUp();
    }
    often.show();
    once.emulator.repaint();
    once.show();
    assert.deepEqual(often.grid.screen, once.grid.screen, `round ${round}`);
    assert.deepEqual(often.grid.cursor, once.grid.cursor);
    assert.deepEqual(
      often.grid.lines.map((l) => l.wrapped),
      once.grid.lines.map((l) => l.wrapped)
    );
    if (often.emulator.behind) {
      often.emulator.catchUp();
      often.show();
    }
    assert.deepEqual(often.grid.past.slice(-once.grid.past.length || Infinity), once.grid.past, `round ${round}`);
  }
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
  resized(3000, 5000);
  assert.deepEqual([t.emulator['columns'], t.emulator['height']], [2000, 2000], 'limited');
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
  assert.ok(repeated.grid.past.length <= 5, 'a repeat is a screenful at most');
  assert.ok(Date.now() - started < 10_000, `${Date.now() - started} ms`);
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
