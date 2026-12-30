/** What changed between two versions of some files, for a person to read. */

/** A file before and after. Null is a file that is not there. */
export interface Edit {
  file: string;
  before: string | null;
  after: string | null;
}

/** Some lines in a row that are all kept, all taken out or all put in. */
export interface Run {
  is: 'same' | 'out' | 'in';
  lines: string[];
}

const split = (text: string | null) => (text ? text.replace(/\n$/, '').split('\n') : []);

/** The whole of both texts as runs, with the longest set of lines kept. */
export function runs(before: string | null, after: string | null): Run[] {
  const a = split(before);
  const b = split(after);
  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) start++;
  let [endA, endB] = [a.length, b.length];
  while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) [endA, endB] = [endA - 1, endB - 1];
  const [n, m] = [endA - start, endB - start];
  const all: Run[] = [];
  const add = (is: Run['is'], lines: string[]) => {
    if (!lines.length) return;
    if (all.at(-1)?.is === is) all.at(-1)!.lines.push(...lines);
    else all.push({ is, lines });
  };
  add('same', a.slice(0, start));
  if (n * m > 25_000_000) {
    // Too much to compare line by line: all of it is new.
    add('out', a.slice(start, endA));
    add('in', b.slice(start, endB));
  } else {
    // How many lines can be kept from here on, for every pair of places.
    const kept = new Uint32Array((n + 1) * (m + 1));
    const at = (i: number, j: number) => i * (m + 1) + j;
    for (let i = n - 1; i >= 0; i--) {
      for (let j = m - 1; j >= 0; j--) {
        kept[at(i, j)] =
          a[start + i] === b[start + j] ? kept[at(i + 1, j + 1)] + 1 : Math.max(kept[at(i + 1, j)], kept[at(i, j + 1)]);
      }
    }
    for (let [i, j] = [0, 0]; i < n || j < m; ) {
      if (i < n && j < m && a[start + i] === b[start + j]) {
        add('same', [a[start + i]]);
        [i, j] = [i + 1, j + 1];
      } else if (i < n && (j === m || kept[at(i + 1, j)] >= kept[at(i, j + 1)])) add('out', [a[start + i++]]);
      else add('in', [b[start + j++]]);
    }
  }
  add('same', a.slice(endA));
  return all;
}

/** Runs with only a few of the kept lines around each change, and where each part is. */
export function hunks(edit: Edit, around = 3): { line: number; runs: Run[] }[] {
  const found: { line: number; runs: Run[] }[] = [];
  const all = runs(edit.before, edit.after);
  let line = 1;
  all.forEach((run, n) => {
    if (run.is !== 'same') {
      if (!found.length) found.push({ line, runs: [] });
      found.at(-1)!.runs.push(run);
    } else {
      const { lines } = run;
      const first = n === 0;
      const last = n === all.length - 1;
      if (!first && !last && lines.length <= around * 2) found.at(-1)!.runs.push(run);
      else {
        if (!first) found.at(-1)!.runs.push({ is: 'same', lines: lines.slice(0, around) });
        if (!last) {
          const tail = lines.slice(-around);
          found.push({ line: line + lines.length - tail.length, runs: [{ is: 'same', lines: tail }] });
        }
      }
    }
    if (run.is !== 'out') line += run.lines.length;
  });
  return found;
}

/** Characters that make a line read otherwise than it runs, spelled out. */
export const plainly = (line: string) =>
  line.replace(/[\p{Cc}\p{Cf}\u2028\u2029]/gu, (c) => (c === '\t' ? c : `\\u{${c.codePointAt(0)!.toString(16)}}`));

/** The same for a text whose own backslashes are to be told from those: before such a code they are doubled. */
export const spelled = (line: string) => plainly(line.replace(/\\+(?=u\{|(?!\t)[\p{Cc}\p{Cf}\u2028\u2029])/gu, '$&$&'));
