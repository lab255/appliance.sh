/** The desktop entry point, loaded by Aluminium's Node host: see bin/appliance-shell.mjs. */

import { capabilities, removeWebStore, systemColor } from 'aluminium';
import { readBuild } from './build.ts';
import { DemoHost } from './demo-host.ts';
import { DesktopHost } from './desktop-host.ts';
import { colors, type Marks } from './tokens.ts';
import { app } from './ui.ts';
import { whenToEnd } from './windows.ts';

const { APPLIANCE_SHELL_DEMO: demo, APPLIANCE_CLI: cli } = process.env;
// An edited copy lies elsewhere, and is part of the same Appliance.
const build = readBuild(process.env.APPLIANCE_SHELL_ROOT);
/** The marks on a card follow the accent of Windows. A page can't ask for it, so its marks get it from here. */
const marks = (): Marks => {
  const now = (role: keyof Marks) => {
    const color = colors[role];
    return typeof color === 'string' ? color : systemColor(color.system, 'dark');
  };
  const [mark, onMark] = [now('mark'), now('onMark')];
  return mark && onMark ? { mark, onMark } : {};
};
/** macOS has stores for pages from version 14 on. What pages shared before is an app's own only in an installed one. */
const removeStore = () =>
  capabilities.webViewStores
    ? (id?: string) => (id || build.packaged ? removeWebStore(id) : Promise.reject(new Error('shared')))
    : null;
const host = demo
  ? new DemoHost(undefined, undefined, build.changeable)
  : new DesktopHost({ cli: cli ? (JSON.parse(cli) as string[]) : undefined, marks, removeStore, ...build });
const desk = app(host, { mac: process.platform === 'darwin' });
whenToEnd(() => desk.close());
