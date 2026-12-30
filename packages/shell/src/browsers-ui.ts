/** Appliance used from a browser: its part of the Settings. */

import { Button, Column, Dyn, effect, Row, type Child } from 'aluminium';
import type { State } from './browser-asks.ts';
import type { BrowserDesk } from './browsers.ts';
import { caption, card, fronted, heading } from './parts.ts';
import { banner, ways } from './states.ts';
import { words } from './words.ts';

const time = (at: string) => new Date(at).toLocaleTimeString(undefined, { timeStyle: 'short' });

/** What did not work for a browser. Only the person at the computer is told what it was. */
const problem = (last: State['problems'][number] | undefined, id: string): Child[] =>
  last
    ? [
        caption(words.browsers.problem(time(last.at), last.why))
          .wrap()
          .testId(id),
      ]
    : [];

function guest({ browser, code, since }: State['guests'][number], n: number, state: State, desk: BrowserDesk): Child {
  return Column(
    Row(
      Column(heading(browser), caption(words.browsers.since(code, time(since))).wrap())
        .gap(2)
        .grow()
        .width(0)
        .minWidth(0),
      Button(words.browsers.end)
        .controlSize('small')
        .accessibilityLabel(words.browsers.endOne(browser, code))
        .testId(`settings.browsers.end.${n}`)
        .onClick(() => void desk.end(code))
    )
      .gap(8)
      .align('center'),
    ...problem(state.problems.filter(({ call }) => call?.code === code).at(-1), `settings.browsers.problem.${n}`)
  )
    .gap(4)
    .align('stretch');
}

/** Everything but the switch. */
function inside(desk: BrowserDesk): Child[] {
  const says = words.browsers;
  const state = desk.now.get()!;
  if (desk.signingIn.get())
    return [
      caption(says.signingIn).wrap(),
      ways([{ title: words.cancel, id: 'settings.browsers.cancel', run: () => void desk.stopSignIn() }], false),
    ];
  if (!state.on)
    return state.isTooOld || desk.isTooOld.get()
      ? [banner('failed', { id: 'settings.browsers.too-old', message: says.oldCommand })]
      : [];
  const again = [{ title: words.tryAgain, id: 'settings.browsers.again', run: () => void desk.turn(true) }];
  if (state.use === 'taken' || desk.isUnsure.get())
    return [banner('failed', { id: 'settings.browsers.taken', ...says.taken, actions: again })];
  if (state.use === 'failed') {
    const said = state.problems.at(-1)?.why;
    return [banner('failed', { id: 'settings.browsers.failed', ...says.failed, actions: again, said })];
  }
  if (state.use !== 'on') return [caption(says.starting)];
  if (desk.isSignedIn.get() === false)
    return [
      banner('warning', {
        id: 'settings.browsers.signed-out',
        ...says.signedOut,
        actions: [{ title: says.signIn, id: 'settings.browsers.sign-in', run: () => void desk.signIn() }],
      }),
    ];
  const { guests, problems } = state;
  const others = problems.filter(({ call }) => !guests.some(({ code }) => code === call?.code));
  return [
    ways([
      { title: says.open, id: 'settings.browsers.open', run: () => void desk.open() },
      { title: says.copy, id: 'settings.browsers.copy', run: () => void desk.copy() },
    ]),
    ...guests.map((one, n) => guest(one, n, state, desk)),
    ...(guests.length
      ? [ways([{ title: says.endAll, id: 'settings.browsers.end-all', run: () => void desk.end(null) }], false)]
      : []),
    ...problem(others.at(-1), 'settings.browsers.problem'),
  ];
}

export function browsersCard(desk: BrowserDesk): Child {
  // The person may have signed in or out elsewhere.
  effect(() => {
    fronted.get();
    void desk.look();
  });
  return Dyn(() => {
    const on = desk.now.get()?.on ?? false;
    const { turnOn, turnOff } = words.settings;
    return card(
      'settings.browsers.card',
      Row(
        heading(words.browsers.title).grow(),
        Button(on ? turnOff : turnOn)
          .controlSize('small')
          .accessibilityLabel(words.browsers.turn(on))
          .testId('settings.browsers')
          .enabled(() => desk.now.get() !== null && !desk.signingIn.get())
          .onClick(() => void desk.turn(!on))
      )
        .gap(8)
        .align('center'),
      caption(on ? words.browsers.on : words.browsers.off).wrap(),
      ...(desk.now.get() ? inside(desk) : [])
    );
  });
}
