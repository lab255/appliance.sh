// The desktop shell with its window buttons drawn, as the test driver cannot
// press a native toolbar's.
import { BroadcastChannel } from 'node:worker_threads';
import { Text, type ButtonBuilder } from 'aluminium';
import { DesktopHost } from '../src/desktop-host.ts';
import { app } from '../src/ui.ts';

// Aluminium's headless window has a Mac's keyboard on every system. It trades
// Control for Command in what a test presses and in the shortcuts of menus, but
// not in a button's own, so that is done here.
if (process.platform !== 'darwin') {
  const views = Object.getPrototypeOf(Text('')) as ButtonBuilder;
  const { keyEquivalent } = views;
  views.keyEquivalent = function (key, { meta = false, control = false, ...others } = {}) {
    return keyEquivalent.call(this, key, { ...others, meta: control, control: meta });
  };
}

const desk = app(new DesktopHost({ cli: JSON.parse(process.env.APPLIANCE_CLI!) as string[] }), {
  mac: process.platform === 'darwin',
  drawToolbar: true,
});
// Nor a sidebar's rows, so it is told the place, on the thread it runs on.
const go = new BroadcastChannel('shell-go');
go.unref();
go.onmessage = (event) => desk.go((event as unknown as { data: string }).data);
