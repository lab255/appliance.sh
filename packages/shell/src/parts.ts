/** The pieces of Aluminium the board is made of, as small typed functions. */

import {
  announce,
  Column,
  computed,
  Dyn,
  effect,
  onAppEvent,
  onCleanup,
  Row,
  Scroll,
  sendOp,
  Show,
  signal,
  Surface,
  Text,
  ui,
  useWindowSize,
  type Child,
  type Color,
  type Signal,
} from 'aluminium';
import type { Status } from './host.ts';
import type { Transcript } from './output.ts';
import { colors, systemOf, target, text } from './tokens.ts';
import { words } from './words.ts';

/** Where the sidebar folds away, and what it takes when it does not. */
export const NARROW = 700;
export const SIDEBAR = 240;

/** Deal buttons to rows by a generous guess of their widths: rows do not wrap. */
export function dealRows(titles: string[], room: number, small = false): number[] {
  const rows = [0];
  let used = 0;
  for (const text of titles) {
    const wide = small ? [...text].length * 7 + 24 : [...text].length * 8 + 36;
    if (used > 0 && used + wide > room) {
      rows.push(0);
      used = 0;
    }
    used += wide;
    rows[rows.length - 1]++;
  }
  return rows;
}

/** Buttons beside each other, on more rows where there is no room. `titles`: the longest that each says. */
export function buttons(all: { title: string; draw: () => Child }[], small = false): Child {
  const size = useWindowSize();
  const rows = computed(() => {
    const { width } = size.get();
    // What pages and cards leave free on both sides.
    const room = width - (width < NARROW ? 0 : SIDEBAR) - 72;
    return dealRows(
      all.map(({ title }) => title),
      room,
      small
    ).join();
  });
  return Dyn(() => {
    let nth = 0;
    return Column(
      ...rows
        .get()
        .split(',')
        .map((count) => Row(...all.slice(nth, (nth += Number(count))).map(({ draw }) => draw())).gap(8))
    ).gap(8);
  });
}

/** What the sidebar lists, and what is below that at its foot. */
export type Rows = Record<
  'items' | 'footer',
  { key: string; title: string; icon: ui.IconName; badge?: string; section?: string }[]
>;

type Says = string | (() => string);
// The text roles of tokens.ts. Body is plain `Text`, whose size is the system's
// own and follows the person's setting, so a heading takes only its weight.
export const title = (says: Says) => Text(says).fontSize(text.title.size).fontWeight(text.title.weight!);
export const heading = (says: Says) => Text(says).fontWeight(text.heading.weight!);
export const caption = (says: Says) => Text(says).fontSize(text.caption.size).color(colors.secondaryLabel);
export const mono = (says: Says) => Text(says).fontFamily('mono').fontSize(text.mono.size);

export const icon = (name: ui.IconName) => ui.Icon({ icon: name, size: 14, color: 'secondaryLabel', shrink: 0 });

/** What is drawn on it, and the colour it has where nothing else is said. Each has a shape of its own. */
const SIGNS = {
  good: colors.success,
  bad: colors.danger,
  warning: colors.warning,
  info: colors.info,
  /** For how long, or since when. */
  time: colors.warning,
  runs: colors.success,
  none: colors.secondaryLabel,
  /** Nothing on it. */
  dot: colors.secondaryLabel,
};
type Sign = keyof typeof SIGNS;
/**
 * A small sign beside words that say the same. It is full of its colour: of an
 * icon's outline a Mac draws less than half, which is under 3:1. The words are
 * all that a screen reader is told.
 */
export function mark(of: Sign, size = 14, color: Color = SIGNS[of]) {
  const part = (height: number, width = 2) =>
    Surface().width(width).height(height).background(colors.controlBackground);
  // Three, one on the other: of each, a Mac draws less than half of the colour.
  const icon = (name: ui.IconName) =>
    Row(
      ...[0, -12, -12].map((left) =>
        ui.Icon({ icon: name, size: 12, color: colors.controlBackground, margin: { left } })
      )
    );
  const draw: Record<Sign, () => Child> = {
    good: () => icon('check'),
    bad: () => icon('close'),
    warning: () => Column(part(5), part(2)).gap(1),
    info: () => Column(part(2), part(5)).gap(1),
    // The hands of a clock, which meet in the middle.
    time: () => Column(part(4), part(2, 5)).align('start').margin({ left: 3, bottom: 4 }),
    // A triangle, which nothing here can draw in one.
    runs: () =>
      Row(...[8, 6, 6, 4, 4, 2].map((height) => part(height, 1)))
        .align('center')
        .margin({ left: 1 }),
    none: () => part(2, 6),
    dot: () => part(0, 0),
  };
  return Surface(draw[of]())
    .width(size)
    .height(size)
    .shrink(0)
    .align('center')
    .justify('center')
    .cornerRadius(size / 2)
    .background(color)
    .accessibilityHidden();
}

/** Something with an edge of its own, on a page or in a grid. */
export const card = (id: string, ...children: Child[]) =>
  Surface(...children)
    .background(colors.groupBackground)
    .borderColor(colors.groupBorder)
    .borderWidth(1)
    .cornerRadius(8)
    .padding(12)
    .gap(8)
    .align('stretch')
    .testId(id);

/** What an app is known by, as the Catalogue has no icons: its first letter. */
export const tile = (name: string, size = 48) =>
  Surface(title([...name.trim()][0]?.toUpperCase() ?? '').color(colors.secondaryLabel))
    .width(size)
    .height(size)
    .shrink(0)
    .align('center')
    .justify('center')
    .cornerRadius(size / 5)
    .background(colors.groupBackground)
    .borderColor(colors.groupBorder)
    .borderWidth(1)
    .accessibilityHidden();

/** How a project, a card, a service or an app is. */
export type State =
  | 'running'
  | 'working'
  | 'starting'
  | 'stopping'
  | 'stopped'
  | 'failed'
  | 'missing'
  | 'done'
  | 'idle'
  | 'ready'
  | 'waiting';
/** `working`: what runs to its end, not for as long as it is wanted. */
const STATES: Record<State, { sign: Sign | 'square'; color?: Color; says: string }> = {
  running: { sign: 'runs', says: words.state.running },
  working: { sign: 'runs', color: colors.info, says: words.state.running },
  starting: { sign: 'time', color: colors.info, says: words.state.starting },
  stopping: { sign: 'time', color: colors.info, says: words.state.stopping },
  stopped: { sign: 'square', says: words.state.stopped },
  failed: { sign: 'bad', says: words.state.failed },
  missing: { sign: 'warning', says: words.state.missing },
  done: { sign: 'good', says: words.state.done },
  idle: { sign: 'none', says: words.state.idle },
  ready: { sign: 'dot', says: words.state.ready },
  waiting: { sign: 'time', color: colors.secondaryLabel, says: words.state.waiting },
};
/** The word for it, where the system draws the rest: a row of the sidebar. */
export const stateWord = (state: State) => STATES[state].says;

/** How a command went. `stays`: it is meant to run until it is stopped. */
export const commandState = (status: Status, stays = false): State => {
  if (status.is === 'running') return stays ? 'running' : 'working';
  if (status.is !== 'done') return status.is;
  return status.code === 0 ? 'done' : status.code < 0 ? 'stopped' : 'failed';
};
export const commandSays = (status: Status) =>
  status.is === 'done' && status.code > 0 ? words.state.exit(status.code) : stateWord(commandState(status));

/**
 * A state, as an icon and a word: its colour is never the only sign. `of` is what
 * is in that state, for assistive technology. `says`: more than the word, if
 * there is more. `id` is for tests.
 */
export function chip(state: () => State, of: string, { id, says }: { id: string; says?: () => string }) {
  const word = says ?? (() => stateWord(state()));
  const row = Row(
    Dyn(() => {
      const { sign, color } = STATES[state()];
      // The one that is no disc.
      return sign === 'square'
        ? Surface()
            .width(10)
            .height(10)
            .margin(2)
            .cornerRadius(2)
            .background(colors.secondaryLabel)
            .accessibilityHidden()
        : mark(sign, 14, color);
    }).shrink(0),
    caption(word)
      .accessibilityLabel(() => words.state.of(of, word()))
      .testId(id)
  )
    .gap(4)
    .align('center');
  return Surface(row).shrink(0).accessibilityRole('status');
}

/** Where Return is for the default button, wherever the focus is. */
const RETURN_IS_DEFAULT = systemOf(navigator.platform) === 'mac';

export interface Reached {
  get(): boolean;
  set(on: boolean): void;
}

/**
 * Return presses it too, while it has the focus. A Mac presses what we draw only
 * with Space, and gives Return to a default button: this one is it for as long.
 * Windows and Linux give Return to what has the focus, so there it keeps its role.
 *
 * `reached`: whether it has the focus, for one that is drawn anew in its place.
 */
export function pressedByReturn(
  view: ReturnType<typeof Surface>,
  otherwise: 'normal' | 'cancel' = 'normal',
  reached: Reached = signal(false)
) {
  if (!RETURN_IS_DEFAULT) return view.role(otherwise);
  return view.onFocus((on) => reached.set(on)).role(() => (reached.get() ? 'default' : otherwise));
}

/** How large an icon button is that says nothing of its size. */
export const ICON_BUTTON = Math.max(26, target);

/** A button that is an icon. Its name is for assistive technology, and shown when pointed at. */
export function iconButton(
  name: ui.IconName,
  label: string | (() => string),
  run: () => void,
  options: {
    size?: number;
    on?: () => boolean;
    enabled?: () => boolean;
    hint?: () => string;
    round?: boolean;
    quiet?: boolean;
    /** Escape presses it, wherever the focus is. */
    cancels?: boolean;
    /** See `pressedByReturn`. */
    reached?: Reached;
  } = {}
) {
  const { size = 26, on = () => false, enabled = () => true, hint, round, quiet, cancels, reached } = options;
  // What is drawn stays as large. What can be pressed is never too small.
  const room = Math.max(size, target);
  const over = signal(false);
  const marked = () => on() && !quiet && enabled();
  const button = Surface(
    ui.Icon({
      icon: name,
      size: Math.round(size / 2),
      color: () => (marked() ? colors.onMark : enabled() ? colors.label : colors.tertiaryLabel),
    })
  )
    .width(room)
    .height(room)
    .shrink(0)
    .align('center')
    .justify('center')
    .cornerRadius(round || size > 30 ? room / 2 : 7)
    .background(() => {
      if (marked()) return colors.mark;
      if (!enabled()) return colors.clear;
      return on() ? colors.selectedBackground : over.get() ? colors.fillHover : colors.clear;
    })
    .accessibilityRole('button')
    .accessibilityLabel(label)
    .tooltip(hint ?? label)
    .onHover((is) => over.set(is))
    .enabled(enabled)
    .onClick(run);
  // It has one role at a time, so with the focus on it Escape is its shortcut.
  if (cancels && RETURN_IS_DEFAULT) button.keyEquivalent('escape');
  return pressedByReturn(button, cancels ? 'cancel' : 'normal', reached);
}

/**
 * In a browser, the browser's own checkboxes: it draws a ring round the box. Round
 * one that Aluminium draws there, the ring has an empty place in it too. And its
 * own lists, which a phone shows in its way.
 */
const controlStyle = typeof document === 'undefined' ? 'auto' : 'native';
export const checkbox = (of: ui.CheckboxProps) => ui.Checkbox({ ...of, controlStyle });
export const select = (of: ui.SelectProps) => ui.Select({ ...of, controlStyle });

/** A view that takes the space left over, however tall its content is. */
export const fill = (child: Child) => Column(child).grow().height(0).minHeight(0).alignSelf('stretch');
export const scroll = (...children: Child[]) =>
  Scroll(
    Column(...children)
      .padding(20)
      .gap(16)
      .alignSelf('stretch')
  );
/**
 * A page of ours, which can be commented on like the parts of a board. It may be
 * shorter than what is in it, as in CSS, or a tall one is drawn over what is below.
 */
export const own = (name: string, child: Child) =>
  Surface(child).align('stretch').grow().minHeight(0).testId(`page.${name}`);

/** What is wrong with what was filled in. It is said each time, also if it is the same again. */
export function formError() {
  const says = signal('');
  return {
    get: () => says.get(),
    set: (text: string) => {
      says.set(text);
      tell(text);
    },
  };
}
export const message = (says: { get(): string }, id: string) =>
  Show(
    () => says.get() !== '',
    () =>
      Surface(
        Text(() => says.get())
          .color(colors.danger)
          .wrap()
          .testId(id)
      )
        .align('stretch')
        .accessibilityRole('status')
  );

const epochs = new WeakMap<Transcript, Signal<number>>();

/** Make the signal a transcript's views follow. Call it outside any view. */
export function watchClears(transcript: Transcript): Transcript {
  const epoch = signal(0);
  epochs.set(transcript, epoch);
  transcript.onClear = () => epoch.update((n) => n + 1);
  return transcript;
}

/** A transcript on screen. Each time it is drawn it is a new view, by its key: it is filled from the start. */
export const log = (transcript: Transcript, maxLines: number) =>
  Dyn(() => {
    epochs.get(transcript)?.get();
    const handle = ui.LogView.handle();
    onCleanup(transcript.attach((text) => handle.append(text)));
    return ui.LogView({
      key: nextId++,
      handle,
      maxLines,
      grow: true,
      height: 0,
      minHeight: 0,
      alignSelf: 'stretch',
    });
  });

// ---------------------------------------------------------------------------
// Alerts, toasts and commands. The core carries these out; the app sends
// them as ops and hears the answers as events.

/** Far from those that Aluminium gives what is made with its own functions, as a plugin may. */
let nextId = 2 ** 32;
const answers = new Map<number, (yes: boolean) => void>();
/** Since when each question that is on the screen can be read. */
const readable = new Map<number, number>();
/** So long after that a press counts, in milliseconds: before, it was meant for something else. */
export const READ = 1000;
/** Counts how often Appliance came to the front. */
export const fronted = signal(0);
/** Told whether the system could open an address. */
const opening = new Map<number, (opened: boolean) => void>();
/** The dialog for a file that is open. There is one at a time, and each is answered once. */
let choosing: { id: number; then: (path: string | null) => void } | null = null;
const toastActions = new Map<number, () => void>();
const commands = new Map<string, () => void>();
/** Told what is typed in the search field of the window's toolbar. */
let searched: (text: string) => void = () => undefined;

/** Hear the answers. Call it once, while building the window. */
export function hearShellEvents(): () => void {
  return onAppEvent((event) => {
    // The one that has nothing to say but its name.
    if (typeof event === 'string') {
      for (const id of readable.keys()) readable.set(id, performance.now());
      fronted.update((n) => n + 1);
    } else if (event.AlertShown) readable.set(event.AlertShown.id, performance.now());
    else if (event.UrlOpened) {
      const { id, opened } = event.UrlOpened;
      opening.get(id)?.(opened);
      opening.delete(id);
    } else if (event.Alert) {
      const { id, button } = event.Alert;
      answers.get(id)?.(button === 0);
      answers.delete(id);
      readable.delete(id);
    } else if (event.FileDialog) {
      const { id, paths } = event.FileDialog;
      if (!choosing || id !== choosing.id) return;
      const { then } = choosing;
      choosing = null;
      // None is Cancel.
      if (paths.length) then(pathOf(paths[0]));
    } else if (event.ToolbarSearch) searched(event.ToolbarSearch.text);
    else if (event.ToastAction) toastActions.get(event.ToastAction.callback)?.();
    else if (event.Command) commands.get(event.Command.id)?.();
    else if (event.CallbacksRetired) {
      for (const id of event.CallbacksRetired.callbacks) toastActions.delete(id);
    }
  });
}

/**
 * Ask before doing something. `action.title` is the button's own verb. It is
 * `destructive` if it ends what is running, deletes or undoes something, or may:
 * Cancel is then the default. Otherwise the action is. Escape always cancels.
 */
export function ask(
  question: string,
  message: string,
  action: { title: string; destructive: boolean },
  then: () => void
): void {
  show(question, message, buttonsOf(action), (yes) => yes && then());
}

// A button has one role. Escape closes an alert that has no Cancel role
// without choosing anything, which is not a yes either.
const buttonsOf = ({ title, destructive }: { title: string; destructive: boolean }) =>
  destructive
    ? [
        { title, role: 'Destructive' },
        { title: words.cancel, role: 'Default' },
      ]
    : [
        { title, role: 'Default' },
        { title: words.cancel, role: 'Cancel' },
      ];

/** `then` is told whether it was the first button. */
function show(
  question: string,
  message: string,
  buttons: { title: string; role: string }[],
  then: (first: boolean) => void
): number {
  const id = nextId++;
  answers.set(id, then);
  sendOp({
    ShowAlert: {
      id,
      window: 1,
      options: {
        style: 'Informational',
        title: question,
        message,
        buttons,
        behavior: 'Block',
        presentation: 'Auto',
        suppression: null,
      },
    },
  });
  return id;
}

/** Whoever is asked may be looking at something else, so the window comes to them. */
const come = () => sendOp({ FocusWindow: { window: 1 } });

/**
 * Ask whether something may be that did not begin here. It comes by itself, so a yes counts only once it can have been
 * read. `over`: the answer counts no more, and the question goes.
 */
export function askWhether(
  question: string,
  message: string,
  yes: string,
  over: AbortSignal
): Promise<boolean | 'early'> {
  return new Promise((done) => {
    if (over.aborted) return done(false);
    const close = () => sendOp({ CloseAlert: { id } });
    come();
    const id = show(question, message, buttonsOf({ title: yes, destructive: true }), (is) => {
      over.removeEventListener('abort', close);
      const since = readable.get(id);
      done(is && (since === undefined || performance.now() - since < READ) ? 'early' : is);
    });
    over.addEventListener('abort', close);
  });
}

/** Say something that has to be seen. Nothing but the person ends it. Returns whether they chose `action`. */
export function notify(title: string, message: string, action?: string): Promise<boolean> {
  return new Promise((done) => {
    come();
    const ok = { title: words.done, role: 'Default' };
    if (action) show(title, message, [{ title: action, role: 'Normal' }, ok], done);
    else show(title, message, [ok], () => done(false));
  });
}

/** Open it in the person’s browser. Nothing of it is written down. Returns whether the system could. */
export function openAddress(url: string): Promise<boolean> {
  return new Promise((done) => {
    const id = nextId++;
    opening.set(id, done);
    sendOp({ OpenUrl: { id, url } });
  });
}
export const copy = (text: string) => sendOp({ SetClipboardText: { text } });

/**
 * A path as it is given to a command, which takes only text. It comes in the system's own units
 * if it is none. Then there is no path: the nearest text to it can be the path of another file.
 */
function pathOf({ Utf8, Unix, Windows }: { Utf8?: string; Unix?: number[]; Windows?: number[] }): string | null {
  if (Utf8 !== undefined) return Utf8;
  if (Windows) {
    const path = String.fromCharCode(...Windows);
    // Half of a pair, which UTF-8 has no way to write.
    return /\p{Surrogate}/u.test(path) ? null : path;
  }
  try {
    return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(new Uint8Array(Unix!));
  } catch {
    return null;
  }
}

/**
 * Let a file be chosen, in the system's own dialog. A browser has none for the files of this computer.
 * `then` gets null for one that can't be told to a command.
 */
export function chooseFile(title: string, extension: string, then: (path: string | null) => void): void {
  if (choosing) return;
  const id = nextId++;
  choosing = { id, then };
  sendOp({
    ShowFileDialog: {
      id,
      window: 1,
      kind: 'Open',
      options: {
        title,
        allowed_extensions: [extension],
        default_filename: null,
        multiple: false,
        directories: false,
        presentation: 'Sheet',
      },
    },
  });
}

export function toast(message: string, action?: { title: string; run: () => void }): void {
  const id = nextId++;
  if (action) toastActions.set(id, action.run);
  sendOp({
    ShowToast: {
      window: 1,
      toast: {
        id: `toast-${id}`,
        message,
        action: action ? { title: action.title, callback: id } : null,
        timeout_ms: 5000,
      },
    },
  });
}

/**
 * Have a screen reader say it, without moving anything. `assertive` goes before what waits, and
 * is only for what stops the person. Toasts and questions are said by themselves.
 */
export function tell(message: string, priority: 'polite' | 'assertive' = 'polite'): void {
  announce(message, { priority });
}

/** Say it when it comes about. What is there when a page opens is read on the way, so that is not said. */
export function tells(what: () => string): void {
  let before: string | null = null;
  effect(() => {
    const now = what();
    if (before !== null && now !== before) tell(now);
    before = now;
  });
}

export interface Command {
  id: string;
  title: string;
  group: 'File' | 'View' | { Custom: string };
  icon?: string;
  /** A character pressed with ⌘, or Ctrl elsewhere. */
  key?: string;
  shift?: boolean;
  help?: string;
  destructive?: boolean;
  run: () => void;
}

/** Set the app's menus and shortcuts. */
export function setCommands(all: Command[], mac: boolean): void {
  const groups: [Command['group'], { Command: string }[]][] = [];
  for (const command of all) {
    commands.set(command.id, command.run);
    const key = JSON.stringify(command.group);
    let group = groups.find(([g]) => JSON.stringify(g) === key);
    if (!group) groups.push((group = [command.group, []]));
    group[1].push({ Command: command.id });
  }
  sendOp({
    SetCommands: {
      commands: all.map((command) => ({
        id: command.id,
        title: command.title,
        icon: command.icon ?? null,
        shortcut: command.key
          ? { key: { Character: command.key }, modifiers: (mac ? 8 : 2) | (command.shift ? 1 : 0) }
          : null,
        role: command.destructive ? 'Destructive' : 'Normal',
        enabled: true,
        checked: null,
        help: command.help ?? '',
        confirm: null,
        callback: nextId++,
      })),
      groups,
      standard: { edit: true, window: true, quit: true },
    },
  });
}

/** A search field in the window's toolbar. `text`: what it starts with. */
export interface ToolbarSearch {
  placeholder: string;
  text: string;
  run: (text: string) => void;
}
/** Set the window's toolbar, from commands that are set. Its search field is a new one each time. */
export function setToolbar(ids: string[], search?: ToolbarSearch): void {
  searched = search?.run ?? (() => undefined);
  const roles: unknown[] = ids.map((Command) => ({ Command }));
  // By another id, as the same one again would not be put back to `text`.
  if (search) {
    const { placeholder, text } = search;
    roles.push({ Search: { id: `search-${nextId++}`, placeholder, text } });
  }
  const items = roles.map((role) => ({ role, placement: null }));
  // Its row is there either way on a Mac and Windows. With nothing in it, the button for
  // the sidebar in a narrow window would be in the page, and elsewhere in the toolbar.
  if (!items.length && systemOf(navigator.platform) !== 'linux') items.push({ role: 'FlexibleSpace', placement: null });
  sendOp({ SetToolbar: { window: 1, items } });
}

export const setCommandState = (command: string, enabled: boolean, checked: boolean | null = null) =>
  sendOp({ SetCommandState: { command, enabled, checked } });
