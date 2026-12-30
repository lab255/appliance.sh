import { Connection, type Key } from '../src/connection.ts';
import { RemoteHost } from '../src/remote-host.ts';
import { SOCKET } from '../src/serve/api.ts';
import { app } from '../src/ui.ts';
import { arrive, type Kept } from './address.ts';
import { goes } from './clean.ts';
import { dropKey, readKey } from './key.ts';

/** What this tab keeps while it is at the account site, and for which build it was loaded again. */
const [LEFT, RENEWED] = ['appliance.sign-in', 'appliance.renewed'];

const { ticket, its, refused, isBack, address } = arrive(location.href, sessionStorage.getItem(LEFT));
sessionStorage.removeItem(LEFT);
// A code is not to stay in the address, nor in the history.
history.replaceState(null, '', address);

const isSeen = () => document.visibilityState === 'visible';
let key: Key | null = null;
const connection = new Connection(() => new WebSocket(`ws://${location.host}${SOCKET}`), {
  ...{ origin: location.origin, ticket, its, refused, isBack, isSeen },
  build: document.querySelector<HTMLMetaElement>('meta[name=build]')!.content,
  leave(url, state) {
    sessionStorage.setItem(LEFT, JSON.stringify({ state, ticket } satisfies Kept));
    // Back is not to lead here, from where it would only go there again.
    location.replace(url);
  },
  dropKey: () => void dropKey(key!),
  openTab: (url) => void window.open(url, '_blank', 'noopener,noreferrer'),
  renew(build) {
    if (sessionStorage.getItem(RENEWED) === build) return false;
    sessionStorage.setItem(RENEWED, build);
    location.reload();
    return true;
  },
});

const desk = app(new RemoteHost(connection), { mac: /mac|iphone|ipad/i.test(navigator.platform), drawToolbar: true });
connection.changed = () => void desk.shelf.list();
addEventListener('online', () => connection.wake());
document.addEventListener('visibilitychange', () => isSeen() && connection.wake());

// It shows that it is connecting from here on, as another page can hold on to the key for seconds.
void goes.then(async (is) => is || connection.start((key = await readKey())));
