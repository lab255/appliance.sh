// The desktop shell as a packaged app has it, over sample data: see src/build.ts.
import { BroadcastChannel } from 'node:worker_threads';
import { DemoHost } from '../src/demo-host.ts';
import { app } from '../src/ui.ts';

const desk = app(new DemoHost(undefined, undefined, false), { mac: true, drawToolbar: true });
const go = new BroadcastChannel('shell-go');
go.unref();
go.onmessage = (event) => desk.go((event as unknown as { data: string }).data);
