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
import { mayChange, windowsFor } from '../src/applets.ts';
import { BrowserAsks } from '../src/browser-asks.ts';
import { BrowserUse } from '../src/browser-use.ts';
import { readBuild } from '../src/build.ts';
import { lookEachDay } from '../src/newer.ts';
import { copyIn, edited } from '../src/self-files.ts';
import { ASK, LEAVE, readPrefs, turnOffChanges } from '../src/windows.ts';
import { takeLock } from './lock.mjs';
import { whenGone } from './parent.mjs';

const APPLETS = ['catalogue', 'workspace'];
const { changeable, both, release } = readBuild();
const OPTIONS = ['--demo', ...(changeable !== 'never' ? ['--original', '--no-plugins'] : [])];
const args = process.argv.slice(2);
const wanted = args.filter((arg) => APPLETS.includes(arg));
if (args.some((arg) => ![...APPLETS, ...OPTIONS].includes(arg)) || wanted.length > 1) {
  console.log(`Usage: appliance-shell [catalogue | workspace] ${OPTIONS.map((option) => `[${option}]`).join(' ')}
  catalogue   only get and use apps
  workspace   only build projects
  --demo      sample data, runs nothing${
    changeable !== 'never'
      ? `
  --original  undo every edit made to Appliance's own source${
    changeable === 'asked' ? ', and turn changes off in Settings' : ''
  }
  --no-plugins  open without running the code of plugins, for this time`
      : ''
  }`);
  process.exit(args.some((arg) => arg === '-h' || arg === '--help') ? 0 : 2);
}
const root = fileURLToPath(new URL('..', import.meta.url));
const original = `${root}src`;
/** Ending badly this soon counts as not starting. */
const SOON = 15_000;
/** How a program ends that made a mistake, and was not made to end. */
const CRASHES = ['SIGABRT', 'SIGBUS', 'SIGFPE', 'SIGILL', 'SIGSEGV', 'SIGTRAP'];

/** What the first windows say. */
let first;
/** No edited copy and no code of plugins until this ends, whatever the settings say. */
let originalOnly = false;
if (args.includes('--original')) {
  // Here, as neither an edited copy nor a plugin has a say in it: with the switch
  // in Settings on, either could keep a person from turning it off.
  try {
    await turnOffChanges();
  } catch {
    // This is the way back, so it opens all the same, and without what the switch lets in.
    originalOnly = true;
    first =
      'Your change wasn’t saved, so changes to Appliance may be on again the next time. This time it is the original, and plugins with code don’t run. You can turn changes off in Settings.';
  }
  rmSync(copyIn(), { recursive: true, force: true });
}

// A packaged app's launcher. Not for what is started from a window.
const launcher = Number(process.env.APPLIANCE_SHELL_LAUNCHER);
delete process.env.APPLIANCE_SHELL_LAUNCHER;
const lock = takeLock();

/** The open windows, by process. `applet` is null for one with both. */
const windows = new Map();
const requests = mkdtempSync(join(tmpdir(), 'appliance-shell-'));
let leaving = false;
let isEnding = false;
let worst = 0;

/** For browsers. On Windows another program could have its port at the same time. With sample data there is nothing to use. */
const asks = new BrowserAsks(() => leaving || open('catalogue'));
const browsers = process.platform === 'win32' || args.includes('--demo') ? null : new BrowserUse({ asks, lock });

/** `retry`: it is opened again after it crashed. */
function open(applet, note, useCopy = true, retry = false) {
  // As it is now: it may have been turned on or off since the last window.
  const copy = useCopy && !originalOnly && mayChange(changeable, readPrefs()) ? edited(original) : null;
  if (copy === 'outdated') {
    note = 'Appliance was updated, so your changes to it are not in use. They were made for the version before.';
  }
  const folder = copy?.folder ?? original;
  const began = Date.now();
  const child = spawn(process.execPath, [...process.execArgv, `${root}bin/window.mjs`, `${folder}/desktop.ts`], {
    // LEAVE is what it is told to end by: see `whenToEnd`. A window keeps the lock
    // too, as it can be there a little longer than this.
    stdio: ['inherit', 'inherit', 'inherit', 'pipe', browsers ? 'pipe' : 'ignore', ...(lock ? [lock] : [])],
    env: {
      ...process.env,
      APPLIANCE_SHELL_ROOT: root,
      APPLIANCE_SHELL_KEEPER: String(process.pid),
      APPLIANCE_SHELL_REQUESTS: requests,
      APPLIANCE_SHELL_APPLET: applet ?? '',
      APPLIANCE_SHELL_NOTE: note ?? '',
      ...(lock ? { APPLIANCE_SHELL_LOCK: '5' } : {}),
      ...(both && launcher ? { APPLIANCE_SHELL_SWITCH: '1' } : {}),
      ...(browsers ? { APPLIANCE_SHELL_ASKS: '1' } : {}),
      ...(args.includes('--demo') ? { APPLIANCE_SHELL_DEMO: '1' } : {}),
      ...(args.includes('--no-plugins') ? { APPLIANCE_SHELL_PLAIN: '1' } : {}),
      ...(originalOnly ? { APPLIANCE_SHELL_ORIGINAL: '1' } : {}),
    },
  });
  // It can be gone already.
  child.stdio[LEAVE].on('error', () => {});
  const window = { child, applet, again: false };
  windows.set(child.pid, window);
  if (browsers) asks.add(child.stdio[ASK], () => window.applet);
  child.on('exit', (code, signal) => {
    windows.delete(child.pid);
    if (leaving) return finish();
    if (window.again) return open(window.applet);
    if (window.closed) return finish();
    const soon = Date.now() - began < SOON;
    if (code !== 0 && copy?.folder && soon) {
      const why = 'Your edited Appliance did not start, so this is the original. The edits are kept.';
      return open(window.applet, why, false);
    }
    // While there is another window, nobody else would say so.
    if ((code || CRASHES.includes(signal)) && windows.size && !(retry && soon)) {
      return open(window.applet, 'This window ended unexpectedly, so it was opened again.', useCopy, true);
    }
    worst = Math.max(worst, code ?? 1);
    finish();
  });
}

/** Ends this too if no window is left. */
async function finish() {
  if (windows.size || isEnding) return;
  leaving = isEnding = true;
  rmSync(requests, { recursive: true, force: true });
  // Its port is let go of by then, for when Appliance is opened again.
  await browsers?.stop();
  process.exit(worst);
}

function leave() {
  leaving = true;
  for (const window of windows.values()) end(window);
  finish();
}

/** It stops what it started first, and is made to end if it doesn't. */
function end({ child }) {
  child.stdio[LEAVE].end();
  setTimeout(() => child.kill(), 1000).unref();
  setTimeout(() => child.kill('SIGKILL'), 3000).unref();
}
process.on('SIGUSR2', () => {
  // A window that is opened now would not be closed with the others.
  if (leaving) return;
  for (const [pid, window] of [...windows]) {
    const file = join(requests, String(pid));
    if (!existsSync(file)) continue;
    const { do: what, applet, self, every } = JSON.parse(readFileSync(file, 'utf8'));
    rmSync(file);
    if (what === 'switch') {
      if (both && launcher && process.ppid === launcher) process.kill(launcher, 'SIGUSR2');
      continue;
    }
    window.applet = self;
    if (what === 'reopen') {
      for (const each of every ? windows.values() : [window]) {
        each.again = true;
        end(each);
      }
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
  process.on(signal, leave);
}
if (launcher) {
  // It ended before this one began.
  if (process.ppid !== launcher) leave();
  whenGone(launcher, leave);
  // Only the app that people get from the website.
  if (both && release && !args.includes('--demo')) lookEachDay(release.version);
}
if (!leaving) {
  const { browser } = readPrefs();
  if (browser) browsers?.turn(browser === 'on');
  for (const applet of wanted.length ? wanted : windowsFor(readPrefs())) open(applet, first);
}
