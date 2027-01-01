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
 * Where the links and scripts of a page may lead it: what is on this computer stays at its own host and
 * port, and so never gets to another project or app. A page of the web may go on to others, which are all
 * at https. On Linux what is on this computer may, too: the web view there asks about a video in a page as
 * it does about a link, and doesn't say which it is.
 */
export const opens = (url: string, system = systemOf(navigator.platform)) =>
  system !== 'linux' && /^http:\/\/(\[::1\]|127\.0\.0\.1|([^/?#@]+\.)?localhost)(:\d+)?([/?#]|$)/i.test(url)
    ? 'sameOrigin'
    : /^https?:/i.test(url)
      ? 'https'
      : 'anything';

/**
 * It says why a page did not load, in its place. One that was there stays, below the
 * reason: what failed is where a link of it led. `id`: for tests. `margin`: around the reason.
 * `stays`: its links open only where `opens` says. `came`: hears where it is, each time there is another.
 */
export function webPage(
  url: string,
  {
    id,
    name,
    margin = 0,
    stays = false,
    came,
    ...size
  }: {
    id: string;
    name: string;
    margin?: number;
    stays?: boolean;
    came?: (url: string) => void;
    grow?: boolean;
    height?: number;
  }
) {
  const missed = signal<LoadFailure | null>(null);
  const there = signal(false);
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
      opens: stays ? opens(url) : 'anything',
      hidden: () => !!missed.get() && !there.get(),
      onDownload: () => 'refuse',
      onNavigate: (at) =>
        batch(() => {
          came?.(at);
          missed.set(null);
          there.set(true);
        }),
      onLoadFailed: (failure) => {
        const away = failure.reason === 'refused';
        // A script can lead away again and again. It is said once.
        const known = away && missed.peek()?.reason === 'refused';
        batch(() => {
          // The one that was there is gone too, and what is left is blank.
          if (failure.reason === 'processEnded') there.set(false);
          missed.set(failure);
        });
        const what = away ? words.web.awayIn(name) : words.web.failedIn(name);
        if (!known) tell(withWhy(what, words.web.why[failure.reason]));
      },
      alignSelf: 'stretch',
      ...size,
    })
  )
    .align('stretch')
    .alignSelf('stretch')
    .grow(size.grow ? 1 : 0);
}
