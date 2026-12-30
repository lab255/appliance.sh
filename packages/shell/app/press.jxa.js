// For both.test.mjs: presses a button or a link in the front window of a program,
// also in a page. Each name is how one begins, and the first one that is there is
// pressed. Prints that name, or else what there is.
//
//   osascript -l JavaScript press.jxa.js <process> <name>…
/* global Application */

// By its number each time: the launcher and the earlier desktop have the same name.
// eslint-disable-next-line @typescript-eslint/no-unused-vars -- osascript calls it.
function run([process, ...wanted]) {
  const its = Application('System Events').processes.whose({ unixId: Number(process) })[0];
  const found = [];
  const seen = [];
  const say = (one, what) => {
    try {
      return one[what]();
    } catch {
      return null;
    }
  };
  const look = (place, depth) => {
    const all = place.uiElements;
    const roles = say(all, 'role') ?? [];
    roles.forEach((role, at) => {
      const one = all[at];
      if (role === 'AXButton' || role === 'AXLink' || role === 'AXStaticText') {
        const names = ['title', 'description', 'help', 'value']
          .map((what) => say(one, what))
          .filter((name) => typeof name === 'string' && name);
        seen.push(`${'  '.repeat(depth)}${role}: ${names.join(' | ')}`);
        if (role !== 'AXStaticText') found.push({ one, names });
      } else seen.push(`${'  '.repeat(depth)}${role}`);
      if (role !== 'AXButton' && depth < 40) look(one, depth + 1);
    });
  };
  look(its.windows[0], 0);
  for (const name of wanted) {
    const { one } = found.find(({ names }) => names.some((each) => each.startsWith(name))) ?? {};
    if (!one) continue;
    one.actions.byName('AXPress').perform();
    return `pressed ${name}`;
  }
  return seen.join('\n');
}
