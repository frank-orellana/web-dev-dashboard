// What this browser remembers about the commands list: collapsed descriptions, by script name. Favorite commands
// are kept by the dashboard, so every device sees the same ones.
import { reactive } from 'vue';

export function createNameSet(key: string) {
  const read = (): string[] => {
    try {
      const saved: unknown = JSON.parse(globalThis.localStorage?.getItem(key) ?? '[]');
      return Array.isArray(saved) ? saved.filter((n): n is string => typeof n === 'string') : [];
    } catch {
      return []; // blocked storage, or not what was saved here
    }
  };
  const names = reactive(new Set(read()));
  const save = () => {
    try {
      globalThis.localStorage?.setItem(key, JSON.stringify([...names]));
    } catch {
      // blocked storage: remembered until the page is closed
    }
  };
  return {
    has: (name: string) => names.has(name),
    list: () => [...names],
    toggle(name: string) {
      if (!names.delete(name)) names.add(name);
      save();
    },
    /** Adds or removes all of `list`, leaving other names as they are. */
    setAll(list: string[], on: boolean) {
      for (const name of list) {
        if (on) names.add(name);
        else names.delete(name);
      }
      save();
    },
  };
}

const LOCAL_PINS_KEY = 'web-dev-dashboard-pinned-commands';

/** Favorites this browser saved before the dashboard kept them. Each is handed over once. */
export async function moveLocalPins(save: (name: string) => Promise<unknown>): Promise<void> {
  const local = createNameSet(LOCAL_PINS_KEY);
  for (const name of local.list()) {
    await save(name);
    local.toggle(name);
  }
}

export const collapsedCommands = createNameSet('web-dev-dashboard-collapsed-commands');

export type ToolLinks = '' | 'localhost' | 'address';

/**
 * Whether this browser opens servers at localhost rather than at this PC's address, as a whole or one tool at a
 * time. It is for a device whose ports are forwarded to the PC (`adb reverse`). Tools are known by service id,
 * so a choice holds in every checkout.
 */
export function createLinkChoice(key: string) {
  const read = (): { all: boolean; tools: Map<string, ToolLinks> } => {
    try {
      const saved = JSON.parse(globalThis.localStorage?.getItem(key) ?? '{}') as { all?: unknown; tools?: unknown };
      const tools = Array.isArray(saved.tools) ? saved.tools : [];
      return { all: saved.all === true, tools: new Map(tools as [string, ToolLinks][]) };
    } catch {
      return { all: false, tools: new Map() }; // blocked storage, or not what was saved here
    }
  };
  const choice = reactive(read());
  const save = () => {
    try {
      globalThis.localStorage?.setItem(key, JSON.stringify({ all: choice.all, tools: [...choice.tools] }));
    } catch {
      // blocked storage: remembered until the page is closed
    }
  };
  return {
    all: () => choice.all,
    setAll(on: boolean) {
      choice.all = on;
      save();
    },
    tool: (id: string): ToolLinks => choice.tools.get(id) ?? '',
    setTool(id: string, value: ToolLinks) {
      if (value) choice.tools.set(id, value);
      else choice.tools.delete(id);
      save();
    },
    localhost(id?: string): boolean {
      const own = id === undefined ? undefined : choice.tools.get(id);
      return own ? own === 'localhost' : choice.all;
    },
  };
}

export const linkChoice = createLinkChoice('web-dev-dashboard-localhost-links');
