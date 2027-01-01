/** What a command of `appliance runtime` knows. Anything else may be there to limit it, so it is an error. */
export interface KnownOptions {
  flags: readonly string[];
  /** Options that take one value, once. */
  values?: readonly string[];
  /** Options that take one value, and can be there several times. */
  lists?: readonly string[];
}

/** The one app that the command is about, or undefined. Throws before anything is done for a command that is not clear. */
export function appIn(args: string[], { flags, values = [], lists = [] }: KnownOptions): string | undefined {
  const apps: string[] = [];
  const given = new Set<string>();
  for (let index = 0; index < args.length; index += 1) {
    const argument = args[index]!;
    if ([...values, ...lists].includes(argument)) {
      index += 1;
      if (!args[index]?.trim() || args[index]!.startsWith('-')) throw new Error(`${argument} needs a value.`);
      if (values.includes(argument) && given.has(argument)) throw new Error(`${argument} is there more than once.`);
      given.add(argument);
    } else if (!argument.startsWith('-')) apps.push(argument);
    else if (!flags.includes(argument)) throw new Error(`Unknown option: ${argument}`);
  }
  if (apps.length > 1) throw new Error(`One app at a time, but there are ${apps.length}: ${apps.join(' ')}`);
  return apps[0];
}
