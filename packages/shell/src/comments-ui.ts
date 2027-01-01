/** Commenting: the floating toolbar, the comment box, the list of comments, and what an agent proposes. */

import {
  Button,
  Column,
  computed,
  Dyn,
  Row,
  Scroll,
  Show,
  signal,
  Surface,
  Text,
  TextArea,
  ui,
  type Child,
} from 'aluminium';
import { AGENTS_PAGE, LIST, type Box, type Desk, type Live, type Thread } from './desk.ts';
import { appAt, changes, noteName, partName, spotName } from './feedback.ts';
import { SELF } from './host.ts';
import { isOn, writer, type Board, type Note, type Spot } from './model.ts';
import { caption, card, heading, iconButton, pressedByReturn, select, type Reached } from './parts.ts';
import { colors, target } from './tokens.ts';
import { words } from './words.ts';

const PANEL = 340;
/** What is left between a panel and the edge of the window. */
const EDGE = 12;
/** How many short comments are shown before the rest has to be scrolled to. */
const ROOM = { thread: 2, list: 4 };
/** How far the ring of a button with the focus is outside it. What is round it leaves that, besides its own border. */
const RING = 4;
/** Left and right of a comment's text in a list. */
const INSET = 4;

export const notesOn = (live: Live, part: string): Note[] => live.board.get().notes.filter(isOn(part));

const number = (count: () => number) =>
  Surface(caption(() => String(count())).color(colors.onMark))
    .background(colors.mark)
    .cornerRadius(9)
    .padding([6, 1])
    .shrink(0);

/** How many comments a part has, on the part. It opens them. */
export const pin = (desk: Desk, live: Live, part: string) => {
  const count = computed(() => notesOn(live, part).length);
  const handle = desk.opener(part);
  return Show(
    () => count.get() > 0,
    () =>
      pressedByReturn(
        // More can be pressed than is drawn.
        Surface(
          number(() => count.get())
            .minHeight(20)
            .justify('center')
            .cornerRadius(10)
        )
          .minWidth(target)
          .minHeight(target)
          .align('center')
          .justify('center')
          .cornerRadius(target / 2)
          .shrink(0)
          // No row gets higher for it. Beside it is too little room to do the same: its ring needs that.
          .margin([0, (20 - target) / 2])
          .accessibilityLabel(() =>
            words.comments.on(words.comments.count(count.get()), partName(live.board.get(), part))
          )
          .accessibilityRole('button')
          .testId(`${part}.pin`)
          .handledBy(handle)
          .onClick(() => void desk.comment([part]))
      )
  ).shrink(0);
};

/** Something over the page, set off from it. */
const raised = (...children: Child[]) =>
  Surface(...children)
    .background(colors.elevatedBackground)
    .borderColor(colors.border)
    .borderWidth(1)
    .shadow({ color: colors.shadow, blur: 32, x: 0, y: 12 });

/** What a comment is on, for a person: on the card of an app also which. That name is from a catalogue, so no agent gets it. */
const spotShown = (desk: Desk, spot: Spot): string => {
  const { owned, listings } = desk.shelf;
  const app = appAt(spot, [...(owned.peek() ?? []), ...(listings.peek() ?? [])]);
  return app ? `${spotName(spot)}, ${app.name}` : spotName(spot);
};

/** Between the parts of a panel. */
const GAP = 12;
/** It may be shorter than what is in it: what scrolls gives way. */
const panel = (width: number, ...children: Child[]) =>
  raised(...children)
    .cornerRadius(14)
    .padding(12)
    .gap(GAP)
    .align('stretch')
    .width(width)
    .minHeight(0)
    .testId('comments.panel');

const line = () => Surface().background(colors.separator).height(1).shrink(0);

/**
 * Which button of a panel has the focus, while the panel is drawn anew: when the
 * window is resized, say. Its widgets stay, and so does the focus, but each would
 * begin as one without it. A comment's button goes by its place in the list.
 */
class Focus {
  private readonly at = signal<string | number>('');
  private shape = '';
  /** What is drawn now. With other buttons in it the widgets are others too, and the focus is gone. */
  drawn(shape: string): void {
    if (shape !== this.shape) this.at.set('');
    this.shape = shape;
  }
  /** How many comments there are now. */
  rows(count: number): void {
    const at = this.at.peek();
    if (typeof at === 'number' && at >= count) this.at.set('');
  }
  on(button: string | number): Reached {
    return {
      get: () => this.at.get() === button,
      set: (on) => (on || this.at.peek() === button) && this.at.set(on ? button : ''),
    };
  }
}

const panelHead = (focus: Focus, text: string, close: () => void, ...actions: Child[]) =>
  Row(
    heading(text).truncation('end').grow().minWidth(0).margin([4, 0]),
    ...actions,
    iconButton('close', words.close, close, { cancels: true, reached: focus.on('close') }).testId('comments.close')
  )
    .gap(2)
    .align('center');

/** The toolbar is there: not over what is to be read, all of it, before something is sent or used. */
export const floats = (desk: Desk, live: Live): boolean =>
  live.machine.power.get() === 'running' && !desk.customizing.get() && !live.sending.get() && !live.edits.get();

/** What is open of the comments, and is to be drawn. */
const opened = (desk: Desk) =>
  desk.reviewing.get() ? { thread: null, listing: false } : { thread: desk.thread.get(), listing: desk.listing.get() };

/** Over the end of the page: it takes no height, so the page is laid out as if it were not there. */
const overEnd = (...children: Child[]) =>
  Column(
    Column(...children)
      .align('center')
      .margin({ bottom: 11 })
      .shrink(0)
  )
    .height(0)
    .justify('end')
    .align('center')
    .shrink(0);

/** While Comment is on: what to do, and how to be done. */
const waits = (desk: Desk) =>
  Show(
    () => desk.waits.get(),
    () =>
      raised(
        Row(
          caption(words.comments.press),
          Button(words.done)
            .role('cancel')
            .controlSize('small')
            .tooltip(words.comments.stopPicking)
            .testId('comments.stop')
            .onClick(() => desk.pick(false))
        )
          .gap(10)
          .align('center')
      )
        .cornerRadius(target / 2 + RING + 1)
        .padding({ left: 14, top: RING + 1, right: RING + 5, bottom: RING + 1 })
        .margin({ bottom: 7 })
        .testId('comments.hint')
  ).shrink(0);

/** The same over any page but a board, which has more there, and an app's own, which nothing is drawn over. */
export const hint = (desk: Desk) => {
  const board = () => !!desk.current() && desk.loaded.get() && !desk.problem.get();
  return overEnd(
    Show(
      () => !board() && !desk.showsApp(),
      () => waits(desk)
    )
  );
};

/** For the line above an app's own page, which is as high without it. That has a Done of its own already. */
export const hintInLine = (desk: Desk) =>
  Row(
    caption(words.comments.pressOutside).wrap().lineLimit(2).minWidth(0),
    iconButton('close', words.comments.stopPicking, () => desk.pick(false), { quiet: true, cancels: true }).testId(
      'comments.stop'
    )
  )
    .gap(4)
    .align('center')
    .minWidth(0);

/**
 * What floats over the end of the board: a small toolbar, and above it the
 * list, or the comments of a part that was picked without a pointer, unless the
 * window is too small to have them there.
 */
export function floating(
  desk: Desk,
  live: Live,
  width: () => number,
  small: () => boolean,
  mac: boolean,
  keys: boolean
) {
  const shown = computed(() => floats(desk, live));
  const wide = computed(() => Math.min(PANEL, width() - 24));
  const focus = new Focus();
  return overEnd(
    // Apart from the buttons below, which stay as they are while this comes and goes.
    Dyn(() => {
      const { thread, listing } = opened(desk);
      // In a small window the popover has them.
      if (!small()) {
        if (thread && !thread.at)
          return Column(comments(desk, live, thread, wide.get(), mac, focus)).margin({ bottom: 7 });
        if (listing) return Column(list(desk, live, wide.get(), focus)).margin({ bottom: 7 });
      }
      focus.drawn('');
      return Column();
    }),
    waits(desk),
    Show(
      () => shown.get(),
      () => pill(desk, live, mac, keys)
    )
  );
}

function pill(desk: Desk, live: Live, mac: boolean, keys: boolean) {
  const count = () => live.board.get().notes.length;
  const pick = iconButton('chat', words.window.comment, () => desk.pick(!desk.picking.peek()), {
    size: 32,
    on: () => desk.picking.get(),
    hint: () => words.comments.hint(words.comments.pickKeys),
  })
    .accessibilitySelected(() => desk.picking.get())
    .testId('comments.pick');
  // Elsewhere the menu has it.
  if (keys) pick.keyEquivalent('a', mac ? { meta: true, shift: true } : { control: true, shift: true });
  const opener = desk.opener(LIST);
  const toggle = () => {
    const open = desk.listing.peek();
    desk.closeComments();
    desk.listing.set(!open);
  };
  const says = () => {
    if (live.proposal.get()) return words.comments.review;
    const asked = live.asked.get();
    return asked ? words.comments.isWorking(asked) : '';
  };
  return raised(
    Row(
      pick,
      Row(
        Row(
          iconButton('list', () => words.comments.all(count()), toggle, {
            size: 32,
            on: () => desk.listing.get(),
            quiet: true,
          })
            .testId('comments.list')
            .handledBy(opener),
          Show(
            () => count() > 0,
            () => number(count).margin({ left: RING + 1, right: 8 })
          ).shrink(0)
        ).align('center'),
        Show(
          () => says() !== '',
          () =>
            Button(says)
              .role(() => (live.proposal.get() ? desk.returns() : 'normal'))
              .controlSize('small')
              .testId('comments.status')
              .onClick(() => !desk.listing.peek() && toggle())
              .margin({ left: 4, right: 8 })
        ).shrink(0),
        Surface().background(colors.separator).width(1).height(18).margin([4, 0]),
        iconButton('edit', words.comments.customize, () => desk.customize(null), { size: 32 }).testId(
          'comments.customize'
        )
      )
        .gap(2)
        .align('center')
    )
      .gap(2)
      .align('center')
  )
    .cornerRadius(Math.max(32, target) / 2 + RING + 1)
    .padding(RING + 1)
    .shrink(0)
    .testId('comments.pill');
}

/**
 * The comments of a part that was right-clicked, where it was. In a small window
 * also what would float over the board, in the middle. It is never outside the
 * window: it moves to be in it, and what is too tall for it scrolls.
 */
export function popover(
  desk: Desk,
  size: { get(): { width: number; height: number } },
  small: () => boolean,
  mac: boolean
) {
  const focus = new Focus();
  return Dyn(() => {
    const { thread, listing } = opened(desk);
    const live = desk.current();
    const board = live && !live.problem.get();
    if (thread ? !thread.at && board && !small() : !(live && listing && small())) {
      focus.drawn('');
      return Column();
    }
    const { width, height } = size.get();
    const wide = Math.min(PANEL, width - 24);
    const room = height - 2 * EDGE;
    // Without a pointer to put it by it is in the middle.
    const at = thread?.at;
    const below = !!at && at.y < height / 2;
    const left = at ? Math.max(EDGE, Math.min(at.x, width - wide - EDGE)) : (width - wide) / 2;
    // As far from the edge as the pointer is, or as there is room for. The panel stays between the two, so
    // that it is the same one, with the same focus, when it changes sides.
    const space = (here: boolean) =>
      Column().height(at && here ? Math.max(0, (below ? at.y : height - at.y) + 6 - EDGE) : 0);
    // From here, the end of the window, everything is placed backwards.
    return Column(
      Surface()
        .width(width)
        .height(height)
        .margin({ top: -height })
        .shrink(0)
        .accessibilityHidden()
        .testId('comments.outside')
        .onClick(() => desk.leaveComments())
        // Close and Escape do the same, so the keyboard has no need to stop here.
        .focusable(false),
      Column(
        space(below),
        Column(thread ? comments(desk, live, thread, wide, mac, focus) : list(desk, live!, wide, focus))
          .maxHeight(room)
          .shrink(0),
        space(!below)
      )
        .height(room)
        .width(wide)
        .shrink(0)
        .justify(!at ? 'center' : below ? 'start' : 'end')
        .margin({ left, top: EDGE - height })
    ).height(0);
  }).shrink(0);
}

/** One part's comments, and a place to write another. */
function comments(desk: Desk, live: Live | null, thread: Thread, width: number, mac: boolean, focus: Focus) {
  const { part, spot, about, place } = thread;
  const own = about === 'spot';
  const board = live?.board.peek();
  const to = own ? desk.self() : live;
  const here = own
    ? (n: Note) => n.on === 'desktop' && n.spot?.page === spot!.page && n.spot.element === spot!.element
    : place
      ? (n: Note) => n.on === part && n.spot?.page === place.page && n.spot.element === place.element
      : isOn(part!);
  const item = !own && part!.includes('.') ? part!.split('.')[1] : null;
  const some = !!to?.board.peek().notes.some(here);
  // What is pressed may show an app, so the title says that this is not about that one.
  const where = own ? spotShown(desk, spot!) : null;
  focus.drawn(JSON.stringify([part, spot, about, place]));
  if (!some) focus.rows(0);
  return panel(
    width,
    panelHead(
      focus,
      own ? words.comments.onAppliance : partName(board!, part!),
      () => desk.leaveComments(),
      ...(item
        ? [
            iconButton('edit', words.comments.edit, () => desk.customize(item), { reached: focus.on('edit') }).testId(
              'comments.edit'
            ),
          ]
        : [])
    ),
    // The same place is a part of someone's board and of the app that shows it.
    ...(part && spot
      ? [
          ui.Segmented({
            items: [words.comments.thisBoard, words.comments.appliance],
            selected: own ? 1 : 0,
            a11yLabel: words.comments.about,
            testId: 'comments.about',
            onSelect: (n) => desk.thread.set({ ...thread, about: n ? 'spot' : 'part' }),
          }),
        ]
      : []),
    ...(where && where !== words.comments.parts.window ? [caption(where).margin([4, 0])] : []),
    // It goes to the agent too, and is all that the page has said.
    ...(place ? [caption(words.comments.place(place.page, place.element)).wrap().margin([0, 4])] : []),
    Column(
      // Its place stays without any comments, so that what is below it does too.
      Column(...(some ? [commentRows(desk, to!, focus, here)] : []))
        .align('stretch')
        .minHeight(0)
        .margin({ bottom: some ? GAP : 0 }),
      composer(
        thread.box,
        focus,
        own ? words.comments.asksAppliance : words.comments.asks,
        mac,
        !place,
        () => void desk.addComment(live, thread)
      )
    )
      .align('stretch')
      .minHeight(0)
  );
}

/**
 * Where a comment is written. ⌘ or Ctrl with Return adds it; Return alone starts a line. `takes`: it has the
 * keyboard at once. One that a page had opened has not, as a person may be typing somewhere else.
 */
function composer({ draft, keeps }: Box, focus: Focus, asks: string, mac: boolean, takes: boolean, add: () => void) {
  const focused = signal(false);
  const empty = computed(() => draft.get().trim() === '');
  const keys = words.comments.addKeys;
  const area = TextArea()
    .bind(draft)
    .borderless()
    .accessibilityLabel(asks)
    .testId('comments.text')
    .onFocus((on) => focused.set(on))
    .height(66);
  if (takes) area.autofocus();
  return Surface(
    area,
    // Over the empty field, which has no placeholder of its own.
    Column(
      Show(
        () => draft.get() === '',
        () => Text(asks).color(colors.secondaryLabel).accessibilityHidden().margin({ top: -66, left: 5 })
      )
    ).height(0),
    Row(
      caption(() => (empty.get() ? '' : words.comments.toAdd(keys)))
        .grow()
        .minWidth(0)
        .margin([4, 0]),
      iconButton('arrow-up', words.comments.add, add, {
        on: () => !empty.get(),
        enabled: () => !empty.get() && keeps.get() === null,
        hint: () => words.comments.hint(keys),
        round: true,
        reached: focus.on('add'),
      })
        .testId('comments.add')
        .keyEquivalent('enter', mac ? { meta: true } : { control: true })
    )
      .gap(8)
      .align('center')
  )
    .background(colors.controlBackground)
    .borderColor(() => (focused.get() ? colors.focusRing : colors.fieldBorder))
    .borderWidth(() => (focused.get() ? 2 : 1))
    .cornerRadius(10)
    .padding(6)
    .gap(4)
    .align('stretch')
    .testId('comments.composer');
}

function commentRows(
  desk: Desk,
  live: Live,
  focus: Focus,
  only?: (note: Note) => boolean,
  room = only ? ROOM.thread : ROOM.list
) {
  const shown = computed(() => JSON.stringify(live.board.get().notes.filter(only ?? (() => true))));
  return Dyn(() => {
    const all = JSON.parse(shown.get()) as Board['notes'];
    focus.rows(all.length);
    if (all.length === 0) return Column();
    const rows = Column(
      ...all
        .map((note) => ({ note, by: writer(note) }))
        .flatMap(({ note, by }, n) => [
          ...(n ? [line()] : []),
          Row(
            Column(
              ...(only && !note.spot
                ? []
                : [
                    caption(
                      note.on === 'desktop' && note.spot
                        ? spotShown(desk, note.spot)
                        : noteName(live.board.peek(), note)
                    ).truncation('end'),
                  ]),
              Text(note.text).wrap(),
              ...(by === 'person'
                ? []
                : [caption(by === 'page' ? words.comments.byPage : words.comments.maybeByPage).wrap()]),
              ...(by === 'unknown'
                ? [
                    Row(
                      Button(words.comments.claim)
                        .controlSize('small')
                        .accessibilityLabel(words.comments.claims(note.text))
                        .testId(`comments.claim.${note.id}`)
                        .onClick(() => void desk.claim(live, note))
                    ).margin([4, 0]),
                  ]
                : [])
            )
              .gap(2)
              .grow()
              .width(0)
              .minWidth(0)
              .margin([INSET, 0]),
            iconButton('check', words.comments.resolves(note.text), () => void desk.resolve(live, note), {
              hint: () => words.comments.resolve,
              reached: focus.on(n),
            }).testId(`comments.resolve.${note.id}`)
          )
            .gap(8)
            .align('start'),
        ])
    )
      .gap(8)
      .align('stretch');
    // It cuts what is outside it, so it is larger than the rows, which stay where they are.
    return Scroll(rows.padding(RING).alignSelf('stretch'))
      .maxHeight(room * 56 + 2 * RING)
      .margin(-RING);
  }).minHeight(0);
}

/** The comments on Appliance itself, in Settings, as who builds nothing has no other place for them. */
export function ownComments(desk: Desk): Child {
  const focus = new Focus();
  const own = ({ on }: Note) => on === 'desktop';
  const some = computed(() => !!desk.self()?.board.get().notes.some(own));
  const builds = computed(() => !!desk.prefs.get()?.workspace);
  return Dyn(() => {
    if (!some.get()) focus.rows(0);
    return card(
      'settings.comments.card',
      Row(
        heading(words.settings.comments).grow(),
        ...(some.get() && desk.projects()
          ? [
              Button(words.open)
                .controlSize('small')
                .accessibilityLabel(words.settings.openComments)
                .testId('settings.comments')
                .onClick(() => desk.go(`appliance:${SELF}`)),
            ]
          : [])
      )
        .gap(8)
        .align('center'),
      // Their text is in line with that of the card.
      ...(some.get()
        ? [
            Column(commentRows(desk, desk.self()!, focus, own, ROOM.list))
              .align('stretch')
              .margin({ left: -INSET }),
          ]
        : []),
      caption(
        !some.get()
          ? words.comments.noneAppliance
          : builds.get()
            ? words.settings.commentsOn
            : words.settings.commentsOff
      ).wrap()
    );
  });
}

function list(desk: Desk, live: Live, width: number, focus: Focus) {
  return Dyn(() => {
    const close = () => desk.leaveComments();
    const proposal = live.proposal.get();
    focus.drawn(JSON.stringify([live.name, !!proposal]));
    if (proposal)
      return panel(width, panelHead(focus, words.comments.proposed, close), ...review(desk, live, proposal));
    const count = computed(() => live.board.get().notes.length);
    const ready = computed(() => desk.ready(live).length);
    const unsure = computed(() => live.board.get().notes.filter((n) => writer(n) === 'unknown').length);
    const none = computed(() => count.get() === 0);
    const kinds = desk.kinds.get();
    const using = () => kinds.findIndex((a) => a.id === desk.settings.get().use);
    // The one that was chosen may have gone with its plugin.
    const gone = using() < 0 ? [words.comments.noAgent] : [];
    return panel(
      width,
      panelHead(
        focus,
        words.comments.title,
        close,
        iconButton('refresh', words.comments.check, () => void desk.checkProposal(live), {
          reached: focus.on('check'),
        }).testId('comments.check'),
        iconButton('settings', words.comments.agents, () => desk.go(AGENTS_PAGE), {
          reached: focus.on('agents'),
        }).testId('comments.agents')
      ),
      Dyn(() => {
        if (!none.get()) return commentRows(desk, live, focus);
        focus.rows(0);
        return caption(live.name === SELF ? words.comments.noneAppliance : words.comments.none)
          .wrap()
          .margin([4, 0]);
      }).minHeight(0),
      line(),
      Row(
        select({
          items: [...gone, ...kinds.map((a) => a.name)],
          selected: () => using() + gone.length,
          a11yLabel: words.comments.agent,
          testId: 'comments.agent',
          grow: true,
          onSelect: (n) => {
            const kind = kinds[n - gone.length];
            if (kind) void desk.saveSettings({ use: kind.id });
          },
        }),
        Button(() => (ready.get() > 1 ? words.comments.sendAll(ready.get()) : words.comments.send))
          .role(desk.returns)
          .testId('comments.send')
          .enabled(() => ready.get() > 0 && !live.asked.get())
          .onClick(() => void desk.send(live))
      )
        .gap(8)
        .align('center'),
      Show(
        () => unsure.get() > 0,
        () =>
          caption(() => words.comments.leftOut(unsure.get()))
            .wrap()
            .margin([4, 0])
            .testId('comments.left-out')
      ).shrink(0),
      caption(() => {
        const asked = live.asked.get();
        if (asked) return words.comments.working(asked);
        const mayAppliance = desk.host.self?.use ? words.comments.mayAppliance : words.comments.readsAppliance;
        return live.trouble.get() ?? (live.name === SELF ? mayAppliance : words.comments.may);
      })
        .color(() => (live.trouble.get() ? colors.danger : colors.secondaryLabel))
        .wrap()
        .margin([4, 0])
        .testId('comments.says')
    );
  }).minHeight(0);
}

/** An agent’s board, change by change. Nothing is used until asked. */
function review(desk: Desk, live: Live, proposal: Board): Child[] {
  const lines = changes(live.board.get(), proposal);
  const rows = (lines.length ? lines : [words.comments.nothing]).map((text) => Text(text).wrap());
  return [
    caption(words.comments.read).wrap(),
    rows.length > 5
      ? Scroll(
          Column(...rows)
            .gap(8)
            .alignSelf('stretch')
        ).height(200)
      : Column(...rows)
          .gap(8)
          .align('stretch'),
    Row(
      Button(words.comments.use)
        .role(desk.returns)
        .testId('comments.use')
        .onClick(() => void desk.useProposal(live)),
      Button(words.discard)
        .testId('comments.discard')
        .onClick(() => void desk.dropProposal(live))
    ).gap(8),
  ];
}
