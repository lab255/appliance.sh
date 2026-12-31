/** The page about an app: what it is, who made it, what it may do, and getting it. */

import { Button, computed, Divider, Dyn, onCleanup, Row, Surface, Text, type Child } from 'aluminium';
import { ABOUT, BROWSE } from './applets.ts';
import type { Desk } from './desk.ts';
import { withWhy } from './failures.ts';
import {
  buttons,
  caption,
  card,
  checkbox,
  chip,
  Column,
  heading,
  mark,
  scroll,
  tell,
  tells,
  tile,
  title,
} from './parts.ts';
import type { Asking, Listing, Owned, Permission, Tier } from './shelf.ts';
import {
  atComputer,
  atComputerSays,
  banner,
  empty,
  failed,
  loading,
  trouble,
  troubleSays,
  unavailable,
} from './states.ts';
import { colors } from './tokens.ts';
import { words } from './words.ts';

export const day = (when: Date) => when.toLocaleDateString(undefined, { dateStyle: 'long' });

/** What a publisher's name is worth, in words. */
const VOUCHED: Record<Tier, string | null> = {
  'first-party': null,
  known: words.browse.known,
  unknown: words.browse.unknown,
};
type Made = Pick<Listing, 'publisher' | 'tier'>;
export const byline = ({ publisher, tier }: Made) => {
  const says = VOUCHED[tier];
  return says ? words.browse.by(publisher, says) : words.browse.firstParty;
};
export const vouched = (made: Made) => {
  return Row(
    mark(made.tier === 'unknown' ? 'warning' : 'good').margin({ top: 1 }),
    // All of it, on more lines if need be: its end is what counts.
    caption(byline(made)).wrap().grow().width(0).minWidth(0)
  )
    .gap(4)
    .align('start');
};

/** What there is to do with one in the Catalogue. `may`: whether it can be done now. */
export function wayTo({ shelf }: Desk, item: Listing) {
  const have = computed(() => shelf.owned.get()?.find((o) => o.id === item.id));
  const is = (): 'busy' | 'open' | 'have' | 'update' | 'get' => {
    if (shelf.busy.get() === item.source) return 'busy';
    const owned = have.get();
    if (!owned) return 'get';
    if (owned.version !== item.version) return 'update';
    return owned.opens ? 'open' : 'have';
  };
  const label = () =>
    ({
      busy: words.browse.getting,
      open: words.open,
      have: words.browse.installed,
      update: words.browse.update,
      get: words.browse.get,
    })[is()];
  const may = () => is() === 'open' || (['get', 'update'].includes(is()) && !shelf.busy.get() && !shelf.stale.get());
  return { is, label, may };
}

/** Beside each other from here: what it is, and what it may do. */
const BESIDE = 760;

/** What an app's page says where something is missing. */
const UNAVAILABLE = {
  ...words.page,
  unavailable: words.browse.unavailable,
  unavailableHelp: words.browse.unavailableHelp,
};

/** What is read again and is as it was is not another one, so that nothing is drawn or said anew. */
function alike<T>(read: () => T | undefined): { get(): T | undefined } {
  const as = computed(() => JSON.stringify(read()));
  const now = computed(() => (as.get() === undefined ? undefined : (JSON.parse(as.get()) as T)));
  return { get: () => now.get() };
}

/** `opened`: it is there as the app was opened, and has no page of its own to show now. */
export function appPage(desk: Desk, id: string, width: () => number, opened = false): Child {
  const { shelf } = desk;
  const listed = alike(() => shelf.listings.get()?.find((l) => l.id === id));
  const owned = alike(() => shelf.owned.get()?.find((o) => o.id === id));
  const asking = computed(() => {
    const now = shelf.asking.get();
    const item = listed.get();
    return now && now.what.source === item?.source && now.what.digest === item.digest ? now : null;
  });
  const wide = computed(() => width() >= BESIDE);
  // What is missing may still be on its way.
  const waits = computed(
    () => (!shelf.listings.get() && !shelf.trouble.get()) || (!shelf.owned.get() && !shelf.ownTrouble.get())
  );
  tells(() => {
    const now = shelf.stopped.get();
    if (now?.id !== id) return '';
    if (!now.why) return words.page.changed;
    return now.why.is === 'computer' ? atComputerSays(now.why.why) : stoppedSays(desk).join('. ');
  });
  const why = opened ? notOpened(desk, id) : () => Column();
  return scroll(
    Row(
      Button(words.page.back)
        .testId('app.back')
        .onClick(() => desk.leaveApp())
    ),
    Dyn(() => {
      const [item, have] = [listed.get(), owned.get()];
      if (!item && !have) {
        // It was there to be opened, so whatever is known of that says more.
        if (opened && (shelf.starting.get() || shelf.pageTrouble.get()))
          return Column(
            Dyn(why),
            Dyn(() => opening(desk, id, id, opened) ?? Column())
          ).align('stretch');
        if (waits.get()) return loading(words.page.loading);
        return empty({
          id: 'app.gone',
          icon: 'search',
          title: words.page.gone,
          message: words.page.goneHelp,
          actions: [{ title: words.installed.browse, id: 'app.browse', run: () => desk.go(BROWSE) }],
        });
      }
      const now = asking.get();
      const top = Column(
        Dyn(why),
        Column(...stopped(desk, id), head(desk, id, item, have, { asked: !!now, opened }))
          .gap(20)
          .align('stretch')
      ).align('stretch');
      const more = [facts(item, have), ...(item ? [about(item)] : [])];
      const updates = !!have && !!item && have.version !== item.version;
      const beside = Column(
        ...(now ? [asks(desk, now, (have ?? item!).name, !!have, updates)] : []),
        ...(have || !now ? [can(desk, item, have, !!now)] : [])
      )
        .gap(20)
        .align('stretch');
      if (wide.get())
        return Row(
          Column(top, ...more)
            .gap(20)
            .align('stretch')
            .grow()
            .width(0)
            .minWidth(0),
          beside.width(330).shrink(0)
        )
          .gap(24)
          .align('start');
      // What is asked comes right after the button that led to it.
      return Column(top, ...(now ? [beside, ...more] : [...more, beside]))
        .gap(20)
        .align('stretch');
    })
  );
}

/** The title and the message of why this computer can't install it. */
const stoppedSays = ({ host }: Desk) => troubleSays({ is: 'unavailable', why: '' }, UNAVAILABLE, host.packaged);

/** Why nothing was installed just now, if so. */
function stopped(desk: Desk, id: string): Child[] {
  const { shelf, host } = desk;
  const now = shelf.stopped.get();
  if (now?.id !== id) return [];
  if (!now.why) return [banner('warning', { id: 'app.changed', message: words.page.changed })];
  if (now.why.is === 'computer') return [atComputer('app.at-computer', now.why.why)];
  const [title, message] = stoppedSays(desk);
  return [
    host.packaged
      ? failed({ id: 'app.stopped', title, message, said: now.why.why, actions: [] })
      : unavailable({ id: 'app.stopped', title, message }),
  ];
}

/** Who made what is there now, or what it would be updated to. One from a file can have the same name as another's. */
const made = (item: Listing | undefined, have: Owned | undefined): Made =>
  have && (!item || have.version === item.version) ? have : item!;

const nameOf = ({ shelf }: Desk, id: string) =>
  (shelf.owned.get()?.find((o) => o.id === id) ?? shelf.listings.get()?.find((l) => l.id === id))?.name ?? id;

/** Why the app that was opened just now has no page, if so. What can be done is where the button is. */
function notOpened(desk: Desk, id: string) {
  const { shelf } = desk;
  tells(() => {
    const [why, lacks] = [shelf.pageTrouble.get(), shelf.lacks.get()];
    const title = words.app.failed(shelf.owned.peek()?.find((o) => o.id === id)?.name ?? id);
    if (why?.is === 'computer') return atComputerSays(why.why);
    return why ? withWhy(title, why.why) : lacks ? `${title}. ${words.app.lacks(lacks)}` : '';
  });
  return () => {
    const [why, lacks] = [shelf.pageTrouble.get(), shelf.lacks.get()];
    if (!why && !lacks) return Column();
    const title = words.app.failed(nameOf(desk, id));
    return Column(
      why?.is === 'computer'
        ? atComputer('player.at-computer', why.why)
        : why
          ? failed({ id: 'player.trouble', title, message: words.app.failedHelp, said: why.why, actions: [] })
          : failed({ id: 'player.lacks', title, message: words.app.lacks(lacks!), actions: [] })
    )
      .margin({ bottom: 20 })
      .align('stretch');
  };
}

/** The starts whose way out had the keyboard. */
const reached = new WeakSet<object>();

/** What takes the place of the buttons while the app is being opened, and after it did not open. Tracked. */
function opening(desk: Desk, id: string, name: string, opened: boolean): Child | null {
  const { shelf } = desk;
  const now = shelf.starting.get();
  if (now?.id === id) {
    // Not of one that is there at once.
    const said = setTimeout(() => tell(words.app.starting(name)), 300);
    onCleanup(() => clearTimeout(said));
    const cancel = Button(words.cancel)
      .role('cancel')
      .testId('app.cancel')
      .onClick(() => shelf.stopOpening());
    // The button that led here is gone. Only once, or if this is drawn anew it is taken from what the person does by then.
    if (!reached.has(now)) cancel.autofocus();
    reached.add(now);
    return Row(
      // A view of its own, so that it gets the keyboard also where it takes the place of another button.
      Dyn(() => cancel),
      Column(loading(words.app.starting(name), { slow: words.app.slow }))
        .grow()
        .width(0)
        .minWidth(0)
    )
      .gap(12)
      .align('start');
  }
  if (!opened) return null;
  const why = shelf.pageTrouble.get();
  // Not the default: a key that is still down from opening it may not do that again.
  if (why && why.is !== 'computer')
    return Row(
      Button(words.tryAgain)
        .testId('player.again')
        .onClick(() => desk.openApp(id))
    );
  const again =
    shelf.lacks.get() &&
    sameAs(
      shelf.listings.get()?.find((l) => l.id === id),
      shelf.owned.get()?.find((o) => o.id === id)
    );
  if (!again) return null;
  return Row(
    Button(words.page.again)
      .testId('player.install')
      .onClick(() => {
        // Its page, as that is where the questions are asked.
        desk.go(ABOUT + id);
        void shelf.get(again);
      })
  );
}

/** `asked`: what it asks for is shown, with the buttons that go on from here. */
function head(
  desk: Desk,
  id: string,
  item: Listing | undefined,
  have: Owned | undefined,
  { asked, opened }: { asked: boolean; opened: boolean }
) {
  const { shelf } = desk;
  const { name } = have ?? item!;
  const open = { title: words.open, id: 'app.open', run: () => desk.openApp(id) };
  const all: { title: string; draw: () => Child }[] = [];
  if (item && !asked) {
    const { is, label, may } = wayTo(desk, item);
    all.push({
      title: words.browse.getting,
      draw: () =>
        Button(label)
          // A key that is still down from opening this page may not install anything.
          .role(() => (is() === 'open' && !opened ? 'default' : 'normal'))
          .testId('app.get')
          .enabled(may)
          .onClick(() => (is() === 'open' ? open.run() : void shelf.get(item))),
    });
  }
  if (have?.opens && have.version !== item?.version)
    all.push({
      title: open.title,
      draw: () =>
        Button(open.title)
          .role(item || opened ? 'normal' : 'default')
          .testId(open.id)
          .onClick(open.run),
    });
  if (have?.running)
    all.push({
      title: words.stop,
      draw: () =>
        Button(words.stop)
          .testId('app.stop')
          .enabled(() => !shelf.busy.get())
          .onClick(() => void shelf.stop(have)),
    });
  // Of one without a page, only that it failed says something.
  const state =
    have && (have.opens || have.trouble)
      ? chip(
          () =>
            shelf.starting.get()?.id === id && !have.running
              ? 'starting'
              : have.trouble
                ? 'failed'
                : have.running
                  ? 'running'
                  : 'stopped',
          name,
          { id: 'app.state' }
        )
      : null;
  // Why it can't be installed or updated, where the button is.
  const off = () => shelf.stale.get() && item && item.version !== have?.version;
  const top = Row(
    tile(name, 72),
    Column(
      Column(title(name).wrap(), vouched(made(item, have)), ...(state ? [Row(state)] : []))
        .gap(4)
        .align('stretch'),
      ...(have && !have.opens ? [caption(words.page.background).wrap()] : []),
      Dyn(() => opening(desk, id, name, opened) ?? buttons(all)),
      Dyn(() =>
        off()
          ? caption(shelf.refused.get() ? words.browse.unverified : words.browse.offline)
              .wrap()
              .testId('app.off')
          : Column()
      )
    )
      .gap(10)
      .align('stretch')
      .grow()
      .width(0)
      .minWidth(0)
  )
    .gap(16)
    .align('start');
  if (!item || have || item.tier !== 'unknown') return top;
  return Column(top, banner('warning', { id: 'app.unknown', message: words.page.unknown(item.publisher) }))
    .gap(16)
    .align('stretch');
}

/**
 * What it asks for, before it is installed. What it can't do without is ticked
 * and stays so. What does nothing yet can't be allowed. `more`: it is there
 * already, and this is what is new. `updates`: to another version.
 */
export function asks({ shelf }: Desk, { needs, changed }: Asking, name: string, more: boolean, updates = false): Child {
  const row = ({ id, text, required, notYet, chosen }: Asking['needs'][number]) => {
    const open = !required && !notYet;
    // Beside the box and not in it, as there they would not go on in a second line.
    const says = Surface(Text(text).wrap(), ...(notYet ? [caption(words.asks.notYet).wrap()] : []))
      .gap(4)
      .align('stretch')
      .grow()
      .width(0)
      .minWidth(0)
      // The box is called this.
      .accessibilityHidden();
    return Row(
      checkbox({
        label: '',
        checked: chosen,
        enabled: open,
        a11yLabel: notYet ? `${text}. ${words.asks.notYet}.` : text,
        testId: `consent.${id}`,
        shrink: 0,
      }),
      open ? says.onClick(() => chosen.update((is) => !is)).focusable(false) : says
    )
      .gap(8)
      .align('start');
  };
  const must = needs.filter(({ required }) => required);
  const may = needs.filter(({ required }) => !required);
  return Column(
    card(
      'app.asks',
      ...(changed ? [Text(words.asks.fileChanged).wrap()] : []),
      heading(more ? words.asks.more(name) : words.asks.needs(name)).wrap(),
      ...must.flatMap((need) => [Divider(), row(need)]),
      ...(may.length ? [Divider(), caption(words.asks.without).wrap(), ...may.map(row)] : []),
      ...(more ? [] : [Divider(), caption(words.asks.nothingElse).wrap()])
    ),
    // Not the default: a key that is still down from before may not agree to anything.
    Row(
      Button(words.cancel)
        .role('cancel')
        .testId('consent.cancel')
        // The button that led here is gone.
        .autofocus()
        .onClick(() => shelf.asking.set(null)),
      Button(() => (shelf.busy.get() ? words.asks.installing : updates ? words.asks.update : words.asks.allow))
        .testId('consent.agree')
        .enabled(() => !shelf.busy.get())
        .onClick(() => shelf.agree())
    ).gap(8)
  )
    .gap(12)
    .align('stretch');
}

function facts(item: Listing | undefined, have: Owned | undefined) {
  const fact = (name: string, value: string) =>
    Column(caption(name), Text(value).wrap()).gap(2).align('stretch').grow().width(0).minWidth(0);
  const { version, license } = item ?? have!;
  return card(
    'app.facts',
    Row(
      fact(words.page.version, version),
      ...(item && have && have.version !== version ? [fact(words.page.have, have.version)] : []),
      ...(license ? [fact(words.page.license, license)] : []),
      ...(item?.categories.length ? [fact(words.page.category, item.categories.join(', '))] : [])
    )
      .gap(12)
      .align('start')
  );
}

const about = (item: Listing) =>
  Column(heading(words.page.about), Text(item.about).color(colors.secondaryLabel).wrap()).gap(6).align('stretch');

/**
 * What to install again, for what was taken back. Only the very same file: anyone can use the name
 * of an app and of its publisher, and theirs would take its place.
 */
export const sameAs = (item: Listing | undefined, have: Owned | undefined): Listing | null =>
  item?.digest && item.digest === have?.digest ? item : null;

/** What it may do, each to be taken back. `asked`: see `head`. */
function can(desk: Desk, item: Listing | undefined, have: Owned | undefined, asked: boolean) {
  const { shelf } = desk;
  if (desk.host.remote) return Column(caption(words.remote.permissions).wrap()).align('stretch');
  if (!have) return Column(caption(words.page.asksFirst).wrap()).align('stretch');
  const row = (permission: Permission) => {
    const { id, text, unused, notYet } = permission;
    return Row(
      Column(
        Text(text).wrap(),
        ...(notYet ? [caption(words.asks.notYet).wrap()] : []),
        ...(unused
          ? [
              Row(
                mark('time'),
                caption(unused.since ? words.page.unusedSince(day(unused.since)) : words.page.neverUsed).wrap()
              )
                .gap(4)
                .align('center'),
            ]
          : [])
      )
        .gap(4)
        .align('stretch')
        .grow()
        .width(0)
        .minWidth(0),
      Button(words.page.takeBack)
        .controlSize('small')
        .accessibilityLabel(words.choice(words.page.takeBack, text))
        .testId(`app.can.${id}`)
        .enabled(() => !shelf.busy.get())
        .onClick(() => shelf.takeBack(have, permission))
    )
      .gap(8)
      .align('center');
  };
  const again = sameAs(item, have);
  tells(() => {
    const why = shelf.permissionTrouble.get();
    return why ? troubleSays(why, UNAVAILABLE, desk.host.packaged).join('. ') : '';
  });
  return Column(
    Dyn(() => {
      const why = shelf.permissionTrouble.get();
      if (why)
        return trouble(
          'app.can.trouble',
          why,
          UNAVAILABLE,
          () => void shelf.readPermissions(),
          desk.host.packaged,
          !asked
        );
      const all = shelf.permissions.get();
      if (!all) return loading(words.page.canLoading);
      return card(
        'app.can',
        heading(words.page.can(have.name)).wrap(),
        ...all.can.flatMap((permission) => [Divider(), row(permission)]),
        ...(all.can.length ? [Divider()] : []),
        caption(all.can.length ? words.asks.nothingElse : words.page.canNothing).wrap()
      );
    }),
    Dyn(() =>
      shelf.permissions.get()?.less
        ? Column(
            caption(words.page.againHelp).wrap(),
            ...(again
              ? [
                  Row(
                    Button(words.page.again)
                      .testId('app.again')
                      .enabled(() => !shelf.busy.get() && !shelf.stale.get())
                      .onClick(() => void shelf.get(again))
                  ),
                ]
              : [])
          ).gap(8)
        : Column()
    )
  )
    .gap(12)
    .align('stretch');
}
