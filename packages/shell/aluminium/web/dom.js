// The DOM half of Aluminium's browser backend (see src/lib.rs).
//
// It applies `Mutation`s to real DOM elements and reports `Event`s. As the
// backend contract asks, it holds no layout logic: every frame is computed by
// the core, and elements are absolutely positioned where it says.

const KEYS = {
  Enter: 'Enter',
  Tab: 'Tab',
  ' ': 'Space',
  Escape: 'Escape',
  Backspace: 'Backspace',
  Delete: 'Delete',
  ArrowLeft: 'ArrowLeft',
  ArrowRight: 'ArrowRight',
  ArrowUp: 'ArrowUp',
  ArrowDown: 'ArrowDown',
  Home: 'Home',
  End: 'End',
  PageUp: 'PageUp',
  PageDown: 'PageDown',
  Insert: 'Insert',
};
const ROLES = {
  Group: 'group',
  Heading: 'heading',
  Button: 'button',
  Link: 'link',
  Checkbox: 'checkbox',
  Switch: 'switch',
  RadioGroup: 'radiogroup',
  RadioButton: 'radio',
  Slider: 'slider',
  ProgressIndicator: 'progressbar',
  Image: 'img',
  Separator: 'separator',
  List: 'listbox',
  ListItem: 'option',
  Log: 'log',
  Status: 'status',
  Table: 'table',
  Row: 'row',
  Cell: 'cell',
};
const CURSORS = {
  PointingHand: 'pointer',
  Text: 'text',
  Crosshair: 'crosshair',
  Move: 'move',
  Grab: 'grab',
  Grabbing: 'grabbing',
  ResizeHorizontal: 'col-resize',
  ResizeVertical: 'row-resize',
  NotAllowed: 'not-allowed',
};
const SANS = "system-ui, -apple-system, 'Segoe UI', sans-serif";
const MONO = "ui-monospace, 'SF Mono', Menlo, Consolas, monospace";
const SVG = 'http://www.w3.org/2000/svg';
/** A line's height as a multiple of the font size: measured and drawn alike. */
const LINE = 1.3;

const px = (n) => `${n}px`;
const lineHeight = (size, multiple) => Math.round(size * LINE * (multiple || 1));

function color(value) {
  if (!value) return '';
  // The app sets these: see dom.css.
  if (value.System) return `var(--alu${value.System.replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`)}, currentColor)`;
  const { r, g, b, a } = value.Rgba;
  return `rgba(${r},${g},${b},${a / 255})`;
}

/** 0 macOS, 1 Windows, 2 anything else: see `WebBackend::new`. */
export function platformCode(platform = navigator.userAgentData?.platform ?? navigator.platform ?? '') {
  if (/mac|iphone|ipad/i.test(platform)) return 0;
  return /win/i.test(platform) ? 1 : 2;
}

/** Only pages of the web may be framed or opened, never `javascript:` or `data:`. */
export function webUrl(text) {
  try {
    const url = new URL(text);
    return url.protocol === 'http:' || url.protocol === 'https:' ? url.href : null;
  } catch {
    return null;
  }
}

/**
 * Load the core and mount it in `root`. Resolves to the seam `host.js` runs
 * an app on: `capabilities` is what the core can do, as JSON,
 * `ops(json)` applies a batch, `start()` shows the first frame,
 * and `onEvents(json)` is called with what the app should hear.
 */
export async function mount(root, source, onEvents) {
  const widgets = new Map();
  const timers = new Map();
  const text = { decode: new TextDecoder(), encode: new TextEncoder() };
  let wasm;
  let capabilities;
  let win = 1;
  let applying = false;
  const queue = [];

  root.classList.add('alu-root');
  /** What a screen reader reads out, by priority. */
  const live = Object.fromEntries(
    ['Polite', 'Assertive'].map((priority) => {
      const el = document.createElement('div');
      el.className = 'alu-live';
      el.setAttribute('aria-live', priority.toLowerCase());
      return [priority, el];
    })
  );
  const set = getComputedStyle(root);
  const bodySize = parseFloat(set.getPropertyValue('--alu-body-size'));
  const sidebar = parseInt(set.getPropertyValue('--alu-sidebar-background').trim().slice(1), 16);
  const ruler = document.createElement('div');
  ruler.className = 'alu-ruler';
  document.body.append(live.Polite, live.Assertive, ruler);

  const read = (ptr, len) => text.decode.decode(new Uint8Array(wasm.memory.buffer, ptr, len));

  // ---- text measurement ------------------------------------------------
  const measured = new Map();
  function measure(ptr, len, size, weight, family, max, multiple, out) {
    const string = read(ptr, len);
    const key = `${size}|${weight}|${family}|${max}|${multiple}|${string}`;
    let found = measured.get(key);
    if (!found) {
      const line = lineHeight(size, multiple);
      ruler.style.cssText = `font:${weight} ${size}px/${line}px ${family ? MONO : SANS};white-space:${
        max >= 0 ? 'pre-wrap' : 'pre'
      };width:max-content;max-width:${max >= 0 ? px(Math.max(max, 1)) : 'none'}`;
      ruler.textContent = string;
      const box = ruler.getBoundingClientRect();
      // Up to the next whole pixel, so no label loses its last glyph to rounding.
      found = string ? [Math.ceil(box.width), Math.max(line, Math.round(box.height))] : [0, line];
      if (measured.size > 5000) measured.clear();
      measured.set(key, found);
    }
    new Float32Array(wasm.memory.buffer, out, 2).set(found);
  }

  /** Copy a string into the core's memory, which frees it. */
  const pass = (string) => {
    const bytes = text.encode.encode(string);
    const ptr = wasm.alu_alloc(bytes.length);
    new Uint8Array(wasm.memory.buffer, ptr, bytes.length).set(bytes);
    return [ptr, bytes.length];
  };

  // ---- events ----------------------------------------------------------
  /** Send one event; queued while a batch is applied, as the contract asks. */
  function send(event) {
    if (applying) {
      queue.push(event);
      return false;
    }
    const consumed = wasm.alu_event(...pass(JSON.stringify(event))) === 1;
    while (queue.length && !applying) send(queue.shift());
    return consumed;
  }

  const modifiers = (e) => (e.shiftKey ? 1 : 0) | (e.ctrlKey ? 2 : 0) | (e.altKey ? 4 : 0) | (e.metaKey ? 8 : 0);

  function keyOf(e) {
    if (KEYS[e.key]) return KEYS[e.key];
    const f = /^F(\d+)$/.exec(e.key);
    if (f) return { F: Number(f[1]) };
    // Option and Shift change what a key types; a shortcut names the key itself.
    const code = /^(?:Digit(\d)|Key([A-Z]))$/.exec(e.code ?? '');
    if (code && (e.altKey || e.ctrlKey || e.metaKey)) return { Character: (code[1] ?? code[2]).toLowerCase() };
    return [...e.key].length === 1 ? { Character: e.key.toLowerCase() } : null;
  }
  const sameKey = (a, b) => JSON.stringify(a) === JSON.stringify(b);

  function usable(w) {
    if (w.enabled === false) return false;
    for (let el = w.el; el && el !== root; el = el.parentElement) if (el.hidden) return false;
    return true;
  }
  const inOrder = () => [...root.querySelectorAll('[data-alu]')].map((el) => widgets.get(Number(el.dataset.alu)));

  // The contract's keyboard dispatch: the focused widget, then key
  // equivalents, then the default and cancel buttons. A modal surface keeps
  // all of it to itself.
  function onKeyDown(e) {
    // An alert that blocks gets its keys from the browser; nothing under it does.
    if (e.isComposing || root.querySelector('.alu-alert:modal')) return;
    const key = keyOf(e);
    if (!key) return;
    const mods = modifiers(e);
    const all = inOrder().filter((w) => w && usable(w));
    const modal = all.filter((w) => w.modal).pop();
    const scope = modal ? all.filter((w) => modal.el.contains(w.el)) : all;
    const focused = widgets.get(Number(document.activeElement?.closest?.('[data-alu]')?.dataset.alu));
    const inScope = focused && scope.includes(focused);
    const done = () => {
      e.preventDefault();
      e.stopPropagation();
    };
    if (inScope && focused.kind === 'Surface' && focused.focusable) {
      if (send({ KeyDown: { id: focused.id, key, modifiers: mods } })) return done();
      const presses = key === 'Space' || (key === 'Enter' && platformCode() !== 0);
      if (presses && !mods && focused.clickable && widgets.has(focused.id) && usable(focused)) {
        send({ Clicked: { id: focused.id } });
        return done();
      }
    } else if (inScope && focused.kind === 'Button') {
      if (key === 'Space' || (key === 'Enter' && platformCode() !== 0)) return; // the browser clicks it
    } else if (inScope && focused.editor) {
      if (key === 'Enter' && !mods && focused.kind !== 'TextArea') {
        e.preventDefault();
        send({ Submitted: { id: focused.id } });
      } else if (!(mods & ~(key === 'Enter' ? 5 : 1)) && key !== 'Escape') return;
    }
    const hit = scope.find((w) => w.shortcut && w.shortcut.modifiers === mods && sameKey(w.shortcut.key, key));
    if (hit) {
      send({ Clicked: { id: hit.id } });
      return done();
    }
    if (mods) return;
    const role = key === 'Enter' ? 'Default' : key === 'Escape' ? 'Cancel' : null;
    const owners = role ? scope.filter((w) => w.role === role) : [];
    const target =
      owners.filter((w) => w.kind === 'Surface' && w.clickable).pop() ?? owners.find((w) => w.kind === 'Button');
    if (target) {
      send({ Clicked: { id: target.id } });
      done();
    }
  }

  // ---- widgets ---------------------------------------------------------
  const TAGS = {
    Button: 'button',
    TextInput: 'input',
    SecureInput: 'input',
    NumberInput: 'input',
    Slider: 'input',
    TextArea: 'textarea',
    Select: 'select',
    ProgressBar: 'progress',
    WebView: 'iframe',
    LogView: 'pre',
    Image: 'img',
  };

  function create(id, kind) {
    const shape = kind === 'Shape';
    const el = shape ? document.createElementNS(SVG, 'svg') : document.createElement(TAGS[kind] ?? 'div');
    const w = { id, kind, el, content: el, text: '', enabled: true };
    el.dataset.alu = id;
    el.setAttribute('class', `alu alu-${kind.toLowerCase()}`);
    const on = (type, handler) => el.addEventListener(type, handler);
    switch (kind) {
      case 'Surface':
      case 'Scroll':
        w.content = document.createElement('div');
        w.content.className = 'alu-content';
        el.append(w.content);
        break;
      case 'Shape':
        w.path = document.createElementNS(SVG, 'path');
        el.append(w.path);
        break;
      case 'Button':
        el.type = 'button';
        on('click', () => send({ Clicked: { id } }));
        break;
      case 'TextInput':
      case 'SecureInput':
      case 'TextArea':
        w.editor = true;
        if (kind === 'SecureInput') el.type = 'password';
        el.spellcheck = false;
        el.autocomplete = 'off';
        on('input', (e) => {
          if (e.isComposing) return;
          w.text = el.value;
          send({ TextChanged: { id, text: el.value } });
        });
        on('compositionend', () => {
          w.text = el.value;
          send({ TextChanged: { id, text: el.value } });
        });
        break;
      case 'NumberInput':
      case 'Slider':
        w.editor = kind === 'NumberInput';
        el.type = w.editor ? 'number' : 'range';
        el.step = 'any';
        on(w.editor ? 'change' : 'input', () => {
          const value = el.valueAsNumber;
          if (Number.isNaN(value)) {
            el.value = w.value ?? '';
            return;
          }
          const lo = w.range?.min ?? -Infinity;
          const hi = w.range?.max ?? Infinity;
          w.value = Math.min(hi, Math.max(lo, value));
          el.value = w.value;
          send({ ValueChanged: { id, value: w.value } });
        });
        break;
      case 'Select':
        on('change', () => send({ SelectionChanged: { id, index: el.selectedIndex } }));
        break;
      case 'Checkbox':
      case 'Switch': {
        w.input = document.createElement('input');
        w.input.type = 'checkbox';
        if (kind === 'Switch') w.input.setAttribute('role', 'switch');
        w.caption = document.createElement('span');
        const label = document.createElement('label');
        label.append(w.input, w.caption);
        el.append(label);
        w.input.addEventListener('change', () => send({ Toggled: { id, value: w.input.checked } }));
        break;
      }
      case 'WebView':
        el.referrerPolicy = 'no-referrer';
        break;
      case 'LogView':
        el.tabIndex = 0;
        el.setAttribute('role', 'log');
        break;
    }
    // Chrome gives the focus to any SVG element that listens for it.
    if (shape) return w;
    el.addEventListener('focusin', (e) => {
      if (e.target.closest('[data-alu]') !== el) return;
      // A drawn control shows its ring for this, so only when the keyboard got it here.
      if (kind === 'Surface' && !el.matches(':focus-visible')) return;
      send({ FocusChanged: { id, focused: true } });
    });
    el.addEventListener('focusout', (e) => {
      if (e.target.closest('[data-alu]') === el && widgets.has(id)) send({ FocusChanged: { id, focused: false } });
    });
    return w;
  }

  function font(w) {
    const size = w.fontSize ?? bodySize;
    const s = w.el.style;
    s.fontSize = px(size);
    s.fontFamily = w.mono || w.kind === 'LogView' ? MONO : SANS;
    s.fontWeight = w.weight ?? (w.bold ? 700 : 400);
    const line = lineHeight(size, w.multiple);
    if (!['Button', 'TextInput', 'SecureInput', 'NumberInput', 'Select'].includes(w.kind)) s.lineHeight = px(line);
    if (w.kind === 'Label') {
      const lines = w.lines ?? (w.wrap ? 0 : 1);
      s.whiteSpace = w.wrap || lines > 1 ? 'pre-wrap' : 'pre';
      s.textOverflow = w.ellipsis && lines === 1 ? 'ellipsis' : 'clip';
      const clamp = w.ellipsis && lines > 1;
      s.display = clamp ? '-webkit-box' : '';
      s.webkitBoxOrient = clamp ? 'vertical' : '';
      s.webkitLineClamp = clamp ? lines : '';
    }
  }

  function border(w) {
    const width = w.borderColor ? (w.borderWidth ?? 0) : 0;
    w.el.style.border = width ? `${width}px solid ${w.borderColor}` : '';
    // Children are placed from the surface's bounds, not from inside its border.
    w.content.style.left = w.content.style.top = px(-width);
  }

  function focusability(w) {
    const takes = w.focusable && w.enabled !== false;
    if (takes) w.el.tabIndex = 0;
    else w.el.removeAttribute('tabindex');
  }

  function pointer(w) {
    if (w.pointerBound) return;
    w.pointerBound = true;
    const { el, id } = w;
    const report = (phase, e, button) => {
      const box = el.getBoundingClientRect();
      send({
        Pointer: {
          id,
          phase,
          x: e.clientX - box.x,
          y: e.clientY - box.y,
          button: button ? (['Primary', 'Middle', 'Secondary'][e.button] ?? 'Primary') : null,
          modifiers: modifiers(e),
          click_count: Math.max(1, e.detail || 1),
        },
      });
    };
    el.addEventListener('pointerdown', (e) => {
      if (!(w.pointer & 3) || w.enabled === false) return;
      if (w.pointer & 2) el.setPointerCapture(e.pointerId);
      w.down = true;
      report('Down', e, true);
    });
    el.addEventListener('pointermove', (e) => {
      if ((w.down && w.pointer & 2) || (!w.down && w.pointer & 4)) report('Move', e, false);
    });
    for (const [type, phase] of [
      ['pointerup', 'Up'],
      ['pointercancel', 'Cancel'],
    ])
      el.addEventListener(type, (e) => {
        if (!w.down) return;
        w.down = false;
        report(phase, e, true);
      });
  }

  function clickable(w) {
    if (w.clickBound) return;
    w.clickBound = true;
    w.el.addEventListener('click', (e) => {
      // The innermost clickable surface or control under the pointer owns it.
      const owner = e.target.closest('.alu-clickable, button, input, textarea, select, label');
      if (w.clickable && w.enabled !== false && owner === w.el) send({ Clicked: { id: w.id } });
    });
  }

  function hoverable(w) {
    if (w.hoverBound) return;
    w.hoverBound = true;
    w.el.addEventListener('pointerenter', () => w.hoverable && send({ HoverChanged: { id: w.id, hovered: true } }));
    w.el.addEventListener('pointerleave', () => w.hoverable && send({ HoverChanged: { id: w.id, hovered: false } }));
  }

  /** The innermost widget that wants it gets a right click; text fields keep their own menu. */
  function onContextMenu(e) {
    if (e.target.closest('input:not([type=checkbox]):not([type=range]), textarea')) return;
    for (let el = e.target.closest('[data-alu]'); el; el = el.parentElement?.closest('[data-alu]')) {
      const w = widgets.get(Number(el.dataset.alu));
      if (!w?.menu) continue;
      e.preventDefault();
      const box = el.getBoundingClientRect();
      return send({ ContextMenuRequested: { id: w.id, x: e.clientX - box.x, y: e.clientY - box.y } });
    }
  }

  const atEnd = (el) => el.scrollHeight - el.scrollTop - el.clientHeight < 4;

  function append(w, more) {
    const follow = w.follow && atEnd(w.el);
    w.text += more;
    if (w.maxLines) {
      let cut = w.text.length - (w.text.endsWith('\n') ? 1 : 0);
      for (let n = 0; n < w.maxLines && cut > 0; n++) cut = w.text.lastIndexOf('\n', cut - 1);
      if (cut > 0) w.text = w.text.slice(cut + 1);
    }
    w.el.textContent = w.text;
    if (follow) w.el.scrollTop = w.el.scrollHeight;
  }

  /** Say which of a drawn control's choices is the one. */
  function chosen({ el, items, selected }) {
    const text = items?.[selected];
    if (text) el.setAttribute('aria-valuetext', text);
    else el.removeAttribute('aria-valuetext');
  }

  function setProp(w, prop) {
    const [name, value] = typeof prop === 'string' ? [prop, undefined] : Object.entries(prop)[0];
    const { el, kind } = w;
    const field = w.input ?? el;
    switch (name) {
      case 'Text':
        if (kind === 'LogView') {
          w.text = '';
          append(w, value);
        } else if (w.editor) {
          if (el.value !== value) el.value = value;
        } else if (w.caption) w.caption.textContent = value;
        else if (kind === 'Surface') {
          if (value) el.setAttribute('aria-valuetext', value);
          else el.removeAttribute('aria-valuetext');
        } else el.textContent = value;
        break;
      case 'Placeholder':
        el.placeholder = value;
        break;
      case 'Checked':
        if (w.input) w.input.checked = value;
        else el.setAttribute('aria-checked', value);
        break;
      case 'Value':
        w.value = value;
        el.value = value;
        break;
      case 'Range':
        w.range = value;
        if (kind === 'ProgressBar') el.max = value.max;
        else [el.min, el.max] = [value.min, value.max];
        if (w.value !== undefined) el.value = w.value;
        break;
      case 'Step':
        el.step = value > 0 ? value : 'any';
        break;
      case 'Indeterminate':
        if (value) el.removeAttribute('value');
        else el.value = w.value ?? 0;
        break;
      case 'Items': {
        if (kind === 'Surface') {
          // A drawn control's choices, which its children show: for assistive technology.
          w.items = value;
          chosen(w);
          break;
        }
        const index = el.selectedIndex;
        el.replaceChildren(...value.map((item) => new Option(item)));
        el.selectedIndex = Math.min(Math.max(index, 0), value.length - 1);
        break;
      }
      case 'Selected':
        if (kind === 'Surface') {
          w.selected = value;
          chosen(w);
          break;
        }
        el.selectedIndex = Math.min(value, el.options.length - 1);
        break;
      case 'Enabled':
        w.enabled = value;
        if (kind === 'Surface') {
          if (value) el.removeAttribute('aria-disabled');
          else el.setAttribute('aria-disabled', 'true');
          focusability(w);
        } else field.disabled = !value;
        break;
      case 'FontSize':
        w.fontSize = value;
        font(w);
        break;
      case 'Bold':
        w.bold = value;
        font(w);
        break;
      case 'FontWeight':
        w.weight = value;
        font(w);
        break;
      case 'LineHeight':
        w.multiple = value;
        font(w);
        break;
      case 'FontFamily':
        w.mono = value === 'Mono';
        font(w);
        break;
      case 'Figures':
        el.style.fontVariantNumeric = value === 'Tabular' ? 'tabular-nums' : '';
        break;
      case 'Wrap':
        w.wrap = value;
        if (kind === 'LogView') el.style.whiteSpace = value ? 'pre-wrap' : 'pre';
        else font(w);
        break;
      case 'LineLimit':
        w.lines = value || undefined;
        font(w);
        break;
      case 'Truncation':
        w.ellipsis = value !== 'None';
        font(w);
        break;
      case 'Align':
        el.style.textAlign = { Start: 'start', Center: 'center', End: 'end' }[value] ?? '';
        break;
      case 'TextColor':
        el.style.color = color(value);
        break;
      case 'Selectable':
        el.style.userSelect = el.style.webkitUserSelect = value ? 'text' : '';
        break;
      case 'Background':
        el.style.background = color(value);
        break;
      case 'BorderColor':
        w.borderColor = color(value);
        border(w);
        break;
      case 'BorderWidth':
        w.borderWidth = value;
        border(w);
        break;
      case 'CornerRadius':
        el.style.borderRadius = px(value);
        break;
      case 'CornerRadii':
        el.style.borderRadius = [value.top_left, value.top_right, value.bottom_right, value.bottom_left]
          .map(px)
          .join(' ');
        break;
      case 'Shadow':
        el.style.boxShadow = value
          ? `${value.offset_x}px ${value.offset_y}px ${value.blur}px ${color(value.color)}`
          : '';
        break;
      case 'Opacity':
        el.style.opacity = value;
        break;
      case 'Clickable':
        w.clickable = value;
        el.classList.toggle('alu-clickable', value);
        clickable(w);
        break;
      case 'Hoverable':
        w.hoverable = value;
        hoverable(w);
        break;
      case 'ContextMenu':
        w.menu = value;
        break;
      case 'PointerEvents':
        w.pointer = value;
        pointer(w);
        break;
      case 'Focusable':
        w.focusable = value;
        focusability(w);
        break;
      case 'Cursor':
        el.style.cursor = CURSORS[value] ?? '';
        break;
      case 'Hidden':
        // SVG elements have no `hidden` property of their own.
        w.el.hidden = value;
        w.el.toggleAttribute('hidden', value);
        break;
      case 'Tooltip':
        if (kind === 'Shape') break;
        el.title = value;
        break;
      case 'KeyEquivalent':
        w.shortcut = value;
        break;
      case 'ButtonRole':
        w.role = value;
        el.classList.toggle('alu-default', value === 'Default');
        el.classList.toggle('alu-destructive', value === 'Destructive');
        break;
      case 'ButtonStyle':
        el.dataset.style = value;
        break;
      case 'Modal':
        w.modal = value;
        if (value) {
          el.setAttribute('role', 'dialog');
          el.setAttribute('aria-modal', 'true');
        }
        break;
      case 'FieldChrome':
        el.classList.toggle('alu-field', value);
        break;
      case 'Borderless':
        el.classList.toggle('alu-borderless', value);
        break;
      case 'Path':
        el.setAttribute('viewBox', `0 0 ${value.view_box.width} ${value.view_box.height}`);
        w.path.setAttribute('d', value.commands.map(command).join(''));
        w.path.setAttribute('fill-rule', value.fill_rule === 'EvenOdd' ? 'evenodd' : 'nonzero');
        break;
      case 'Fill':
        w.path.setAttribute('fill', value ? color(value) : 'none');
        break;
      case 'Stroke':
        w.path.setAttribute('stroke', value ? color(value.color) : 'none');
        if (value) {
          w.path.setAttribute('stroke-width', value.width);
          w.path.setAttribute('stroke-linecap', value.cap.toLowerCase());
          w.path.setAttribute('stroke-linejoin', value.join.toLowerCase());
          w.path.setAttribute('vector-effect', 'non-scaling-stroke');
        }
        break;
      case 'Url': {
        const url = webUrl(value);
        if (!url) {
          el.removeAttribute('src');
          break;
        }
        // Scripts, but no reach into this page. One from this origin could undo
        // its own sandbox, so it counts as from no origin at all.
        const own = new URL(url).origin === location.origin;
        el.setAttribute('sandbox', `allow-scripts allow-forms${own ? '' : ' allow-same-origin'}`);
        el.src = url;
        break;
      }
      case 'MaxLines':
        w.maxLines = value;
        break;
      case 'FollowTail':
        w.follow = value;
        break;
      case 'AccessibilityLabel':
        field.setAttribute('aria-label', value);
        break;
      case 'AccessibilityHelp':
        field.setAttribute('aria-description', value);
        break;
      case 'AccessibilityHidden':
        if (value) el.setAttribute('aria-hidden', 'true');
        else el.removeAttribute('aria-hidden');
        break;
      case 'AccessibilityIdentifier':
        el.dataset.testid = value;
        break;
      case 'AccessibilityRole':
        if (ROLES[value]) el.setAttribute('role', ROLES[value]);
        // As elsewhere, the role says nothing by itself: what is to be heard is announced.
        if (value === 'Status') el.setAttribute('aria-live', 'off');
        break;
      case 'AccessibilitySelected':
        el.setAttribute('aria-selected', value);
        break;
      case 'AccessibilityRequired':
        field.setAttribute('aria-required', value);
        break;
      default:
        // Declared unsupported through `Capabilities`, or no meaning here.
        break;
    }
  }

  function command(c) {
    if (c === 'Close') return 'Z';
    const [name, p] = Object.entries(c)[0];
    switch (name) {
      case 'MoveTo':
        return `M${p.x} ${p.y}`;
      case 'LineTo':
        return `L${p.x} ${p.y}`;
      case 'QuadTo':
        return `Q${p.cx} ${p.cy} ${p.x} ${p.y}`;
      case 'CubicTo':
        return `C${p.c1x} ${p.c1y} ${p.c2x} ${p.c2y} ${p.x} ${p.y}`;
      default:
        return '';
    }
  }

  // ---- mutations -------------------------------------------------------
  function parentOf(parent) {
    if (parent.Window !== undefined) return root;
    const id = parent.SurfaceContent ?? parent.ScrollContent;
    return widgets.get(id)?.content ?? root;
  }

  function place(w, before) {
    const sibling = before != null ? widgets.get(before)?.el : null;
    w.parent.insertBefore(w.el, sibling ?? null);
  }

  const handlers = {
    CreateWindow({ window, title }) {
      win = window;
      document.title = title;
      // The page is dark: say so before the first resize lays anything out.
      queue.push({ WindowAppearanceChanged: { window, appearance: 'Dark' } }, resized());
    },
    SetWindowTitle({ title }) {
      document.title = title;
    },
    Create({ id, kind, parent, props, before }) {
      const w = create(id, kind);
      widgets.set(id, w);
      w.parent = parentOf(parent);
      if (['Label', 'Button', 'TextInput', 'TextArea', 'SecureInput', 'NumberInput', 'LogView'].includes(kind)) font(w);
      for (const prop of props) setProp(w, prop);
      place(w, before);
    },
    SetProp({ id, prop }) {
      const w = widgets.get(id);
      if (w) setProp(w, prop);
    },
    SetFrame({ id, frame }) {
      const w = widgets.get(id);
      if (!w) return;
      const follow = w.follow && atEnd(w.el);
      const s = w.el.style;
      s.left = px(frame.x);
      s.top = px(frame.y);
      s.width = px(frame.width);
      s.height = px(frame.height);
      if (w.kind === 'Divider') w.el.classList.toggle('alu-vertical', frame.height > frame.width);
      if (follow) w.el.scrollTop = w.el.scrollHeight;
    },
    SetScrollContentSize({ id, width, height }) {
      const s = widgets.get(id)?.content.style;
      if (s) [s.width, s.height] = [px(width), px(height)];
    },
    Reorder({ id, before }) {
      const w = widgets.get(id);
      if (w) place(w, before);
    },
    Destroy({ id }) {
      const w = widgets.get(id);
      widgets.delete(id);
      w?.el.remove();
    },
    Focus({ id }) {
      const w = widgets.get(id);
      if (w && usable(w)) (w.input ?? w.el).focus({ preventScroll: true });
    },
    AppendText({ id, text: more }) {
      const w = widgets.get(id);
      if (w) append(w, more);
    },
    StartTimer({ id, ms }) {
      clearInterval(timers.get(id));
      timers.set(
        id,
        setInterval(() => send({ Tick: { id } }), ms)
      );
    },
    StopTimer({ id }) {
      clearInterval(timers.get(id));
      timers.delete(id);
    },
    ShowAlert({ id, title, message, buttons, behavior }) {
      const dialog = document.createElement('dialog');
      dialog.className = 'alu-alert';
      dialog.setAttribute('role', 'alertdialog');
      const back = document.activeElement;
      const done = (button) => {
        if (!dialog.isConnected) return;
        dialog.remove();
        if (back?.isConnected) back.focus({ preventScroll: true });
        send({ AlertCompleted: { id, button, suppressed: false } });
      };
      const heading = document.createElement('h2');
      heading.id = `alu-alert-${id}`;
      heading.textContent = title;
      dialog.setAttribute('aria-labelledby', heading.id);
      dialog.append(heading);
      if (message) {
        const text = document.createElement('p');
        text.id = `alu-alert-${id}-message`;
        text.textContent = message;
        dialog.setAttribute('aria-describedby', text.id);
        dialog.append(text);
      }
      const row = document.createElement('div');
      let first;
      buttons.forEach((b, index) => {
        const button = document.createElement('button');
        button.type = 'button';
        button.className = 'alu-button';
        button.classList.toggle('alu-default', b.role === 'Default');
        button.classList.toggle('alu-destructive', b.role === 'Destructive');
        button.textContent = b.title;
        button.onclick = () => done(index);
        if (b.role === 'Default') first = button;
        row.append(button);
      });
      dialog.append(row);
      // Escape answers with Cancel, or with no button if there is none.
      dialog.addEventListener('cancel', (e) => {
        e.preventDefault();
        const at = buttons.findIndex((b) => b.role === 'Cancel');
        done(at < 0 ? null : at);
      });
      root.append(dialog);
      if (behavior === 'NonBlocking') dialog.show();
      else dialog.showModal();
      (first ?? row.firstChild).focus();
    },
    SetClipboardText({ text: value }) {
      navigator.clipboard?.writeText(value).catch(() => undefined);
    },
    OpenUrl({ url }) {
      const safe = webUrl(url);
      if (safe) window.open(safe, '_blank', 'noopener,noreferrer');
    },
    ScrollToVisible({ id }) {
      widgets.get(id)?.el.scrollIntoView({ block: 'nearest' });
    },
    Announce({ message, priority }) {
      // A line for each: two at once are both read, and so is one that comes again.
      const line = document.createElement('div');
      line.textContent = message;
      live[priority].append(line);
      setTimeout(() => line.remove(), 10_000);
    },
    ReloadWebView({ id }) {
      const el = widgets.get(id)?.el;
      if (el?.src) el.setAttribute('src', el.src);
    },
    CloseWindow() {
      root.replaceChildren();
    },
    Quit() {
      for (const timer of timers.values()) clearInterval(timer);
      timers.clear();
    },
  };

  function apply(ptr, len) {
    const batch = JSON.parse(read(ptr, len));
    applying = true;
    try {
      for (const mutation of batch) {
        const [name, body] = typeof mutation === 'string' ? [mutation, {}] : Object.entries(mutation)[0];
        handlers[name]?.(body);
      }
    } finally {
      applying = false;
    }
  }

  const resized = () => ({ WindowResized: { window: win, width: root.clientWidth, height: root.clientHeight } });

  const imports = {
    aluminium: {
      apply,
      measure,
      wake: () => queueMicrotask(() => send('Wake')),
      // The core is still running here: the app hears of it once it is done.
      events: (ptr, len) => {
        const batch = read(ptr, len);
        queueMicrotask(() => onEvents(batch));
      },
      capable: (ptr, len) => {
        capabilities = read(ptr, len);
      },
      log: (ptr, len) => console.warn(read(ptr, len)),
      now: () => Date.now(),
      offset: () => -new Date().getTimezoneOffset(),
    },
  };
  const { instance } = await WebAssembly.instantiateStreaming(source, imports);
  wasm = instance.exports;
  wasm.alu_create(platformCode(), bodySize, sidebar);

  let running = false;
  const settle = () => {
    while (queue.length) send(queue.shift());
  };
  return {
    capabilities,
    ops(json) {
      wasm.alu_ops(...pass(json), running ? 1 : 0);
      if (running) settle();
    },
    start() {
      wasm.alu_run();
      running = true;
      settle();
      document.addEventListener('keydown', onKeyDown);
      root.addEventListener('contextmenu', onContextMenu);
      new ResizeObserver(() => send(resized())).observe(root);
    },
  };
}
