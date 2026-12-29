#!/usr/bin/env node
// Opens Appliance on this computer's own controls: the Catalogue, the
// Workspace, or both, in one window or two as was chosen in Settings.
//
// Each window runs in a process of its own, so that this one can open it again
// after an edit, and can open the original when an edited copy does not start.

import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { windowsFor } from '../src/applets.ts';
import { readBuild } from '../src/build.ts';
import { copyIn, edited } from '../src/self-files.ts';
import { readPrefs } from '../src/windows.ts';

const APPLETS = ['catalogue', 'workspace'];
const { changeable } = readBuild();
// Of what runs as part of Appliance, a packaged app has only what it was built with.
const OPTIONS = ['--demo', ...(changeable ? ['--original', '--no-plugins'] : [])];
const args = process.argv.slice(2);
const wanted = args.filter((arg) => APPLETS.includes(arg));
if (args.some((arg) => ![...APPLETS, ...OPTIONS].includes(arg)) || wanted.length > 1) {
  console.log(`Usage: appliance-shell [catalogue | workspace] ${OPTIONS.map((option) => `[${option}]`).join(' ')}
  catalogue   only get and use apps
  workspace   only build projects
  --demo      sample data, runs nothing${
    changeable
      ? `
  --original  undo every edit made to Appliance's own source
  --no-plugins  open without running the code of plugins, for this time`
      : ''
  }`);
  process.exit(args.some((arg) => arg === '-h' || arg === '--help') ? 0 : 2);
}
const root = fileURLToPath(new URL('..', import.meta.url));
const original = `${root}src`;
/** Ending badly this soon counts as not starting. */
const SOON = 15_000;

if (args.includes('--original')) rmSync(copyIn(), { recursive: true, force: true });

/** The open windows, by process. `applet` is null for one with both. */
const windows = new Map();
const requests = mkdtempSync(join(tmpdir(), 'appliance-shell-'));
let leaving = false;
let worst = 0;

function open(applet, note, useCopy = true) {
  const copy = useCopy && changeable ? edited(original) : null;
  if (copy === 'outdated') {
    note = 'Appliance was updated, so your changes to it are not in use. They were made for the version before.';
  }
  const folder = copy?.folder ?? original;
  const began = Date.now();
  const child = spawn(process.execPath, [`${root}bin/window.mjs`, `${folder}/desktop.ts`], {
    stdio: 'inherit',
    env: {
      ...process.env,
      APPLIANCE_SHELL_ROOT: root,
      APPLIANCE_SHELL_KEEPER: String(process.pid),
      APPLIANCE_SHELL_REQUESTS: requests,
      APPLIANCE_SHELL_APPLET: applet ?? '',
      APPLIANCE_SHELL_NOTE: note ?? '',
      ...(args.includes('--demo') ? { APPLIANCE_SHELL_DEMO: '1' } : {}),
      ...(args.includes('--no-plugins') ? { APPLIANCE_SHELL_PLAIN: '1' } : {}),
    },
  });
  const window = { child, applet, again: false };
  windows.set(child.pid, window);
  child.on('exit', (code) => {
    windows.delete(child.pid);
    if (window.again && !leaving) return open(window.applet);
    if (!leaving && !window.closed && code !== 0 && copy?.folder && Date.now() - began < SOON) {
      const why = 'Your edited Appliance did not start, so this is the original. The edits are kept.';
      return open(window.applet, why, false);
    }
    if (!window.closed && !leaving) worst = Math.max(worst, code ?? 1);
    if (windows.size) return;
    rmSync(requests, { recursive: true, force: true });
    process.exit(worst);
  });
}

function end({ child }) {
  child.kill();
  setTimeout(() => child.kill('SIGKILL'), 3000).unref();
}
process.on('SIGUSR2', () => {
  for (const [pid, window] of [...windows]) {
    const file = join(requests, String(pid));
    if (!existsSync(file)) continue;
    const { do: what, applet, self } = JSON.parse(readFileSync(file, 'utf8'));
    rmSync(file);
    window.applet = self;
    if (what === 'reopen') {
      window.again = true;
      end(window);
    } else if (what === 'open') {
      if (![...windows.values()].some((other) => other.applet === applet)) open(applet);
    } else if (what === 'alone') {
      for (const other of windows.values()) {
        if (other === window) continue;
        other.closed = true;
        end(other);
      }
    }
  }
});
for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) {
  process.on(signal, () => {
    leaving = true;
    for (const window of windows.values()) end(window);
  });
}
for (const applet of wanted.length ? wanted : windowsFor(readPrefs())) open(applet);
