// The server for browsers, started by src/browser-use.ts. It always runs what came with Appliance, never an edited
// copy, and no plugin. It ends with the program that started it, which is the only one that can talk to it.

import { homedir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { accountOf } from '../src/desktop-account.ts';
import { DesktopStore } from '../src/desktop-store.ts';
import { readFiles } from '../src/serve/files.ts';
import { main } from '../src/serve/main.ts';
import { AccountSignIn } from '../src/serve/signin.ts';
import { thisComputer } from '../src/serve/ways.ts';
import { takeLock } from './lock.mjs';

// Only to keep it: the other desktop does not open while this is still here.
takeLock();
const { on, port, folder } = JSON.parse(process.argv[2]);
const cli = JSON.parse(process.env.APPLIANCE_CLI ?? '["appliance"]');
const way = thisComputer(port);
const { opened, hear, close } = main({
  ...{ way, on },
  files: () => readFiles(folder ?? fileURLToPath(new URL('../dist/desktop', import.meta.url))),
  store: new DesktopStore(cli, join(homedir(), '.appliance/shell-catalogue-refused')),
  signIn: new AccountSignIn({ way, computer: () => accountOf(cli) }),
  // Whoever started it can be gone before that is heard here.
  send: (message) => process.connected && process.send(message, () => undefined),
  write: (line) => console.error(line),
});
const end = () => {
  // Whoever started it may not be there to end it, and the lock is kept as long as this runs.
  setTimeout(() => process.exit(1), 3000).unref();
  return close().finally(() => process.exit());
};
process.on('message', hear);
process.on('disconnect', end);
for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(signal, end);
if (!(await opened)) end();
