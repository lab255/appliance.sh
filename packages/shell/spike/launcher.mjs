// Experiment only. The real program, `appliance-shell --demo`, and the way its
// windows ask it to open another. HOME must be a folder made for this.
//   node spike/launcher.mjs <out>

import { spawn } from 'node:child_process';
import { cpSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { digest, readSource } from '../src/self-files.ts';

const out = process.argv[2];
const root = fileURLToPath(new URL('..', import.meta.url));
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const tool = (pid, ...args) =>
  new Promise((resolve) => {
    let said = '';
    const child = spawn(process.execPath, [join(root, 'spike/window.mjs'), String(pid), ...args]);
    for (const stream of [child.stdout, child.stderr]) stream.on('data', (d) => (said += d));
    child.on('close', (code) => resolve({ ok: code === 0, said: said.trim() }));
  });
let failed = false;
const check = (what, ok) => {
  failed ||= !ok;
  console.log(`${ok ? 'PASS' : 'FAIL'} ${what}`);
};

async function open(name, ...args) {
  const opened = [];
  let said = '';
  const child = spawn(process.execPath, [join(root, 'bin/appliance-shell.mjs'), ...args], {
    env: { ...process.env, SPIKE_PIDS: '1' },
  });
  for (const stream of [child.stdout, child.stderr])
    stream.on('data', (d) => {
      said += d;
      for (const [, pid, applet] of String(d).matchAll(/window (\d+) (\w*)/g)) opened.push({ pid, applet });
    });
  await wait(9000);
  check(`${name}: the program is still running`, child.exitCode === null);
  for (const { pid, applet } of opened) {
    const { ok, said } = await tool(pid, 'shot', join(out, `00-${name}-${applet || 'both'}.png`));
    check(`${name}: a window for ${applet || 'both'} ${said}`, ok);
  }
  child.kill();
  await wait(2500);
  for (const { pid } of opened) {
    let alive = true;
    try {
      process.kill(Number(pid), 0);
    } catch {
      alive = false;
    }
    check(`${name}: its window closed with it`, !alive);
    if (alive) process.kill(Number(pid), 'SIGKILL');
  }
  if (said.trim()) console.log(said.trim());
  return opened;
}

// Appliance's own edited copy says which process each window is, and in the
// second run the Catalogue asks for the Workspace, as Settings does.
function copy(more) {
  const to = join(homedir(), '.appliance/shell-desktop');
  mkdirSync(to, { recursive: true });
  cpSync(join(root, 'src'), join(to, 'src'), { recursive: true });
  const desktop = readFileSync(join(root, 'src/desktop.ts'), 'utf8');
  writeFileSync(
    join(to, 'src/desktop.ts'),
    `${desktop}\nconsole.log('window ' + process.pid + ' ' + (process.env.APPLIANCE_SHELL_APPLET ?? ''));\n${more}`
  );
  writeFileSync(join(to, 'base'), digest(readSource(join(root, 'src'))));
}
copy('');
check('--demo opens one window', (await open('demo', '--demo')).length === 1);
copy(`import { request } from './windows.ts';
if (process.env.APPLIANCE_SHELL_APPLET === 'catalogue') request({ do: 'open', applet: 'workspace', self: 'catalogue' }, 2000);\n`);
check('a window had the program open a second', (await open('second', 'catalogue', '--demo')).length === 2);
process.exit(failed ? 1 : 0);
