// The desktop shell with its window buttons drawn, as the test driver cannot
// press a native toolbar's.
import { BroadcastChannel } from 'node:worker_threads';
import { DesktopHost } from '../src/desktop-host.ts';
import { app } from '../src/ui.ts';

const desk = app(new DesktopHost({ cli: JSON.parse(process.env.APPLIANCE_CLI!) as string[] }), {
  mac: process.platform === 'darwin',
  drawToolbar: true,
});
// Nor a sidebar's rows, so it is told the place, on the thread it runs on.
const go = new BroadcastChannel('shell-go');
go.unref();
go.onmessage = (event) => desk.go((event as unknown as { data: string }).data);
