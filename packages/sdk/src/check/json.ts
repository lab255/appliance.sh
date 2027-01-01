import { visible } from './quote';

export interface JsonMistake {
  line: number;
  column: number;
  /** What is wrong there and what to do, in words that follow a colon. */
  reason: string;
}

class Mistake extends Error {
  constructor(
    readonly at: number,
    readonly reason: string
  ) {
    super(reason);
  }
}

/**
 * Where a text stops being JSON, and why. The parsers of Node and Bun say it
 * in different words, and Bun's does not say where. Call it when the parser
 * refused the text; it gives undefined when it finds nothing either.
 */
export function jsonMistake(text: string): JsonMistake | undefined {
  try {
    read(text);
    return undefined;
  } catch (error) {
    if (!(error instanceof Mistake)) return undefined; // nested too deep for this reader
    const before = text.slice(0, error.at).split(/\r\n|\n|\r/);
    return { line: before.length, column: before[before.length - 1].length + 1, reason: error.reason };
  }
}

function read(text: string): void {
  let at = 0;
  const fail = (reason: string, where = at): never => {
    throw new Mistake(where, reason);
  };
  const word = () => visible(/^[\p{L}\p{N}_$.+-]{1,40}/u.exec(text.slice(at, at + 80))?.[0] ?? '');

  const space = () => {
    while (at < text.length && ' \t\r\n'.includes(text[at])) at += 1;
    if (text.startsWith('//', at) || text.startsWith('/*', at))
      fail('a comment begins there. Remove it: JSON has none.');
  };

  const string = () => {
    const start = at;
    at += 1;
    for (; text[at] !== '"'; at += 1) {
      if (at >= text.length || text[at] === '\n' || text[at] === '\r') {
        fail('the text that begins there has no closing " on its line.', start);
      }
      if (text[at] < ' ') fail('a tab or another hidden character is in a text. Remove it, or write \\t for a tab.');
      if (text[at] !== '\\') continue;
      if (!/^\\(?:["\\/bfnrt]|u[\da-fA-F]{4})/.test(text.slice(at, at + 6))) {
        fail('a single \\ is in a text. Write two: \\\\.');
      }
      at += 1;
    }
    at += 1;
  };

  const key = () => {
    if (text[at] === '"') return string();
    if (at >= text.length) fail('the file ends too early. A closing } is missing.');
    if (text[at] === "'") fail('the name of a field needs double quotes ("), not single ones.');
    if (text[at] === ',') fail('there is one comma too many. Remove it.');
    const name = word();
    fail(
      name ? `the name of a field needs double quotes: "${name}".` : 'the name of a field is missing, in double quotes.'
    );
  };

  const list = (close: '}' | ']', item: () => void) => {
    at += 1;
    space();
    if (text[at] === close) {
      at += 1;
      return;
    }
    for (;;) {
      item();
      space();
      if (text[at] === close) break;
      if (at >= text.length) fail(`the file ends too early. A closing ${close} is missing.`);
      if (text[at] !== ',') fail(`a comma or a closing ${close} is missing before this place.`);
      const comma = at;
      at += 1;
      space();
      if (text[at] === close) fail(`there is a comma before the closing ${close}. Remove it.`, comma);
    }
    at += 1;
  };

  const value = (): void => {
    space();
    const character = text[at];
    if (character === undefined) fail('the file ends too early. A value is missing.');
    if (character === '"') return string();
    if (character === '[') return list(']', value);
    if (character === '{') {
      return list('}', () => {
        key();
        space();
        if (text[at] !== ':') fail('a colon is missing between a name and its value.');
        at += 1;
        value();
      });
    }
    const plain = /^(?:true|false|null|-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?)(?![\w.+-])/.exec(
      text.slice(at, at + 400)
    );
    if (plain) {
      at += plain[0].length;
      return;
    }
    if (character === "'") fail('a text needs double quotes ("), not single ones.');
    if (character === ',' || character === '}' || character === ']') fail('a value is missing.');
    const name = word();
    fail(name ? `a text needs double quotes: "${name}".` : 'a character stands there that JSON does not know.');
  };

  if (text.startsWith('\ufeff')) fail('the file begins with a hidden mark. Save it as UTF-8 without BOM.');
  space();
  if (at >= text.length) fail('the file is empty.');
  value();
  space();
  if (at < text.length) fail('something follows after the end. Remove it.');
}
