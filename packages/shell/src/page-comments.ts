/**
 * Comments inside an app's own page. These functions are sent to the page as
 * text, so they use nothing from outside themselves.
 */

import { LONGEST_PATH, TAGS, type Note, type Spot } from './model.ts';
import { cssRoles, PALETTES, systemOf, TARGETS, type Marks, type System } from './tokens.ts';

/** How the page and the shell talk. The page can add a comment and see them; no more. */
export interface Bridge {
  listen(heard: (notes: Note[]) => void): void;
  add(text: string, spot: Spot): Promise<boolean>;
  /** Have Appliance open its own box for a place. With it nothing is written here. */
  point?(spot: Pick<Spot, 'page' | 'element'>): Promise<boolean>;
}

/** Where the proxy answers for itself, on the page's own origin. */
export const HERE = '/.appliance/comments';

/** For a page that came through the proxy. */
export function proxyBridge(here: string, points: boolean): Bridge {
  const post = (body: object) =>
    fetch(here, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    }).then(
      (response) => response.ok,
      () => false
    );
  return {
    listen: (heard) =>
      void new EventSource(here).addEventListener('message', (event) => heard(JSON.parse(event.data as string))),
    add: (text, spot) => post({ text, spot }),
    ...(points ? { point: (spot) => post({ spot }) } : {}),
  };
}

/** For the sample page, which is in a frame of the shell's and has no server. */
export function frameBridge(): Bridge {
  return {
    listen(heard) {
      addEventListener('message', (event) => event.source === parent && heard(event.data.notes));
      parent.postMessage({ hello: true }, '*');
    },
    add(text, spot) {
      parent.postMessage({ text, spot }, '*');
      return Promise.resolve(true);
    },
  };
}

/** Right-click anything on the page to comment on it. `roles` is what `cssRoles` gives. */
export function commentLayer(bridge: Bridge, roles: string, tags: string[] = [], longest = Infinity): void {
  const MAX = 4000;
  const make = <K extends keyof HTMLElementTagNameMap>(tag: K, name = '', text = '') => {
    const made = document.createElement(tag);
    made.className = name;
    made.textContent = text;
    return made;
  };
  const host = make('div');
  host.style.cssText = 'all:initial;position:fixed;inset:0;z-index:2147483647;pointer-events:none';
  const root = make('div', 'ours');
  const shadow = host.attachShadow({ mode: 'closed' });
  shadow.append(root);
  const sheet = new CSSStyleSheet();
  sheet.replaceSync(`${roles}
    * { box-sizing: border-box; font: var(--alu-body-size)/1.4 system-ui, sans-serif; }
    [hidden] { display: none !important; }
    .pill, .panel { position: absolute; pointer-events: auto; color: var(--alu-label);
      background: var(--alu-elevated-background); border: 1px solid var(--alu-border);
      box-shadow: 0 12px 32px var(--alu-shadow); }
    .pill { left: 50%; bottom: 12px; transform: translateX(-50%); border-radius: 22px; padding: 4px;
      display: flex; align-items: center; gap: 2px; white-space: nowrap; }
    .pill .hint { margin: 0 10px 0 6px; color: var(--alu-secondary-label); }
    .panel { width: min(340px, calc(100vw - 24px)); padding: 12px; border-radius: 14px; display: grid; gap: 12px; }
    .head { display: flex; align-items: center; gap: 8px; }
    .head b { flex: 1; margin-left: 4px; font-weight: 600; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    .panel ul { margin: 0; padding: 0; max-height: 168px; overflow: auto; list-style: none; }
    .panel li { padding: 8px 4px; overflow-wrap: anywhere; }
    .panel li + li { border-top: 1px solid var(--alu-separator); }
    /* A little larger than its words, so that its ring is round them and inside the list, which cuts what is not. */
    .panel li > button { all: unset; box-sizing: border-box; display: block; width: calc(100% + 8px); margin: -4px;
      padding: 4px; border-radius: 6px; cursor: pointer; }
    .panel li > button:focus-visible { outline: 2px solid var(--alu-focus-ring); outline-offset: -2px; }
    .panel li > button:hover { background: var(--alu-fill-hover); }
    .panel li > button:hover .note { color: var(--alu-label); }
    .note { color: var(--alu-secondary-label); font-size: var(--alu-caption-size); }
    .write { display: grid; gap: 4px; padding: 6px; background: var(--alu-control-background);
      border: 1px solid var(--alu-field-border); border-radius: 10px; }
    .write:focus-within { border-color: var(--alu-focus-ring); box-shadow: 0 0 0 1px var(--alu-focus-ring); }
    textarea { width: 100%; height: 66px; resize: none; padding: 3px 5px; color: var(--alu-label); background: none;
      border: 0; outline: 0 !important; }
    textarea::placeholder { color: var(--alu-secondary-label); }
    .foot { display: flex; align-items: center; gap: 8px; }
    .foot .note { flex: 1; margin-left: 4px; }
    .icon { flex: none; display: grid; place-items: center; width: max(26px, var(--target)); height: max(26px, var(--target)); padding: 0; color: var(--alu-label);
      background: none; border: 0; border-radius: 7px; cursor: pointer; }
    .icon:hover:enabled { background: var(--alu-fill-hover); }
    .icon.on, .icon.on:hover:enabled { color: var(--alu-on-mark); background: var(--alu-mark); }
    .icon:disabled { color: var(--alu-tertiary-label); background: none; cursor: default; }
    .icon svg { width: 13px; height: 13px; fill: none; stroke: currentColor; stroke-width: 2; stroke-linecap: round;
      stroke-linejoin: round; }
    .pill .icon { width: max(32px, var(--target)); height: max(32px, var(--target)); border-radius: 17px; }
    .pill .icon svg { width: 16px; height: 16px; }
    .icon.round { border-radius: 17px; }
    .pill .count { margin: 0 8px 0 2px; }
    .stop { position: relative; margin-right: 6px; padding: 2px 8px; color: var(--alu-label); background: var(--alu-fill-hover);
      border: 0; border-radius: 6px;
      font-size: var(--alu-caption-size); cursor: pointer; }
    :focus-visible { outline: 2px solid var(--alu-focus-ring); outline-offset: 1px; }
    .bad { color: var(--alu-danger) !important; }
    .count, .pin { min-width: 18px; padding: 1px 6px; border: 0; border-radius: 9px; text-align: center;
      font-size: var(--alu-caption-size); font-weight: 600; color: var(--alu-on-mark); background: var(--alu-mark); }
    /* The page may be any colour: on whatever it is, the dark line or the light one shows. */
    .pin, .box, .box span { box-shadow: 0 0 0 1px var(--alu-on-mark), 0 0 0 2px var(--alu-label); }
    .pin { position: absolute; pointer-events: auto; border-radius: 9px 9px 9px 2px; cursor: pointer; }
    .pin:focus-visible { outline-offset: 2px;
      box-shadow: 0 0 0 1px var(--alu-on-mark), 0 0 0 2px var(--alu-label), 0 0 0 5px var(--alu-on-mark); }
    /* More can be pressed than is drawn. It is behind every mark, so that none takes a press on another. */
    .pin::before, .stop::before { --size: max(100%, var(--target)); content: ''; position: absolute; z-index: -1;
      left: calc(50% - var(--size) / 2); top: calc(50% - var(--size) / 2); width: var(--size); height: var(--size); }
    /* At the edge of the window, all of it stays inside. */
    .pin { left: var(--x); top: var(--y); }
    .pin::before { left: min(50% - var(--size) / 2, 100vw - var(--x) - var(--size));
      top: max(50% - var(--size) / 2, -1 * var(--y)); }
    .box { position: absolute; border: 2px solid var(--alu-mark); border-radius: 4px; background: var(--alu-info-background); }
    .box span { position: absolute; left: -2px; bottom: 100%; margin-bottom: 4px; max-width: 260px; padding: 2px 7px;
      overflow: hidden; text-overflow: ellipsis; white-space: nowrap; border-radius: 6px;
      font-size: var(--alu-caption-size); font-weight: 600; color: var(--alu-on-mark); background: var(--alu-mark); }
    .box.low span { bottom: auto; top: 100%; margin: 4px 0 0; }`);
  shadow.adoptedStyleSheets = [sheet];
  // Built node by node: a page's policy may refuse markup in text.
  const icon = (label: string, path: string, name = '') => {
    const made = make('button', `icon ${name}`);
    made.type = 'button';
    made.title = label;
    made.setAttribute('aria-label', label);
    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    svg.setAttribute('viewBox', '0 0 24 24');
    svg.setAttribute('aria-hidden', 'true');
    const shape = document.createElementNS('http://www.w3.org/2000/svg', 'path');
    shape.setAttribute('d', path);
    svg.append(shape);
    made.append(svg);
    return made;
  };
  const mac = /Mac|iP(hone|ad|od)/.test(navigator.platform);
  const keys = mac ? '⌘ Return' : 'Ctrl+Enter';
  const pins = make('div');
  const box = make('div', 'box');
  const what = make('span');
  box.append(what);
  const pill = make('div', 'pill');
  const pick = icon('Comment', 'M21 12a8 8 0 0 1-8 8H4l1.8-3.2A8 8 0 1 1 21 12z');
  const hint = make('span', 'hint', 'Press what you mean');
  const stop = make('button', 'stop', 'Esc');
  stop.setAttribute('aria-label', 'Stop picking');
  const all = icon('Comments on this page', 'M8 6h12M8 12h12M8 18h12M4 6h.01M4 12h.01M4 18h.01');
  const count = make('span', 'count');
  pill.append(pick, hint, stop, all, count);
  box.hidden = true;
  root.append(pins, box, pill);

  let notes: Note[] = [];
  let picking = false;
  let panel: HTMLElement | null = null;
  let back: Element | null = null;
  const page = () => {
    if (!bridge.point) return location.pathname + location.search;
    // What an address may have as it is, like @, Appliance takes only as a number.
    const plain = (sign: string) => `%${sign.charCodeAt(0).toString(16).toUpperCase().padStart(2, '0')}`;
    return location.pathname.replace(/[^\w./~%-]/g, plain);
  };

  /** The shortest path that finds only this element, by what HTML calls it and nothing that the page does. */
  const placeOf = (element: Element): string => {
    const steps: string[] = [];
    for (let at: Element | null = element; at; at = at.parentElement) {
      const nth = at.parentElement ? `:nth-child(${[...at.parentElement.children].indexOf(at) + 1})` : '';
      steps.unshift((tags.includes(at.localName) ? at.localName : '*') + nth);
      const path = steps.join(' > ');
      const found = document.querySelectorAll(path);
      if (found.length === 1 && found[0] === element) return path;
    }
    return steps.join(' > ');
  };
  /** The shortest path of tags that finds only this element. */
  const selector = (element: Element): string => {
    const steps: string[] = [];
    for (let at: Element | null = element; at; at = at.parentElement) {
      const test = at.getAttribute('data-testid');
      const same = at.parentElement ? [...at.parentElement.children].filter((e) => e.tagName === at!.tagName) : [];
      const nth = same.length > 1 ? `:nth-of-type(${same.indexOf(at) + 1})` : '';
      const own = at.id ? `#${CSS.escape(at.id)}` : test ? `[data-testid=${CSS.escape(test)}]` : '';
      steps.unshift(own || at.localName + nth);
      const path = steps.join(' > ');
      if (document.querySelectorAll(path).length === 1) return path;
    }
    return steps.join(' > ');
  };
  const shows = (element: Element): string => {
    const open = (element.cloneNode(false) as Element).outerHTML.replace(/<\/[^>]*>$/, '').slice(0, 180);
    return open + (element.textContent ?? '').trim().replace(/\s+/g, ' ').slice(0, 100);
  };
  const find = (path: string): Element | null => {
    try {
      return document.querySelector(path);
    } catch {
      return null;
    }
  };
  /** What to call it: its label or its first words, or else what it is. */
  const called = (element: Element): string =>
    element.getAttribute('aria-label') ||
    (element as HTMLElement).innerText?.trim().split('\n')[0].slice(0, 80) ||
    element.localName;
  const around = (element: Element) => {
    const { left, top, width, height } = element.getBoundingClientRect();
    what.textContent = called(element);
    box.classList.toggle('low', top < 28);
    box.style.cssText = `left:${left - 2}px;top:${top - 2}px;width:${width + 4}px;height:${height + 4}px`;
    box.hidden = false;
  };

  const close = () => {
    panel?.remove();
    panel = null;
    box.hidden = true;
    (back as HTMLElement | null)?.focus?.({ preventScroll: true });
    back = null;
  };
  const setPicking = (on: boolean) => {
    picking = on;
    pick.classList.toggle('on', on);
    pick.title = on ? 'Stop picking' : 'Pick something to comment on, or right-click it';
    pick.setAttribute('aria-label', on ? 'Cancel' : 'Comment');
    draw();
  };

  /** An empty panel with a name and a way out, already on the page. */
  const card = (label: string, name: string) => {
    const now = (panel = make('div', 'panel'));
    now.setAttribute('role', 'dialog');
    now.setAttribute('aria-label', label);
    const head = make('div', 'head');
    const out = icon('Close', 'M6 6l12 12M18 6L6 18');
    out.onclick = close;
    head.append(make('b', '', name), out);
    now.append(head);
    root.append(now);
    return now;
  };

  const open = (element: Element, x: number, y: number) => {
    close();
    setPicking(false);
    if (bridge.point) {
      const refuse = (why: string) => {
        const now = card('Comment', called(element));
        now.append(make('div', 'note', why));
        now.style.left = `${Math.max(12, Math.min(x, innerWidth - now.offsetWidth - 12))}px`;
        now.style.top = `${Math.max(12, Math.min(y + 8, innerHeight - now.offsetHeight - 12))}px`;
      };
      const at = page();
      // A part of it could be the address of another page too.
      if (at.length > longest) return refuse('This page’s address is too long for a comment here.');
      return void bridge.point({ page: at, element: placeOf(element) }).then((opened) => {
        if (!opened)
          refuse(
            'Appliance can’t open a comment here now. Close the one that is open, or wait a moment and try again. If that doesn’t help, stop this card and run it again.'
          );
      });
    }
    back = document.activeElement;
    const spot = { page: page(), element: selector(element), shows: shows(element) };
    around(element);
    const now = card('Comment', called(element));
    const here = notes.filter((n) => n.spot?.page === spot.page && n.spot.element === spot.element);
    if (here.length) {
      const list = make('ul');
      list.append(...here.map((n) => make('li', '', n.text)));
      now.append(list);
    }
    const words = make('textarea');
    words.maxLength = MAX;
    words.placeholder = 'What should change?';
    words.setAttribute('aria-label', 'What should change?');
    const add = icon(`Comment (${keys})`, 'M12 19V5M5 12l7-7 7 7', 'round');
    const says = make('span', 'note');
    says.setAttribute('role', 'status');
    const foot = make('div', 'foot');
    foot.append(says, add);
    const write = make('div', 'write');
    write.append(words, foot);
    now.append(write);
    now.style.left = `${Math.max(12, Math.min(x, innerWidth - now.offsetWidth - 12))}px`;
    now.style.top = `${Math.max(12, Math.min(y + 8, innerHeight - now.offsetHeight - 12))}px`;
    let busy = false;
    const typed = () => {
      const some = !!words.value.trim();
      add.disabled = busy || !some;
      add.classList.toggle('on', some);
      says.classList.remove('bad');
      says.textContent = some ? `${keys} to comment` : '';
    };
    typed();
    words.oninput = typed;
    const submit = async () => {
      if (add.disabled) return;
      busy = true;
      typed();
      const kept = await bridge.add(words.value.trim(), spot);
      // It may have been closed, or another opened, while it was being kept.
      if (panel !== now) return;
      if (kept) return close();
      busy = false;
      typed();
      says.classList.add('bad');
      says.textContent = 'It was not kept. Is Appliance still open?';
    };
    add.onclick = () => void submit();
    words.onkeydown = (event) => {
      if (event.key !== 'Enter' || event.isComposing || !(event.metaKey || event.ctrlKey)) return;
      event.preventDefault();
      if (!event.repeat) void submit();
    };
    words.focus();
  };

  /** Every comment on this page. Choosing one goes to what it is on. */
  const openAll = () => {
    close();
    setPicking(false);
    back = document.activeElement;
    const now = card('Comments on this page', 'Comments on This Page');
    const mine = notes.filter((n) => n.spot?.page === page());
    const list = make('ul');
    for (const note of mine) {
      const element = find(note.spot!.element);
      const row = make('li');
      const go = make('button');
      go.append(make('div', 'note', element ? called(element) : 'No longer on the page'), make('div', '', note.text));
      go.onclick = () => {
        if (!element) return;
        element.scrollIntoView({ block: 'center' });
        const at = element.getBoundingClientRect();
        open(element, at.left, at.bottom);
      };
      row.append(go);
      list.append(row);
    }
    now.append(mine.length ? list : make('div', 'note', 'Right-click anything to say what should change.'));
    now.style.left = `${Math.max(12, (innerWidth - now.offsetWidth) / 2)}px`;
    now.style.bottom = '64px';
  };

  function draw() {
    const mine = notes.filter((n) => n.spot?.page === page());
    hint.hidden = stop.hidden = !picking;
    all.hidden = picking;
    count.hidden = picking || !mine.length;
    count.textContent = String(mine.length);
    const groups = new Map<string, number>();
    for (const { spot } of mine) groups.set(spot!.element, (groups.get(spot!.element) ?? 0) + 1);
    pins.replaceChildren();
    for (const [path, count] of groups) {
      const element = find(path);
      const at = element?.getBoundingClientRect();
      if (!element || !at?.width) continue;
      const pin = make('button', 'pin', String(count));
      pin.setAttribute('aria-label', `${count} ${count === 1 ? 'comment' : 'comments'} here`);
      pin.style.setProperty('--x', `${Math.min(at.right - 9, innerWidth - 24)}px`);
      pin.style.setProperty('--y', `${Math.max(0, at.top - 9)}px`);
      pin.onclick = () => open(element, at.left, at.bottom);
      pins.append(pin);
    }
  }

  /** Ours before the page's: a press that picks or closes must not also do what it is on. */
  const swallow = (event: Event) => {
    event.preventDefault();
    event.stopImmediatePropagation();
  };
  const outside = (event: Event) => event.target instanceof Element && event.target !== host;
  addEventListener(
    'contextmenu',
    (event) => {
      // Text fields and links with Shift keep the browser's own menu.
      const element = event.target as Element;
      if (!outside(event) || event.shiftKey || element.closest('input, textarea, select, [contenteditable]')) return;
      swallow(event);
      open(element, event.clientX, event.clientY);
    },
    true
  );
  for (const type of ['pointerdown', 'mousedown', 'pointerup', 'mouseup', 'click'] as const) {
    addEventListener(
      type,
      (event) => {
        if (!outside(event) || event.button !== 0 || !(picking || panel)) return;
        swallow(event);
        if (type !== 'click') return;
        if (picking) open(event.target as Element, event.clientX, event.clientY);
        else close();
      },
      true
    );
  }
  addEventListener('pointermove', (event) => picking && outside(event) && around(event.target as Element), true);
  addEventListener(
    'keydown',
    (event) => {
      if (event.key !== 'Escape' || !(picking || panel)) return;
      swallow(event);
      setPicking(false);
      close();
    },
    true
  );
  // What is typed here is not a shortcut of the page's.
  for (const type of ['keydown', 'keyup', 'keypress']) host.addEventListener(type, (event) => event.stopPropagation());
  pick.onclick = () => {
    const on = !picking;
    close();
    setPicking(on);
  };
  stop.onclick = () => {
    close();
    setPicking(false);
  };
  let listed: HTMLElement | null = null;
  all.onclick = () => {
    if (panel && panel === listed) return close();
    openAll();
    listed = panel;
  };

  let drawing = 0;
  const later = () => {
    cancelAnimationFrame(drawing);
    drawing = requestAnimationFrame(draw);
  };
  addEventListener('scroll', later, true);
  addEventListener('resize', later);
  const start = () => {
    document.documentElement.append(host);
    new MutationObserver(later).observe(document.body, { childList: true, subtree: true });
    bridge.listen((heard) => {
      notes = heard;
      later();
    });
  };
  // Once the page is whole, so what builds it finds only its own elements.
  if (document.readyState === 'complete') start();
  else addEventListener('load', start, { once: true });
}

// The page may be on another system than the one that made the script, so it chooses.
// They are on an element of ours, not on `:host`, which a page's own style comes before.
const roles = (own: Marks = {}) => {
  const all = (Object.keys(PALETTES) as System[]).map((on) => [
    on,
    `${cssRoles('.ours', on, own)}.ours{--target:${TARGETS[on]}px}`,
  ]);
  return `(${JSON.stringify(Object.fromEntries(all))})[(${systemOf})(navigator.platform)]`;
};

export const sampleScript = () => `(${commentLayer})((${frameBridge})(), ${roles()});`;
/** The script for a page that came through the proxy. It leaves no tag behind. */
export const proxyScript = (marks?: Marks, points = false) =>
  `document.currentScript.remove();\n(${commentLayer})((${proxyBridge})(${JSON.stringify(HERE)}, ${points}), ${roles(marks)}, ${JSON.stringify([...TAGS])}, ${LONGEST_PATH});`;
