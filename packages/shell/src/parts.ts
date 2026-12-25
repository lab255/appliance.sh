/** The pieces of Aluminium the board is made of, as small typed functions. */

import {
  Column,
  Composite,
  Dyn,
  onAppEvent,
  Scroll,
  sendOp,
  Show,
  signal,
  Surface,
  Text,
  type Child,
  type Color,
  type Signal,
} from 'aluminium';
import type { Transcript } from './output.ts';

export const SECONDARY: Color = { system: 'secondaryLabel' };
export const GOOD: Color = '#5fd08a';
export const BAD: Color = '#ff7b72';
export const BUSY: Color = '#6cb4ff';

export const caption = (text: string | (() => string)) => Text(text).fontSize(12).color(SECONDARY);
export const heading = (text: string) => Text(text).fontWeight(600);
export const title = (text: string) => Text(text).fontSize(18).fontWeight(600);

export const icon = (name: string) =>
  Composite('Icon', { icon: name, size: 14, color: { token: 'SecondaryLabel' } }).shrink(0);

/** A button that is an icon. Its name is for assistive technology, and shown when pointed at. */
export function iconButton(
  name: string,
  label: string | (() => string),
  run: () => void,
  options: {
    size?: number;
    on?: () => boolean;
    enabled?: () => boolean;
    hint?: () => string;
    round?: boolean;
    quiet?: boolean;
  } = {}
) {
  const { size = 26, on = () => false, enabled = () => true, hint, round, quiet } = options;
  const over = signal(false);
  const blue = () => on() && !quiet;
  return Surface(
    Composite('Icon', { icon: name, size: Math.round(size / 2), color: () => (blue() ? '#0b1a2b' : '#ffffffd9') })
  )
    .width(size)
    .height(size)
    .shrink(0)
    .align('center')
    .justify('center')
    .cornerRadius(round || size > 30 ? size / 2 : 7)
    .background(() => (blue() ? BUSY : on() || (over.get() && enabled()) ? '#ffffff1f' : '#ffffff00'))
    .opacity(() => (enabled() ? 1 : 0.4))
    .accessibilityRole('button')
    .accessibilityLabel(label)
    .tooltip(hint ?? label)
    .onHover((is) => over.set(is))
    .enabled(enabled)
    .onClick(run);
}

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

export const message = (text: { get(): string }, id: string) =>
  Show(
    () => text.get() !== '',
    () =>
      Text(() => text.get())
        .color(BAD)
        .wrap()
        .testId(id)
  );

const epochs = new WeakMap<Transcript, Signal<number>>();

/** Make the signal a transcript's views follow. Call it outside any view. */
export function watchClears(transcript: Transcript): Transcript {
  const epoch = signal(0);
  epochs.set(transcript, epoch);
  transcript.onClear = () => epoch.update((n) => n + 1);
  return transcript;
}

/** A transcript on screen. A cleared one gets a new view: a log only grows. */
export const log = (transcript: Transcript, maxLines: number, label: string) =>
  Dyn(() => {
    epochs.get(transcript)?.get();
    return Composite('LogView', {
      append: (write: (text: string) => void) => transcript.attach(write),
      maxLines,
      followTail: true,
    })
      .accessibilityLabel(label)
      .grow()
      .height(0)
      .minHeight(0)
      .alignSelf('stretch');
  });

// ---------------------------------------------------------------------------
// Alerts, toasts and commands. The core carries these out; the app sends
// them as ops and hears the answers as events.

let nextId = 1;
const answers = new Map<number, (yes: boolean) => void>();
const toastActions = new Map<number, () => void>();
const commands = new Map<string, () => void>();

/** Hear the answers. Call it once, while building the window. */
export function hearShellEvents(): () => void {
  return onAppEvent((event) => {
    if (event.Alert) {
      answers.get(event.Alert.id)?.(event.Alert.button === 0);
      answers.delete(event.Alert.id);
    } else if (event.ToastAction) toastActions.get(event.ToastAction.callback)?.();
    else if (event.Command) commands.get(event.Command.id)?.();
    else if (event.CallbacksRetired) {
      for (const id of event.CallbacksRetired.callbacks) toastActions.delete(id);
    }
  });
}

/**
 * Ask before doing something. `action.title` is the button's own verb. It is
 * `destructive` if it ends what is running, deletes or undoes something, or may:
 * Return then answers Cancel, as Escape always does. Otherwise Return does it.
 */
export function ask(
  question: string,
  message: string,
  action: { title: string; destructive: boolean },
  then: () => void
): void {
  const id = nextId++;
  answers.set(id, (yes) => yes && then());
  sendOp({
    ShowAlert: {
      id,
      window: 1,
      options: {
        style: 'Informational',
        title: question,
        message,
        // A button has one role. Escape closes an alert that has no Cancel
        // role without choosing anything, which is not a yes either.
        buttons: action.destructive
          ? [
              { title: action.title, role: 'Destructive' },
              { title: 'Cancel', role: 'Default' },
            ]
          : [
              { title: action.title, role: 'Default' },
              { title: 'Cancel', role: 'Cancel' },
            ],
        behavior: 'Block',
        presentation: 'Auto',
        suppression: null,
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

/** Set the app's menus and shortcuts, and the window's toolbar from some of them. */
export function setCommands(all: Command[], toolbar: string[], mac: boolean): void {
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
  sendOp({ SetToolbar: { window: 1, items: toolbar.map((Command) => ({ role: { Command }, placement: null })) } });
}

export const setCommandState = (command: string, enabled: boolean, checked: boolean | null = null) =>
  sendOp({ SetCommandState: { command, enabled, checked } });
