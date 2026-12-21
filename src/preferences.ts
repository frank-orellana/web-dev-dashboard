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
