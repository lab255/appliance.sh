/** What the Catalogue's first page has besides the grid of apps to get. */

import { Button, Column, Dyn, Row, signal, Surface, Text, type Child } from 'aluminium';
import { byline, vouched, wayTo } from './app-ui.ts';
import { ABOUT, BUILD, INSTALLED, PLAYER } from './applets.ts';
import type { Desk } from './desk.ts';
import { caption, card, chip, heading, pressedByReturn, stateWord, tile, title } from './parts.ts';
import type { Listing, Owned } from './shelf.ts';
import { colors, target } from './tokens.ts';
import { words } from './words.ts';

/** What a card needs to be read, with the space beside it. */
export const CARD = 340;
const GAP = 12;
/** Between a section and the next. */
export const APART = 24;

/** What the ring round a control with the focus takes beside it. */
const RING = 4;

/** A part of the page. What it is drawn in cuts off all that is beyond its edges, so those are beyond the rings. */
export const part = (id: string, ...children: Child[]) =>
  Surface(...children)
    .gap(10)
    .align('stretch')
    .padding(RING)
    .margin({ top: -RING, left: -RING, right: -RING, bottom: APART - RING })
    .testId(id);

/** Its heading is read before what is in it. `beside`: at the end of that line. */
export const section = (id: string, name: string, beside: Child[], ...children: Child[]) =>
  part(
    id,
    Row(heading(name).accessibilityRole('heading').grow().minWidth(0), ...beside)
      .gap(GAP)
      .align('center'),
    ...children
  );

/** So many beside each other. Those missing from the last row are as wide as the others. */
export function grid(all: ReturnType<typeof Row>[], per: number) {
  const rows: Child[] = [];
  for (let n = 0; n < all.length; n += per) {
    const cards: Child[] = all.slice(n, n + per).map((each) => each.grow().width(0).minWidth(0));
    while (cards.length < per) cards.push(Column().grow().width(0));
    rows.push(
      Row(...cards)
        .gap(GAP)
        .align('stretch')
    );
  }
  return Column(...rows)
    .gap(GAP)
    .align('stretch');
}

/** A card, all of which leads to a page. `id`: the test id of the card. */
export function leads(desk: Desk, id: string, view: ReturnType<typeof card>, label: string, go: () => void) {
  const over = signal(false);
  const reached = desk.cards.on(id);
  return pressedByReturn(
    view
      .handledBy(reached.handle)
      .onFocus((on) => reached.set(on))
      .background(() => (over.get() ? colors.fillHover : colors.groupBackground))
      .accessibilityRole('button')
      .accessibilityLabel(label)
      .onHover((on) => over.set(on))
      .onClick(go),
    'normal',
    reached
  );
}

/** The room kept for a button that says no more than Open. */
const OPEN = 80;

/** What a card needs to say in one line how it is, and that there is an update. */
const LINE = 370;

/**
 * The apps that are here, in the order that Installed has them, but first what failed. The rest of many is there.
 * `width`: of the page.
 */
export function yours(desk: Desk, owned: Owned[], per: number, width: () => number) {
  // One that failed is not among those that are left out.
  const all = [...owned.filter(({ trouble }) => trouble), ...owned.filter(({ trouble }) => !trouble)];
  const most = per > 1 ? 2 * per : 3;
  const everything = words.home.all(all.length);
  return section(
    'home.yours',
    words.home.yours,
    all.length > most
      ? [
          Button(everything)
            .controlSize('small')
            .accessibilityLabel(words.choice(everything, words.home.yours))
            .testId('home.yours.all')
            .onClick(() => desk.go(INSTALLED)),
        ]
      : [],
    grid(
      all.slice(0, most).map((item) => mine(desk, item, () => (width() - 40 - (per - 1) * GAP) / per >= LINE)),
      per
    )
  );
}

function mine(desk: Desk, item: Owned, wide: () => boolean) {
  const { id, name, opens, trouble, running } = item;
  const listed = desk.shelf.listings.get()?.find((l) => l.id === id);
  const updates = !!listed && listed.version !== item.version;
  const state = trouble ? 'failed' : running ? 'running' : 'stopped';
  // That it failed is said of any. Else one without a page has nothing to do here.
  const unseen = !opens && !trouble;
  const says = [unseen ? words.home.background : words.state[state], ...(updates ? [words.home.updates] : [])];
  return Row(
    leads(
      desk,
      `home.yours.${id}`,
      card(
        `home.yours.${id}`,
        Row(
          tile(name, 40),
          Column(
            heading(name).truncation('end'),
            // The card is called by it, and would say it twice.
            Surface(
              Dyn(() => {
                const inLine = updates && wide();
                const word = unseen ? words.home.background : stateWord(state);
                const says = inLine ? words.home.both(word, words.home.updates) : word;
                const is = unseen
                  ? caption(says).truncation('end').minWidth(0)
                  : chip(() => state, name, { id: `home.yours.${id}.state`, says: () => says });
                if (!updates || inLine) return Row(is);
                return Column(is, caption(words.home.updates)).gap(2).align('start');
              })
            ).accessibilityHidden()
          )
            .gap(4)
            .align('stretch')
            .grow()
            .width(0)
            .minWidth(0)
            .margin({ right: opens ? OPEN - GAP : 0 })
        )
          .gap(GAP)
          .align('center')
          .grow()
      )
        .grow()
        .width(0)
        .minWidth(0),
      words.state.of(name, says.join(', ')),
      () => desk.go(ABOUT + id)
    ).margin({ right: opens ? -OPEN : 0 }),
    ...(opens
      ? [
          Column(
            Button(words.open)
              .accessibilityLabel(words.does(words.open, name))
              .testId(`home.yours.${id}.open`)
              .onClick(() => desk.go(PLAYER + id))
          )
            .width(OPEN)
            .shrink(0)
            .padding(GAP)
            .align('end')
            .justify('center'),
        ]
      : [])
  ).align('stretch');
}

/** How long a line of text gets, however wide its card is. */
const LONGEST = 520;
const TILE = 72;
/** What its button takes at the end of the card, which is drawn below it. */
const FOOT = target + 12;

/** The first apps of Appliance's own, with more room to say what they are for. */
export const ours = (desk: Desk, all: Listing[], per: number, beside: Child[]) =>
  section(
    'home.ours',
    words.home.ours,
    beside,
    grid(
      all.map((item) => Row(large(desk, item)).align('stretch')),
      all.length > 1 ? Math.min(2, per) : 1
    )
  );

function large(desk: Desk, item: Listing) {
  const go = () => desk.go(ABOUT + item.id);
  const { label, may } = wayTo(desk, item);
  // As on the grid's cards: the button is over the card, and beside it for the keyboard.
  return Column(
    leads(
      desk,
      `home.ours.${item.id}`,
      card(
        `home.ours.${item.id}`,
        Row(
          tile(item.name, TILE),
          Column(
            Column(title(item.name).wrap(), vouched(item)).gap(4).align('stretch'),
            Text(item.about).color(colors.secondaryLabel).wrap().lineLimit(3).truncation('end').maxWidth(LONGEST)
          )
            .gap(8)
            .align('stretch')
            .grow()
            .width(0)
            .minWidth(0)
        )
          .gap(16)
          .align('start')
          .margin({ bottom: FOOT })
      )
        .padding(16)
        .grow(),
      words.page.card(item.name, byline(item), item.about),
      go
    ),
    Row(
      Button(label)
        .accessibilityLabel(() => words.choice(label(), item.name))
        .testId(`home.ours.${item.id}.get`)
        .enabled(may)
        .onClick(go)
    )
      .height(target)
      .align('center')
      .alignSelf('start')
      .margin({ top: -(target + 16), left: 16 + TILE + 16, bottom: 16 })
  )
    .align('stretch')
    .grow()
    .width(0)
    .minWidth(0);
}

/** For who only uses apps: that they can make some too. */
export const door = (desk: Desk, wide: () => boolean) =>
  Dyn(() => {
    const says = Column(heading(words.build.title).accessibilityRole('heading'), caption(words.home.build).wrap())
      .gap(4)
      .align('stretch');
    const go = Button(words.home.start)
      .accessibilityLabel(words.home.startWith)
      .testId('home.build.open')
      .onClick(() => desk.go(BUILD));
    return card(
      'home.build',
      wide()
        ? Row(says.grow().width(0).minWidth(0), go).gap(16).align('center')
        : Column(says, Row(go)).gap(10).align('stretch')
    );
  });
