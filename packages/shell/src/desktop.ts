/** The desktop entry point, loaded by Aluminium's Node host: see bin/appliance-shell.mjs. */

import { readBuild } from './build.ts';
import { DemoHost } from './demo-host.ts';
import { DesktopHost } from './desktop-host.ts';
import { app } from './ui.ts';

const { APPLIANCE_SHELL_DEMO: demo, APPLIANCE_CLI: cli } = process.env;
const { changeable } = readBuild();
const host = demo
  ? new DemoHost(undefined, undefined, changeable)
  : new DesktopHost({ cli: cli ? (JSON.parse(cli) as string[]) : undefined, changeable });
app(host, { mac: process.platform === 'darwin' });
