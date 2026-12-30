/**
 * How a plugin changes the shell itself. Its `main.ts` exports a function that
 * is given a `Shell`, and what it adds is gone again when it is turned off.
 *
 * It runs as part of Appliance, with all its access to this computer. So it is
 * read before it is added, and what it gets wrong is kept to its own part.
 */

import * as aluminium from 'aluminium';
import { batch, computed, createScope, signal, type Child, type Scope } from 'aluminium';
import type { Applet } from './applets.ts';
import type { Command } from './parts.ts';
import { active, PARTS, type Installed, type Part, type Picks, type Plugin } from './plugins.ts';
import { words } from './words.ts';

/** An appliance, as a plugin sees it. */
export interface View {
  name: string;
  title: string;
  running: boolean;
  buttons: { id: string; title: string; run: string }[];
  blocks: { id: string; title: string; kind: string; source: string }[];
}

/** What a plugin is given. Functions marked “tracked” update the view that calls them. */
export interface Shell {
  /** The plugin's own id. */
  readonly id: string;
  /** Aluminium, which every view here is made with. The same as importing it. */
  readonly ui: typeof aluminium;
  /** A page of its own, in the sidebar of the Workspace or the Catalogue. */
  page(page: { id: string; title: string; icon?: string; in?: Applet; view: () => Child }): void;
  /** An entry in the menus of the Workspace, with a shortcut if no other command has it. */
  command(command: { id: string; title: string; key?: string; shift?: boolean; run: () => void }): void;
  /** A line along the bottom of the window, on every page of the Workspace. */
  strip(view: () => Child): void;
  /** Draw a part instead of Appliance, or around it: `original` draws what would have been there. */
  replace(part: Part, view: (original: () => Child) => Child): void;
  /** What is being built. Tracked. */
  appliances(): View[];
  /** The one in view. Tracked. */
  current(): View | null;
  /** The rows of the sidebar, for one that draws its own. Tracked. */
  places(): { key: string; title: string; here: boolean }[];
  /** Go to an appliance by name, to a page of this plugin by its id, or to a row of `places`. */
  open(place: string): void;
  /** Press a button of the board in view. It asks first if it should. */
  press(button: string): void;
  /** Run a command in the shell in view, inside the appliance. Returns its exit code, or null if it was not run. */
  run(command: string): Promise<number | null>;
  toast(message: string): void;
  /** A text the plugin keeps on this computer. */
  read(): Promise<string | null>;
  write(text: string): Promise<void>;
  /** Called when the plugin is turned off, changed or removed. */
  onStop(clean: () => void): void;
}

export type Start = (shell: Shell) => void | Promise<void>;
/** What the shell does for plugins. */
export type Reach = Pick<Shell, 'appliances' | 'current' | 'places' | 'open' | 'press' | 'run' | 'toast'> & {
  load(plugin: Plugin): Promise<Start>;
  /** Something of a plugin's did not work, on the page that is shown. */
  fail(title: string, why: string): void;
  read(id: string): Promise<string | null>;
  write(id: string, text: string): Promise<void>;
};

export interface Page {
  /** Its place: `ext:<applet>:<plugin>/<id>`. */
  place: string;
  title: string;
  icon: aluminium.ui.IconName;
  applet: Applet;
  view: () => Child;
}
interface Added {
  plugin: Plugin;
  scope: Scope;
  pages: Page[];
  commands: Command[];
  strips: (() => Child)[];
  parts: Map<Part, (original: () => Child) => Child>;
}

const NAME = /^[a-z0-9][a-z0-9-]*$/;

export class Extensions {
  private readonly running = signal<Added[]>([]);
  /** Why a plugin's code is not working, by its id. */
  readonly problems = signal<Record<string, string>>({});
  readonly picks = signal<Picks>({});
  private readonly reach: Reach;
  /** One change at a time, or a plugin could be started twice. */
  private turn: Promise<unknown> = Promise.resolve();
  private starting: Added | null = null;
  private closed = false;
  constructor(reach: Reach) {
    this.reach = reach;
  }

  readonly pages = computed(() => this.running.get().flatMap((a) => a.pages));
  readonly commands = computed(() => this.running.get().flatMap((a) => a.commands));

  /** Start and stop until what runs is what is on. `again`: one to start anew. */
  follow(all: Installed[], again?: string): Promise<void> {
    const work = async () => {
      const wanted = active(all).filter((plugin) => plugin.code !== undefined);
      for (const added of this.running.peek()) {
        const { id, code } = added.plugin;
        if (id === again || !wanted.some((p) => p.id === id && p.code === code)) this.stop(added);
      }
      const ids = new Set(wanted.map((p) => p.id));
      this.problems.update((all) => Object.fromEntries(Object.entries(all).filter(([id]) => ids.has(id))));
      for (const plugin of wanted) {
        const failed = this.problems.peek()[plugin.id] !== undefined;
        if (this.running.peek().some((a) => a.plugin.id === plugin.id) || (failed && plugin.id !== again)) continue;
        if (this.closed) return;
        await this.start(plugin);
      }
    };
    const done = this.turn.then(work);
    this.turn = done.catch(() => undefined);
    return done;
  }

  /** All or nothing: one that fails halfway leaves nothing behind. */
  private async start(plugin: Plugin): Promise<void> {
    const added: Added = { plugin, scope: createScope(), pages: [], commands: [], strips: [], parts: new Map() };
    this.problem(plugin.id, null);
    this.starting = added;
    try {
      const start = await this.reach.load(plugin);
      if (typeof start !== 'function') throw new Error(words.plugins.noExport);
      await added.scope.run(() => start(this.shell(added)));
      // The window closed meanwhile. Before it started, this scope refuses it.
      if (added.scope.disposed) return;
      this.running.update((all) => [...all, added].sort((a, b) => a.plugin.id.localeCompare(b.plugin.id)));
    } catch (error) {
      this.clean(added);
      this.problem(plugin.id, words.plugins.noStart(why(error)));
    } finally {
      this.starting = null;
    }
  }
  private stop(added: Added): void {
    this.running.update((all) => all.filter((a) => a !== added));
    this.clean(added);
  }
  private clean({ scope, plugin }: Added): void {
    try {
      scope.dispose();
    } catch (error) {
      this.problem(plugin.id, words.plugins.noStop(why(error)));
    }
  }
  /** For good: what is about to start does not. */
  close(): void {
    this.closed = true;
    if (this.starting) this.clean(this.starting);
    for (const added of this.running.peek()) this.stop(added);
  }

  private problem(id: string, why: string | null): void {
    if ((this.problems.peek()[id] ?? null) === why) return;
    this.problems.update(({ [id]: _, ...others }) => (why === null ? others : { ...others, [id]: why }));
  }

  private shell(added: Added): Shell {
    const { plugin, scope } = added;
    const { fail, ...reach } = this.reach;
    const named = (id: string, taken: { id: string }[]) => {
      if (!NAME.test(id)) throw new Error(words.plugins.badId(id));
      if (taken.some((other) => other.id === id)) throw new Error(words.plugins.usedId(id));
      return id;
    };
    const ids: { page: { id: string }[]; command: { id: string }[] } = { page: [], command: [] };
    const placeOf = (id: string) => added.pages.find((page) => page.place.endsWith(`:${plugin.id}/${id}`))?.place;
    return {
      ...reach,
      id: plugin.id,
      ui: aluminium,
      page: ({ id, title, icon, in: applet = 'workspace', view }) => {
        ids.page.push({ id: named(id, ids.page) });
        added.pages.push({ place: `ext:${applet}:${plugin.id}/${id}`, title, icon: iconOf(icon), applet, view });
      },
      command: ({ id, title, key, shift, run }) => {
        ids.command.push({ id: named(id, ids.command) });
        const group = { Custom: plugin.name };
        const safely = () => {
          try {
            run();
          } catch (error) {
            this.problem(plugin.id, words.plugins.commandFailed(title, why(error)));
            fail(words.plugins.commandDidNot(title), why(error));
          }
        };
        added.commands.push({ id: `${plugin.id}/${id}`, title, group, key, shift, run: safely });
      },
      strip: (view) => void added.strips.push(view),
      replace: (part, view) => {
        if (!Object.hasOwn(PARTS, part)) throw new Error(words.plugins.noPart(part));
        added.parts.set(part, view);
      },
      open: (place) => reach.open(placeOf(place) ?? place),
      read: () => reach.read(plugin.id),
      write: (text) => reach.write(plugin.id, text),
      onStop: (clean) => scope.run(() => aluminium.onCleanup(clean)),
    };
  }

  /** Draw something of a plugin's, or `instead` if it can't. Tracked. */
  private draw(id: string, view: () => Child, instead: () => Child): Child {
    try {
      return view();
    } catch (error) {
      // Not while drawing: what shows the problems would be drawn within this.
      queueMicrotask(() => batch(() => this.problem(id, words.plugins.noDraw(why(error)))));
      return instead();
    }
  }

  /** The page at a place, or null if its plugin is gone. Tracked. */
  page(place: string, instead: (why: string) => Child): Child {
    const page = this.pages.get().find((p) => p.place === place);
    if (!page) return instead(words.plugins.gone);
    return this.draw(ownerOf(place), page.view, () => instead(words.plugins.notDrawn));
  }
  /** Tracked. */
  strips(): Child[] {
    return this.running
      .get()
      .flatMap((a) => a.strips.map((view) => this.draw(a.plugin.id, view, () => aluminium.Column())));
  }

  /** The plugins that can draw a part. Tracked. */
  able(part: Part): Plugin[] {
    return this.running
      .get()
      .filter((a) => a.parts.has(part))
      .map((a) => a.plugin);
  }
  /** Who draws it: the one that was picked while it is there, or else the first. Tracked. */
  drawer(part: Part): Plugin | null {
    const able = this.able(part);
    const pick = this.picks.get()[part];
    return pick === '' ? null : (able.find((p) => p.id === pick) ?? able[0] ?? null);
  }
  /** Tracked. */
  part(part: Part, original: () => Child): Child {
    const drawer = this.drawer(part);
    if (!drawer) return original();
    const view = this.running
      .get()
      .find((a) => a.plugin.id === drawer.id)!
      .parts.get(part)!;
    return this.draw(drawer.id, () => view(original), original);
  }
}

/** An icon by its name. A name that Aluminium does not know would cost the sidebar all its rows. */
function iconOf(name?: string): aluminium.ui.IconName {
  try {
    const icon = name as aluminium.ui.IconName;
    aluminium.ui.Icon({ icon });
    return icon;
  } catch {
    return 'document';
  }
}

const ownerOf = (place: string) => place.split(':')[2].split('/')[0];
const why = (error: unknown) => (error instanceof Error ? error.message : String(error)).split('\n')[0].slice(0, 300);
