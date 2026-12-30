/** Appliance used from a browser, as a window shows it and asks about it. No views here. */

import { batch, signal } from 'aluminium';
import { SETTINGS } from './applets.ts';
import type { State } from './browser-asks.ts';
import type { Failures } from './failures.ts';
import { Unsure, type Browsers } from './host.ts';
import { askWhether, copy, notify, openAddress, toast } from './parts.ts';
import { words } from './words.ts';

export class BrowserDesk {
  /** Null until it was said. */
  readonly now = signal<State | null>(null);
  /** This computer. Null if that is not known. */
  readonly isSignedIn = signal<boolean | null>(null);
  readonly signingIn = signal(false);
  /** This window found the command too old. The server can find that, too: see State. */
  readonly isTooOld = signal(false);
  /** An address was asked for just now, and it is not sure that Appliance answers there. */
  readonly isUnsure = signal(false);
  private isStopped = false;
  /** Counted, as only the last one says how it is. */
  private looks = 0;
  private turns = 0;
  private readonly its: Browsers;
  private readonly failures: Failures;

  constructor(its: Browsers, failures: Failures) {
    this.its = its;
    this.failures = failures;
  }

  begin(): void {
    const { ask, stray } = words.browsers;
    this.its.begin({
      yes: ({ browser, code }, over) => askWhether(ask.title, ask.help(browser, code), ask.allow, over!),
      tell: async (browser) => {
        const isOn = this.now.peek()?.use === 'on';
        // No browser is let in before this was seen, so it is opened after.
        if (await notify(stray.title, stray.help(browser), isOn ? words.browsers.open : undefined))
          setTimeout(() => void this.open());
      },
      now: (state) => {
        const { on, guests } = this.now.peek() ?? { on: false, guests: [] };
        batch(() => {
          this.now.set(state);
          if (state.use !== 'on') this.isUnsure.set(false);
          if (state.on && !on) this.isTooOld.set(false);
        });
        // It may be that the computer is signed out.
        if (state.on !== on || state.guests.length < guests.length) void this.look();
      },
    });
  }

  /** See whether this computer is signed in. */
  async look(): Promise<void> {
    if (!this.now.peek()?.on || this.signingIn.peek()) return;
    const look = ++this.looks;
    const is = await this.its.isSignedIn().catch((error) => (this.finds(error), null));
    if (look === this.looks) this.isSignedIn.set(is);
  }
  /** Whether it is that the command is too old. The switch goes off, and that is said beside it. */
  private finds(error: unknown): boolean {
    if (!(error instanceof Unsure)) return false;
    this.isTooOld.set(true);
    if (this.now.peek()?.on) void this.its.choose(false).catch(() => undefined);
    return true;
  }

  /** Browsers sign in as the account of this computer, so it needs one first. */
  async turn(on: boolean): Promise<void> {
    if (this.signingIn.peek()) return;
    const fail = this.failures.attempt(SETTINGS);
    const turn = ++this.turns;
    this.isTooOld.set(false);
    // By now another program may be gone. The next address says.
    this.isUnsure.set(false);
    try {
      if (on) {
        const is = await this.its.isSignedIn();
        // It was pressed twice, or turned off by now.
        if (turn !== this.turns) return;
        if (!is && !(await this.signIn())) return;
      }
      await this.its.choose(on);
    } catch (error) {
      if (!this.finds(error))
        fail(on ? words.browsers.notOn : words.browsers.notOff, error, { again: () => void this.turn(on) });
    }
  }

  /** Returns whether they did. */
  async signIn(): Promise<boolean> {
    const fail = this.failures.attempt(SETTINGS);
    this.isStopped = false;
    this.signingIn.set(true);
    try {
      await this.its.signIn();
    } catch (error) {
      if (!this.isStopped) fail(words.browsers.notSignedIn, error);
      return false;
    } finally {
      this.signingIn.set(false);
    }
    if (this.isStopped) return false;
    // Only now can the command say which sign-in it is. What was asked before is over.
    this.looks++;
    try {
      this.isSignedIn.set(await this.its.isSignedIn());
    } catch (error) {
      this.isSignedIn.set(null);
      return !this.finds(error);
    }
    return true;
  }
  async stopSignIn(): Promise<void> {
    this.isStopped = true;
    await this.its.stopSignIn().catch(() => undefined);
  }

  async open(): Promise<void> {
    await this.withAddress(words.browsers.notOpened, async (address) => {
      if (await openAddress(address)) return;
      await this.its.takeBack(address);
      throw new Error(words.browsers.noBrowser);
    });
  }
  async copy(): Promise<void> {
    await this.withAddress(words.browsers.notCopied, async (address) => {
      copy(address);
      toast(words.browsers.copied);
    });
  }
  /** It is asked for each time, right before it is used. */
  private async withAddress(title: string, use: (address: string) => Promise<void>): Promise<void> {
    const fail = this.failures.attempt(SETTINGS);
    try {
      const address = await this.its.address();
      this.isUnsure.set(!address);
      if (address) await use(address);
    } catch (error) {
      fail(title, error);
    }
  }

  async end(code: string | null): Promise<void> {
    const fail = this.failures.attempt(SETTINGS);
    await this.its.end(code).catch((error) => fail(words.browsers.notEnded, error));
  }
}
