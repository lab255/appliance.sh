#!/usr/bin/env node
// Makes an app that takes the place of the earlier desktop in the tests of the
// package with both: the released app, with app/stand-in as its program and
// without its updater. Run scripts/package.mjs first, which gets the released one.
//
//   node app/stand-in.mjs     prints where it is, for `--inside`

import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const place = fileURLToPath(new URL('../.package/', import.meta.url));
const { version } = JSON.parse(readFileSync(join(place, 'programs.json'), 'utf8'));
const app = join(place, 'stand-in/Appliance.app');
const run = (command, ...args) => execFileSync(command, args, { stdio: ['ignore', 'ignore', 'inherit'] });
rmSync(dirname(app), { recursive: true, force: true });
mkdirSync(dirname(app));
const released = join(place, 'cache', `v${version}`, 'Appliance.app');
// Since there is one app with both, it is in there.
const inside = join(released, 'Contents/Helpers/Appliance.app');
run('cp', '-Rc', existsSync(inside) ? inside : released, app);
// What the release says about Apple's check is not about this one.
rmSync(join(app, 'Contents/CodeResources'), { force: true });
const source = fileURLToPath(new URL('stand-in/main.swift', import.meta.url));
run('swiftc', '-target', 'arm64-apple-macos11.0', source, '-o', join(app, 'Contents/MacOS/appliance-desktop'));
// The one that is inside a released app has it already.
run('plutil', '-replace', 'ApplianceInside', '-bool', 'true', join(app, 'Contents/Info.plist'));
run('codesign', '--force', '--options', 'runtime', '--sign', '-', '--identifier', 'sh.appliance.desktop', app);
console.log(app);
