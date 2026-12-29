/** The desktop entry point, loaded by Aluminium's Node host: see bin/appliance-shell.mjs. */

import { readBuild } from './build.ts';
import { DemoHost } from './demo-host.ts';
import { DesktopHost } from './desktop-host.ts';
import { app } from './ui.ts';
import { whenToEnd } from './windows.ts';

const { APPLIANCE_SHELL_DEMO: demo, APPLIANCE_CLI: cli } = process.env;
// An edited copy lies elsewhere, and is part of the same Appliance.
const build = readBuild(process.env.APPLIANCE_SHELL_ROOT);
const host = demo
  ? new DemoHost(undefined, undefined, build.changeable)
  : new DesktopHost({ cli: cli ? (JSON.parse(cli) as string[]) : undefined, ...build });
const desk = app(host, { mac: process.platform === 'darwin' });
whenToEnd(() => desk.close());
