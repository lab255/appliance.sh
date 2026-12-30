/**
 * Plugins change the shell itself. One is a manifest, `plugin.json`, and may
 * have code beside it, `main.ts`, that is given a `Shell`: see extend.ts.
 *
 * The code runs in Appliance, with its access to this computer. What is only in
 * the manifest can do less: its buttons, blocks and agents are commands that run
 * inside an appliance, once someone asks for it. Either is read in full before
 * it is added. Buttons and blocks are copied to a board, which works without
 * the plugin from then on.
 */

import type { AgentKind } from './agents.ts';
import {
  fields,
  list,
  parseButton,
  parseContent,
  slug,
  SOURCE,
  text,
  type Action,
  type Block,
  type Board,
} from './model.ts';
import { words } from './words.ts';

/** The version of this format. A plugin for a later one is refused, and says so. */
export const PLUGIN_VERSION = 1;
/** In characters. */
const LARGEST = 200_000;
/** Where the agent's command is given what to do. */
const TASK = '{task}';

export type PluginButton = Omit<Action, 'id'> & { hint?: string };
export type PluginBlock = Omit<Block, 'id'> & { hint?: string };
export interface PluginAgent {
  id: string;
  name: string;
  about: string;
  run: string;
}

export interface Plugin {
  id: string;
  name: string;
  about: string;
  buttons: PluginButton[];
  blocks: PluginBlock[];
  agents: PluginAgent[];
  /** Its `main.ts`. */
  code?: string;
}

/** What a plugin can draw instead of Appliance. One plugin at a time has each. */
export type Part = 'sidebar' | 'board';
export const PARTS: Record<Part, string> = words.plugins.parts;
/** The plugin that was picked for a part, or '' for Appliance's own. */
export type Picks = Partial<Record<Part, string>>;
export const samePicks = (a: Picks, b: Picks) => (Object.keys(PARTS) as Part[]).every((part) => a[part] === b[part]);

/** One on this computer. Without `plugin` it can't be read, and `problem` says why. */
export interface Installed {
  id: string;
  on: boolean;
  plugin: Plugin | null;
  problem?: string;
  /** Appliance turned it off, as it closed while this was starting. */
  ended?: true;
}

/** Appliance's own building blocks, by the same rules as anyone's. */
export const BUILT_IN: Plugin = {
  id: 'appliance',
  name: words.product,
  about: words.cards.about,
  buttons: [],
  blocks: [
    { ...words.cards.command, kind: 'command', source: '' },
    { ...words.cards.service, kind: 'service', source: '' },
    { ...words.cards.preview, kind: 'preview', source: '' },
    { ...words.cards.note, kind: 'note', source: '' },
  ],
  agents: [],
};

/** Said of one with code where `Plugins.code` is off, for good or until it is turned on. */
export const HAS_CODE = 'it has code, which this version of Appliance does not run';
export const CODE_OFF = 'it has code. To use it, turn on changes to Appliance itself in Settings';

export const isPluginId = (id: string) => /^[a-z0-9][a-z0-9-]{0,63}$/.test(id);

export function parsePlugin(json: string, code?: string): Plugin {
  if (json.length + (code?.length ?? 0) > LARGEST) throw new Error('it is too large for a plugin');
  let value: unknown;
  try {
    value = JSON.parse(json);
  } catch (error) {
    throw new Error(`it is not JSON: ${(error as Error).message}`);
  }
  const what = 'the plugin';
  // First, as a later version may have other fields.
  const version = (value as { version?: unknown } | null)?.version;
  if (typeof version === 'number' && version > PLUGIN_VERSION) throw new Error('it needs a newer Appliance');
  const top = fields(value, what, ['version', 'id', 'name', 'about', 'buttons', 'blocks', 'agents']);
  if (version !== PLUGIN_VERSION) throw new Error(`the plugin needs “version”: ${PLUGIN_VERSION}`);
  const id = text(top, 'id', what);
  if (!isPluginId(id)) throw new Error('its id has to be lower case letters, numbers and dashes');
  const hinted = (from: Record<string, unknown>, of: string) =>
    from.hint === undefined ? {} : { hint: text(from, 'hint', of) };
  const plugin: Plugin = {
    id,
    name: text(top, 'name', what).trim(),
    about: top.about === undefined ? '' : text(top, 'about', what),
    buttons: list(top.buttons, '“buttons”').map((item) => {
      const { from, button } = parseButton(item, ['hint']);
      if (!button.run.trim()) throw new Error(`the button “${button.title}” has no command`);
      return { ...button, ...hinted(from, 'a button') };
    }),
    blocks: list(top.blocks, '“blocks”').map((item) => {
      const { from, block } = parseContent(item, ['hint']);
      return { ...block, ...hinted(from, 'a card') };
    }),
    agents: list(top.agents, '“agents”').map((item) => {
      const from = fields(item, 'an agent', ['id', 'name', 'about', 'run']);
      const [agent, run] = [text(from, 'id', 'an agent'), text(from, 'run', 'an agent')];
      if (!isPluginId(agent)) throw new Error('an agent’s id has to be lower case letters, numbers and dashes');
      if (!run.includes(TASK)) throw new Error(`the agent “${agent}” needs ${TASK} in its command`);
      const about = from.about === undefined ? '' : text(from, 'about', 'an agent');
      return { id: agent, name: text(from, 'name', 'an agent'), about, run };
    }),
    ...(code === undefined ? {} : { code }),
  };
  if (!plugin.name) throw new Error('the plugin needs a name');
  if (new Set(plugin.agents.map((a) => a.id)).size < plugin.agents.length) throw new Error('two agents have one id');
  if (code === undefined && !plugin.buttons.length && !plugin.blocks.length && !plugin.agents.length)
    throw new Error('it adds nothing');
  return plugin;
}

export function pluginJson({ id, name, about, buttons, blocks, agents }: Plugin): string {
  const some = <T>(items: T[]) => (items.length ? items : undefined);
  const file = {
    version: PLUGIN_VERSION,
    id,
    name,
    about: about || undefined,
    buttons: some(buttons),
    blocks: some(blocks.map(({ title, hint, kind, source }) => ({ title, hint, kind, [SOURCE[kind]]: source }))),
    agents: some(agents.map((agent) => ({ ...agent, about: agent.about || undefined }))),
  };
  return `${JSON.stringify(file, null, 2)}\n`;
}

/** What a board has, for others to use. Comments stay behind. */
export function pluginFrom(board: Board): Plugin {
  const bare = <T extends { id: string }>({ id: _, ...rest }: T) => rest;
  return {
    id: slug(board.name).slice(0, 64) || 'my-plugin',
    name: board.name,
    about: '',
    buttons: board.toolbar.filter((a) => a.run.trim()).map(bare),
    blocks: board.blocks.map(bare),
    agents: [],
  };
}

/** Everything it adds, one line each, with every command spelled out. */
export function contents({ buttons, blocks, agents }: Plugin): string[] {
  return [
    ...buttons.map((b) => words.plugins.button(b.title, b.run, !!b.confirm)),
    ...blocks.map((b) => words.plugins.card(b.title, b.kind, b.source)),
    ...agents.map((a) => words.plugins.agent(a.name, a.run)),
  ];
}

/** How many of each, in words. */
export const summary = ({ buttons, blocks, agents, code }: Plugin): string =>
  words.plugins.summary(code !== undefined, buttons.length, blocks.length, agents.length);

/** Those that are on and can be read. */
export const active = (all: Installed[]): Plugin[] => all.flatMap(({ on, plugin }) => (on && plugin ? [plugin] : []));

export const agentsOf = (plugin: Plugin): AgentKind[] =>
  plugin.agents.map(({ id, name, about, run }) => ({
    id: `${plugin.id}/${id}`,
    name,
    about: about || words.plugins.agentAbout,
    inside: true,
    run,
    from: plugin.name,
  }));

/** The command that has a plugin's agent do `task`. */
export const commandFor = (run: string, task: string) =>
  run.replaceAll(TASK, () => `'${task.replaceAll("'", "'\\''")}'`);
