/** The agents comments can go to. The first two work inside the appliance; the others run on this computer. */

/** One a plugin adds has the plugin's id before its own. */
export type AgentId = 'claude-code' | 'codex' | 'bb' | 'herdr' | `${string}/${string}`;

export interface AgentKind {
  id: AgentId;
  name: string;
  /** Where it works, and with what. */
  about: string;
  /** It runs inside the appliance, with a key this computer keeps. */
  inside: boolean;
  /** What has to be picked before it can be used. */
  pick?: string;
  /** For one from a plugin: the command that has it do a task, in the appliance's shell. */
  run?: string;
  /** The plugin it is from, by name. */
  from?: string;
}

export const AGENTS: AgentKind[] = [
  {
    id: 'claude-code',
    name: 'Claude Code',
    about: 'Works inside the appliance. It edits files there, and is refused anything else it would have to ask for.',
    inside: true,
  },
  {
    id: 'codex',
    name: 'Codex',
    about:
      'Works inside the appliance, where it can run any command. On a shared machine that reaches the others on it.',
    inside: true,
  },
  {
    id: 'bb',
    name: 'bb',
    about: 'Starts a bb thread, which works from this computer and reaches into the appliance.',
    inside: false,
    pick: 'Project',
  },
  {
    id: 'herdr',
    name: 'herdr',
    about: 'Opens a herdr workspace, whose agent works from this computer and reaches into the appliance.',
    inside: false,
    pick: 'Agent',
  },
];

/** An agent as it is on this computer now. */
export interface AgentState {
  id: AgentId;
  ready: boolean;
  /** How it is connected, or why it is not. */
  detail: string;
  /** What there is to pick from. */
  choices?: { id: string; title: string }[];
}

export interface AgentSettings {
  /** Where comments go. */
  use: AgentId;
  /** bb's project and herdr's agent. */
  picks: Partial<Record<AgentId, string>>;
}

const known = (id: unknown): id is AgentId =>
  AGENTS.some((a) => a.id === id) || (typeof id === 'string' && /^[a-z0-9-]+\/[a-z0-9-]+$/.test(id));

export const DEFAULTS: AgentSettings = { use: 'claude-code', picks: {} };

/** Read saved settings. What makes no sense counts as not set. A plugin's agent may come back, so it stays. */
export function parseSettings(json: string): AgentSettings {
  const from = JSON.parse(json) as Partial<AgentSettings> | null;
  const picks: AgentSettings['picks'] = {};
  for (const { id, pick } of AGENTS) {
    const value = from?.picks?.[id];
    if (pick && typeof value === 'string') picks[id] = value;
  }
  return { use: from && known(from.use) ? from.use : DEFAULTS.use, picks };
}
