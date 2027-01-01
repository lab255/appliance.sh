/**
 * What a page shows when it can't show what it is for: it is loading, there is
 * nothing yet, it failed, what it has is old, or this computer can't do it. Each
 * is drawn here once, so that they look and work alike everywhere.
 *
 * The bar is Aluminium's own `ProgressView`. Its `EmptyState` and `Banner` are
 * not used: they have an icon on some systems only, one button at most, and a
 * title that is cut off in a narrow window.
 */

import { Button, Column, onCleanup, Row, Show, signal, Surface, Text, ui, type Child } from 'aluminium';
import type { Trouble } from './host.ts';
import { buttons, caption, heading, ICON_BUTTON, iconButton, mark, mono, tell, title } from './parts.ts';
import { colors, systemOf } from './tokens.ts';
import { words } from './words.ts';

/** How high a line of text is, which an icon button beside it does not make higher. */
const LINE = 18;

/** What a person can do about it. */
export interface Way {
  title: string;
  /** For tests. */
  id: string;
  run: () => void;
  enabled?: () => boolean;
}

/** The first is the one we would take, and the only one that stands out, as long as it `stands`. `more`: what comes after them. */
export const ways = (all: Way[], stands: boolean | (() => boolean) = true, more: Parameters<typeof buttons>[0] = []) =>
  buttons([
    ...all.map(({ title, id, run, enabled = () => true }, n) => ({
      title,
      draw: () =>
        Button(title)
          .role(() => (n === 0 && (typeof stands === 'function' ? stands() : stands) ? 'default' : 'normal'))
          .testId(id)
          .enabled(enabled)
          .onClick(run),
    })),
    ...more,
  ]);

const warning = {
  sign: 'warning',
  says: words.states.warning,
  color: colors.warning,
  background: colors.warningBackground,
} as const;
const KINDS = {
  failed: { sign: 'bad', says: words.states.problem, color: colors.danger, background: colors.dangerBackground },
  offline: warning,
  warning,
  unavailable: { sign: 'info', says: words.states.note, color: colors.info, background: colors.infoBackground },
  note: { sign: 'info', says: words.states.note, color: colors.info, background: colors.infoBackground },
} as const;

/**
 * Something about all that is below it. It stays as long as it is so, or until it is closed where it can be.
 * `said`: the program's own words, folded.
 */
export function banner(
  kind: keyof typeof KINDS,
  {
    id,
    title,
    message,
    actions = [],
    said,
    copied = false,
    close,
  }: {
    id: string;
    title?: string;
    message: string;
    actions?: Way[];
    said?: string;
    /** The message can be selected, as it has what a person may need again. */
    copied?: boolean;
    close?: () => void;
  }
): Child {
  const { sign, says, color, background } = KINDS[kind];
  const box = Surface(
    Row(
      // What is drawn is silent, so what it says is around it.
      Surface(mark(sign, 16)).shrink(0).margin({ top: 1 }).accessibilityRole('image').accessibilityLabel(says),
      Column(
        Column(...(title ? [heading(title).wrap()] : []), Text(message).wrap().selectable(copied)).gap(4),
        ...(said
          ? [details(id, said, (open) => ways(actions, false, [open]))]
          : actions.length
            ? [ways(actions, false)]
            : [])
      )
        .gap(8)
        .grow()
        .width(0)
        .minWidth(0),
      // As high as a line of text.
      ...(close
        ? [
            iconButton('close', words.close, close)
              .margin((LINE - ICON_BUTTON) / 2)
              .testId(`${id}.close`),
          ]
        : [])
    )
      .gap(8)
      .align('start')
  )
    .background(background)
    .borderColor(systemOf(navigator.platform) === 'windows' ? colors.groupBorder : color)
    .borderWidth(1)
    .cornerRadius(8)
    .padding(12)
    .align('stretch')
    .testId(id);
  return kind === 'failed' || kind === 'offline' ? box.accessibilityRole('status') : box;
}

/** When it is shown at all, and when it says that it is slow. In milliseconds. */
const [SHOWN, SLOW] = [300, 10_000];

/**
 * Something is on its way. Most of it is there at once, so at first this is
 * nothing. `what` names it. `cancel`: how to stop waiting, offered once it is slow.
 */
export function loading(
  what: string,
  { slow = words.states.slow, cancel }: { slow?: string; cancel?: () => void } = {}
) {
  const now = signal<'new' | 'shown' | 'slow'>('new');
  const late = () => {
    now.set('slow');
    tell(slow);
  };
  const timers = [setTimeout(() => now.set('shown'), SHOWN), setTimeout(late, SLOW)];
  onCleanup(() => timers.forEach(clearTimeout));
  return Column(
    Show(
      () => now.get() !== 'new',
      () => ui.ProgressView({ indeterminate: true, label: what })
    ),
    Show(
      () => now.get() === 'slow',
      () =>
        Column(
          caption(slow).wrap(),
          ...(cancel ? [ways([{ title: words.cancel, id: 'loading.cancel', run: cancel }], false)] : [])
        ).gap(12)
    )
  )
    .gap(12)
    .maxWidth(420)
    .align('stretch');
}

/** There is nothing yet. `page`: it is all there is on the page, so its title is the page's. `calm`: nothing has to be done. */
export function empty({
  id,
  icon,
  title: name,
  message,
  more = [],
  actions = [],
  page = false,
  calm = false,
}: {
  id: string;
  icon: ui.IconName;
  title: string;
  message: string;
  /** Between what it says and what can be done. */
  more?: Child[];
  actions?: Way[];
  page?: boolean;
  calm?: boolean | (() => boolean);
}) {
  return Surface(
    ui.Icon({ icon, size: 40, color: colors.secondaryLabel, shrink: 0 }),
    (page ? title(name) : heading(name)).textAlign('center').wrap(),
    Text(message).color(colors.secondaryLabel).textAlign('center').wrap().maxWidth(420),
    ...more,
    ...(actions.length ? [ways(actions, () => !(typeof calm === 'function' ? calm() : calm))] : [])
  )
    .gap(12)
    .padding(24)
    .align('center')
    .justify('center')
    .testId(id);
}

/**
 * What few people need to read, folded until someone wants it. `row` draws the
 * buttons it is under, with the one that opens it. `of`: what it is about, where there are more.
 */
export function details(
  id: string,
  said: string,
  row: (open: Parameters<typeof buttons>[0][number]) => Child,
  of?: string
): Child {
  const open = signal(false);
  const label = () => (open.get() ? words.states.hide : words.states.show);
  return Column(
    row({
      title: words.states.show,
      draw: () => {
        const button = Button(label)
          .controlSize(of ? 'small' : 'regular')
          .testId(`${id}.details`)
          .onClick(() => open.update((on) => !on));
        return of ? button.accessibilityLabel(() => words.choice(label(), of)) : button;
      },
    }),
    // No gap, as that would be there while it is folded too.
    Show(
      () => open.get(),
      () =>
        Surface(mono(said).wrap().selectable())
          .background(colors.controlBackground)
          .borderColor(colors.border)
          .borderWidth(1)
          .cornerRadius(8)
          .padding(12)
          .margin({ top: 8 })
          .align('stretch')
          .testId(`${id}.said`)
    )
  ).align('stretch');
}

/**
 * It did not work. It says what happened and what is safe, then what can be
 * done, the best first. `said`: what the program that failed said, as it did.
 * `stands`: false if a Return that was meant for the page before must not do the first.
 */
export const failed = ({
  id,
  said,
  actions,
  stands = true,
  ...what
}: {
  id: string;
  title: string;
  message: string;
  stands?: boolean;
  said?: string | null;
  actions: Way[];
}) =>
  Column(
    banner('failed', { id, ...what }),
    ...(said
      ? [details(id, said, (more) => ways(actions, stands, [more]))]
      : actions.length
        ? [ways(actions, stands)]
        : [])
  )
    .gap(12)
    .align('stretch');

/** What is below is from a while ago. `checked`: when it was still right. */
export const offline = ({
  id,
  checked,
  again,
  busy,
  ...what
}: {
  id: string;
  title: string;
  message: string;
  checked?: string;
  again: () => void;
  /** It is being checked now. */
  busy: () => boolean;
}) =>
  banner('offline', {
    id,
    title: what.title,
    message: checked ? `${what.message} ${words.states.checked(checked)}` : what.message,
    actions: [{ title: words.tryAgain, id: `${id}.again`, run: again, enabled: () => !busy() }],
  });

/** This computer can't do it. `message` says what does work. */
export const unavailable = (what: { id: string; title?: string; message: string; actions?: Way[] }) =>
  banner('unavailable', what);

/** What `atComputer` says. */
export const atComputerSays = (message: string): string => `${words.remote.goOn}. ${message}`;

/** Nothing is wrong, but it goes on in Appliance itself. */
export const atComputer = (id: string, message: string, actions: Way[] = []): Child =>
  Column(banner('note', { id, title: words.remote.goOn, message }), ...(actions.length ? [ways(actions)] : []))
    .gap(12)
    .align('stretch');

type Says = Record<'failed' | 'failedHelp' | 'unavailable' | 'unavailableHelp', string> &
  Partial<Record<'unreachable' | 'unreachableHelp' | 'unverified' | 'unverifiedHelp', string>>;

/** The title and the message of `trouble`. */
export function troubleSays({ is }: Trouble, says: Says, packaged = false): [title: string, message: string] {
  if (is === 'unavailable')
    return packaged ? [words.states.broken, words.states.brokenHelp] : [says.unavailable, says.unavailableHelp];
  const [title = says.failed, message = says.failedHelp] =
    is === 'unverified'
      ? [says.unverified, says.unverifiedHelp]
      : is === 'unreachable'
        ? [says.unreachable, says.unreachableHelp]
        : is === 'cancelled'
          ? [says.failed, words.states.cancelled]
          : [];
  return [title, message];
}

/**
 * Whatever it is that keeps something from being shown, and trying again.
 * `packaged`: see `Host`. `stands`: see `failed`.
 */
export function trouble(
  id: string,
  why: Trouble,
  says: Says,
  again: () => void,
  packaged = false,
  stands = true
): Child {
  const actions = [{ title: words.tryAgain, id: `${id}.again`, run: again }];
  const [title, message] = troubleSays(why, says, packaged);
  if (why.is === 'unavailable' && !packaged) return unavailable({ id, title, message, actions });
  return failed({ id, title, message, said: why.why, actions, stands });
}
