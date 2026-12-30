import { parsePrefs, type Applet } from '../src/applets.ts';
import { DemoHost, type DemoWindows, type SamplePage } from '../src/demo-host.ts';
import type { PageComments } from '../src/host.ts';
import { app } from '../src/ui.ts';

let now: PageComments | null = null;
let stop = () => {};
const PAGE = new URL('./shop.html', document.baseURI).href;
addEventListener('message', ({ source, data }) => {
  // Only the sample page, which is in a frame of ours.
  const from = [...document.querySelectorAll('iframe')].find((f) => f.src === PAGE)?.contentWindow;
  if (!from || source !== from) return;
  if (data.spot) return void now?.add?.(data.text, data.spot);
  // It is new, or was loaded again.
  stop();
  stop = now?.watch((notes) => from.postMessage({ notes }, '*')) ?? stop;
});
const sample: SamplePage = (comments) => {
  now = comments;
  return PAGE;
};

const KEPT = 'appliance-window';
// catalogue.html and workspace.html are an app each, to put on a home screen
// one by one. index.html is both, or the Catalogue when they are apart.
const windows: DemoWindows = {
  only: (document.documentElement.dataset.applet as Applet | undefined) ?? null,
  prefs() {
    try {
      return parsePrefs(localStorage.getItem(KEPT), true);
    } catch {
      return parsePrefs(null, true);
    }
  },
  savePrefs: (prefs) => localStorage.setItem(KEPT, JSON.stringify(prefs)),
  show: (applet) => !!window.open(new URL(`./${applet}.html`, document.baseURI), `appliance-${applet}`),
  page: (name) => new URL(`./sample.html#${encodeURIComponent(name)}`, document.baseURI).href,
};

app(new DemoHost(sample, windows), { mac: /mac|iphone|ipad/i.test(navigator.platform), drawToolbar: true });
