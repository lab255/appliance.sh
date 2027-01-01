// Line breaks, escape codes, what turns the direction of the text around, and
// letters that look like nothing. A file can come from somebody else.
const HIDDEN = /[\p{Cc}\p{Cf}\p{Co}\p{Cs}\p{Zl}\p{Zp}\p{Default_Ignorable_Code_Point}\u2800]/gu;
const LONGEST = 40;

/** Text from a file, on one line and with nothing hidden in it. */
export const visible = (text: string): string =>
  text.replace(HIDDEN, (character) => `\\u{${character.codePointAt(0)!.toString(16)}}`);

const cut = (text: string): string => {
  const characters = [...text.slice(0, 2 * LONGEST + 2)];
  return characters.length > LONGEST ? `${characters.slice(0, LONGEST).join('')}…` : text;
};

/** A value from a file, as it stands there: text in quotes, and cut when it is long. */
export function quote(value: unknown): string {
  if (typeof value === 'string') return `"${visible(cut(value))}"`;
  return visible(cut(JSON.stringify(value) ?? String(value)));
}

/** A field as it is written in code: `ports[0].guest`, `env["my name"]`. */
export function fieldPath(path: readonly PropertyKey[]): string {
  return path.reduce<string>((text, key) => {
    if (typeof key === 'number') return `${text}[${key}]`;
    const name = String(key);
    if (!/^[\w$/-]+$/.test(name)) return `${text}[${quote(name)}]`;
    return text ? `${text}.${name}` : name;
  }, '');
}
