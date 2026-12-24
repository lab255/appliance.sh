// Experiment only. What a person does to a window, by its process:
//
//   node window.mjs <pid> shot <file> | click <x> <y> | rightclick <x> <y> | type <text>
//                         key Return|Escape|Submit | resize <w> <h> | tree <file> | prepare
//
// x and y are in the window's frame. `~26` is 26 from the far side.

import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const [pid, what, ...args] = process.argv.slice(2);
const here = (name) => fileURLToPath(new URL(name, import.meta.url));
const run = (command, ...rest) => {
  const { status, stdout, stderr, error } = spawnSync(command, rest, { encoding: 'utf8', timeout: 50_000 });
  if (error || status !== 0) {
    console.error(`${command} ${rest.slice(0, 4).join(' ')}: ${error?.message ?? `${status} ${stderr}`}`);
    process.exit(1);
  }
  return stdout.trim();
};

if (process.platform === 'win32') {
  const out = run(
    'powershell.exe',
    '-NoProfile',
    '-ExecutionPolicy',
    'Bypass',
    '-File',
    here('window.ps1'),
    pid,
    what,
    ...args
  );
  if (out) console.log(out);
} else if (process.platform === 'darwin') {
  const out = run(process.env.WINDOW_MAC, pid, what, ...args);
  if (out) console.log(out);
} else {
  const places = run('xdotool', 'search', '--onlyvisible', '--pid', pid)
    .split('\n')
    .map((id) => {
      const at = Object.fromEntries(
        run('xdotool', 'getwindowgeometry', '--shell', id)
          .split('\n')
          .map((line) => line.split('='))
      );
      return { id, x: +at.X, y: +at.Y, w: +at.WIDTH, h: +at.HEIGHT };
    })
    .sort((a, b) => b.w * b.h - a.w * a.h);
  const [{ id, x, y, w, h }] = places;
  const far = (n, size) => (n[0] === '~' ? size - Number(n.slice(1)) : Number(n));
  if (what === 'prepare') console.log(`windows ${JSON.stringify(places)}`);
  else if (what === 'shot') {
    // From the screen, so that menus and tooltips, windows of their own, are in it.
    run('import', '-window', 'root', '-crop', `${w}x${h}+${x}+${y}`, '+repage', args[0]);
  } else if (what === 'click' || what === 'rightclick') {
    run('xdotool', 'windowfocus', '--sync', id);
    run('xdotool', 'mousemove', '--sync', String(x + far(args[0], w)), String(y + far(args[1], h)));
    run('xdotool', 'click', what === 'click' ? '1' : '3');
  } else if (what === 'type') run('xdotool', 'type', '--delay', '30', args[0]);
  else if (what === 'key') run('xdotool', 'key', args[0] === 'Submit' ? 'ctrl+Return' : args[0]);
  else if (what === 'resize') {
    run('xdotool', 'windowsize', id, args[0], args[1]);
    await new Promise((r) => setTimeout(r, 700));
    console.log(run('xdotool', 'getwindowgeometry', id).replaceAll('\n', ' '));
  } else if (what === 'tree') console.log(run('python3', here('tree.py'), pid, args[0]));
}
