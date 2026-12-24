/** The desktop entry point, loaded by Aluminium's Node host: see bin/appliance-shell.mjs. */

import { DemoHost } from './demo-host.ts';
import { DesktopHost } from './desktop-host.ts';
import { app } from './ui.ts';

const { APPLIANCE_SHELL_DEMO: demo, APPLIANCE_CLI: cli } = process.env;
const host = demo ? new DemoHost() : new DesktopHost({ cli: cli ? (JSON.parse(cli) as string[]) : undefined });
app(host, { mac: process.platform === 'darwin' });
