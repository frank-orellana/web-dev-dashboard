// What this browser remembers about the commands list: pinned commands and collapsed descriptions. Kept by
// script name, so a pin holds in every checkout of a project.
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

export const pinnedCommands = createNameSet('web-dev-dashboard-pinned-commands');
export const collapsedCommands = createNameSet('web-dev-dashboard-collapsed-commands');
