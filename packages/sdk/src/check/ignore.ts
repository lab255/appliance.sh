/* What a `.dockerignore` leaves out, by the rules that Docker has for it. */

/** Takes the places in a path that a part of a pattern can begin at, and gives back where it can end. */
type Step = (path: string, from: number[]) => number[];

interface Rule {
  steps: Step[];
  /** `!`: takes back what a rule before it leaves out. */
  isKept: boolean;
}

const one =
  (fits: (character: string) => boolean): Step =>
  (path, from) =>
    from.filter((at) => at < path.length && fits(path[at])).map((at) => at + 1);

/** `*`: any letters of one name, or none. */
const inName: Step = (path, from) => {
  const places = new Set<number>();
  for (const start of from) {
    for (let at = start; !places.has(at); at += 1) {
      places.add(at);
      if (at === path.length || path[at] === '/') break;
    }
  }
  return [...places];
};

/** `**` and a slash: any folders, or none. */
const folders: Step = (path, from) => {
  const places = new Set(from);
  for (let at = Math.min(...from) + 1; at <= path.length; at += 1) if (path[at - 1] === '/') places.add(at);
  return [...places];
};

/** `**` at the end. */
const rest: Step = (path) => [path.length];

/** One after the other, without a regular expression: a pattern can come from somebody else. */
function stepsOf(pattern: string): Step[] | undefined {
  const steps: Step[] = [];
  for (let at = 0; at < pattern.length; at += 1) {
    const character = pattern[at];
    if (character === '*' && pattern[at + 1] === '*') {
      while (pattern[at + 1] === '*') at += 1;
      if (pattern[at + 1] === '/') at += 1;
      steps.push(at + 1 >= pattern.length ? rest : folders);
    } else if (character === '*') steps.push(inName);
    else if (character === '?') steps.push(one((other) => other !== '/'));
    else if (character === '[') {
      const end = pattern.indexOf(']', at + 2);
      if (end < 0) return undefined;
      try {
        const set = new RegExp(`^${pattern.slice(at, end + 1)}$`);
        steps.push(one((other) => other !== '/' && set.test(other)));
      } catch {
        return undefined;
      }
      at = end;
    } else {
      if (character === '\\') at += 1;
      const same = pattern[at];
      steps.push(one((other) => other === same));
    }
  }
  return steps;
}

/** The path as Docker reads it: without `.`, `..`, and a slash at either end. */
function clean(pattern: string): string {
  const parts: string[] = [];
  for (const part of pattern.split('/')) {
    if (part === '..') parts.pop();
    else if (part && part !== '.') parts.push(part);
  }
  return parts.join('/');
}

function rulesOf(text: string): Rule[] {
  return text
    .replace(/^\ufeff/, '')
    .split('\n')
    .filter((line) => !line.startsWith('#'))
    .flatMap((line) => {
      const isKept = line.trim().startsWith('!');
      const pattern = clean(
        line
          .trim()
          .slice(isKept ? 1 : 0)
          .trim()
      );
      const steps = pattern ? stepsOf(pattern) : undefined;
      // A pattern that cannot be read leaves nothing out.
      return steps ? [{ steps, isKept }] : [];
    });
}

const fits = ({ steps }: Rule, path: string): boolean =>
  steps.reduce((places, step) => (places.length ? step(path, places) : places), [0]).includes(path.length);

export interface Ignored {
  /** Whether a file or a folder is left out. */
  has(path: string): boolean;
  /** Whether nothing in a folder that is left out can be taken back. */
  isWhole: boolean;
}

export function ignoredBy(text: string): Ignored {
  const rules = rulesOf(text);
  return {
    isWhole: !rules.some(({ isKept }) => isKept),
    has: (path) => {
      const parts = path.split('/');
      const places = parts.map((_, index) => parts.slice(0, index + 1).join('/'));
      let isOut = false;
      for (const rule of rules) if (rule.isKept === isOut && places.some((place) => fits(rule, place))) isOut = !isOut;
      return isOut;
    },
  };
}
