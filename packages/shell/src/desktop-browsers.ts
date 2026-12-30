import type { Keeps, Shows } from './browser-asks.ts';
import { accountOf, signIn, signOut } from './desktop-account.ts';
import type { Browsers } from './host.ts';
import type { Talk } from './talk.ts';
import { talkWithKeeper } from './windows.ts';

/** The server for browsers is not this window’s: the program that opened it has it. */
export class DesktopBrowsers implements Browsers {
  private readonly cli: string[];
  private readonly connect: typeof talkWithKeeper;
  private talk: Talk<Shows, Keeps> | null = null;
  private readonly over = new AbortController();

  constructor(cli: string[], connect = talkWithKeeper) {
    this.cli = cli;
    this.connect = connect;
  }

  begin(shows: Shows): void {
    this.talk = this.connect(shows);
    void this.talk?.ask('ready').catch(() => undefined);
  }
  private get keeper(): Talk<Shows, Keeps> {
    if (!this.talk) throw new Error('Appliance has to be opened again');
    return this.talk;
  }
  async choose(on: boolean): Promise<void> {
    await this.keeper.ask('choose', on);
  }
  async address(): Promise<string | null> {
    return this.keeper.ask('address');
  }
  async takeBack(address: string): Promise<void> {
    await this.keeper.ask('takeBack', address);
  }
  async end(code: string | null): Promise<void> {
    await this.keeper.ask('end', code);
  }

  async isSignedIn(): Promise<boolean> {
    return (await accountOf(this.cli)) !== null;
  }
  signIn(): Promise<void> {
    return signIn(this.cli, this.over.signal);
  }
  stopSignIn(): Promise<void> {
    return signOut(this.cli);
  }

  close(): void {
    this.over.abort();
  }
}
