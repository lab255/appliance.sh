/** A web page inside Appliance: a project's, or an installed app's own. */

import { batch, Column, Dyn, signal, ui, type LoadFailure } from 'aluminium';
import { withWhy } from './failures.ts';
import { tell } from './parts.ts';
import { banner } from './states.ts';
import { systemOf } from './tokens.ts';
import { words } from './words.ts';

/** As much of an address as is shown. */
const LONGEST = 2000;

/** Where a page is that has no name of its own, and so the same cookies as others there: see desktop-pages.ts. */
export const sharesCookies = (url: string) => /^http:\/\/(\[::1\]|127\.0\.0\.1):/.test(url);

/**
 * Where the links and scripts of a page in a card may lead it: what is on this computer stays at its own host
 * and port. A page of the web may go on to others at https, and to none on this computer. On Linux what is on
 * this computer may, too: the web view there asks about a video in a page as it does about a link, and doesn't
 * say which it is.
 */
export const opens = (url: string, system = systemOf(navigator.platform)) =>
  system !== 'linux' && /^http:\/\/(\[::1\]|127\.0\.0\.1|([^/?#@]+\.)?localhost)(:\d+)?([/?#]|$)/i.test(url)
    ? 'sameOrigin'
    : 'https';

/**
 * It says why a page did not load, in its place. One that was there stays, below the
 * reason: what failed is where a link of it led. `id`: for tests. `margin`: around the reason.
 * `leads`: where its links may lead, if not to the web. `came`: hears where it is, each time there is another.
 * `framed`: what else is known to be missing from it, and what the person closes.
 * `store`: where it keeps its cookies and all else. Null only where no page has a store of its own.
 */
export function webPage(
  url: string,
  {
    id,
    name,
    margin = 0,
    leads = 'https',
    came,
    framed,
    store,
    ...size
  }: {
    id: string;
    name: string;
    margin?: number;
    leads?: ReturnType<typeof opens>;
    came?: (url: string) => void;
    store: string | null;
    framed?: { server: () => string | null; close: () => void };
    grow?: boolean;
    height?: number;
  }
) {
  const missed = signal<(LoadFailure & { reason: keyof typeof words.web.why }) | null>(null);
  const there = signal(false);
  /** The server of this computer that a frame of it is from, which is not shown. */
  const part = signal<string | null>(null);
  let last = '';
  const page = ui.WebView.handle();
  const again = () =>
    batch(() => {
      missed.set(null);
      page.reload();
    });
  return Column(
    Dyn(() => {
      const failure = missed.get();
      if (!failure) return Column();
      const away = failure.reason === 'refused';
      return Column(
        banner(away ? 'note' : 'failed', {
          id: `${id}.problem`,
          title: away ? words.web.away : words.web.failed,
          message: words.web.why[failure.reason],
          said: away
            ? // All of it, for the person's own browser.
              failure.url.slice(0, LONGEST)
            : // Without what the page is asked with: that can be a secret.
              `${failure.url.split(/[?#]/)[0]}\n${failure.detail}`,
          actions: away && there.peek() ? [] : [{ title: words.tryAgain, id: `${id}.again`, run: again }],
          ...(there.peek() ? { close: () => missed.set(null) } : {}),
        })
      )
        .padding(margin)
        .margin({ bottom: there.peek() && !margin ? 8 : 0 })
        .align('stretch');
    }).shrink(0),
    ui.WebView({
      url,
      handle: page,
      opens: leads,
      ...(store !== null ? { store } : {}),
      hidden: () => !!missed.get() && !there.get(),
      onDownload: () => 'refuse',
      onNavigate: (at) =>
        batch(() => {
          came?.(at);
          missed.set(null);
          // Another part of the same document, which some systems say too, has the same frames. Loaded again, it may not.
          if (at === last || at.split('#')[0] !== last.split('#')[0]) part.set(null);
          last = at;
          there.set(true);
        }),
      onLoadFailed: (failure) => {
        // The page is there, without it.
        const { reason } = failure;
        if (reason === 'frameRefused') return part.set(new URL(failure.url).host);
        const away = reason === 'refused';
        // A script can lead away again and again. It is said once.
        const known = away && missed.peek()?.reason === 'refused';
        batch(() => {
          // The one that was there is gone too, and what is left is blank.
          if (reason === 'processEnded') there.set(false);
          missed.set({ ...failure, reason });
        });
        const what = away ? words.web.awayIn(name) : words.web.failedIn(name);
        if (!known) tell(withWhy(what, words.web.why[reason]));
      },
      alignSelf: 'stretch',
      ...size,
    }),
    Dyn(() => {
      const other = framed?.server();
      const here = part.get();
      if (!other && !here) return Column();
      const message = other ? words.web.framed(other) : words.web.framedHere(here!);
      const close = () =>
        batch(() => {
          framed?.close();
          part.set(null);
        });
      return Column(banner('note', { id: `${id}.framed`, message, close }))
        .padding(margin)
        .margin({ top: margin ? 0 : 8 })
        .align('stretch');
    }).shrink(0)
  )
    .align('stretch')
    .alignSelf('stretch')
    .grow(size.grow ? 1 : 0);
}
