import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { inferEnvironmentName } from './discovery.ts';
import type { CustomServiceDef, EnvironmentRecord } from './types.ts';

interface StoredConfig {
  version: 1;
  environments: EnvironmentRecord[];
}

export function defaultConfigPath(): string {
  if (process.env.DASHBOARD_ENVIRONMENTS) {
    return resolve(process.env.DASHBOARD_ENVIRONMENTS);
  }
  return join(homedir(), '.web-dev-dashboard', 'environments.json');
}

function slugify(value: string): string {
  return (
    value
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 40) || 'env'
  );
}

export class EnvironmentStore {
  readonly primaryRoot: string;
  readonly configPath: string;

  constructor(primaryRoot: string, configPath = defaultConfigPath()) {
    this.primaryRoot = resolve(primaryRoot);
    this.configPath = configPath;
  }

  /** Favorite commands, by script name, so a favorite holds in every checkout. Every device sees the same ones. */
  pinnedScripts(): string[] {
    try {
      const saved: unknown = JSON.parse(readFileSync(this.pinsPath(), 'utf8'));
      return Array.isArray(saved) ? saved.filter((n): n is string => typeof n === 'string') : [];
    } catch {
      return []; // none saved yet, or unreadable
    }
  }

  setPinned(name: string, pinned: boolean): void {
    const names = new Set(this.pinnedScripts());
    if (pinned) names.add(name);
    else names.delete(name);
    if (names.size > 500) throw new Error('Too many favorite commands');
    mkdirSync(dirname(this.configPath), { recursive: true });
    writeFileSync(this.pinsPath(), `${JSON.stringify([...names])}\n`, 'utf8');
  }

  private pinsPath(): string {
    return join(dirname(this.configPath), 'pins.json');
  }

  primaryRecord(): EnvironmentRecord {
    return {
      id: 'primary',
      name: this.savedNames()[this.primaryKey()] ?? inferEnvironmentName(this.primaryRoot),
      path: this.primaryRoot,
      builtIn: true,
    };
  }

  // The primary folder is not in the stored list, which other dashboards share, so its name is kept by folder.
  private namesPath(): string {
    return join(dirname(this.configPath), 'names.json');
  }

  private primaryKey(): string {
    return this.primaryRoot.replace(/\\/g, '/').toLowerCase();
  }

  private savedNames(): Record<string, string> {
    try {
      const saved: unknown = JSON.parse(readFileSync(this.namesPath(), 'utf8'));
      return Object.fromEntries(
        Object.entries(saved as object).filter((e): e is [string, string] => typeof e[1] === 'string'),
      );
    } catch {
      return {}; // none saved yet, or unreadable
    }
  }

  private renamePrimary(name: string): void {
    const names = this.savedNames();
    if (name) names[this.primaryKey()] = name;
    else delete names[this.primaryKey()];
    mkdirSync(dirname(this.configPath), { recursive: true });
    writeFileSync(this.namesPath(), `${JSON.stringify(names, null, 2)}\n`, 'utf8');
  }

  private readStored(): EnvironmentRecord[] {
    try {
      if (!existsSync(this.configPath)) return [];
      const parsed = JSON.parse(readFileSync(this.configPath, 'utf8')) as Partial<StoredConfig>;
      if (!Array.isArray(parsed.environments)) return [];
      return parsed.environments
        .filter((e): e is EnvironmentRecord => Boolean(e && typeof e.id === 'string' && typeof e.path === 'string'))
        .map((e) => ({
          id: e.id,
          name: typeof e.name === 'string' && e.name.trim() ? e.name.trim() : inferEnvironmentName(e.path),
          path: resolve(e.path),
          customServices: Array.isArray(e.customServices) ? e.customServices : undefined,
        }));
    } catch {
      return [];
    }
  }

  private writeStored(records: EnvironmentRecord[]): void {
    mkdirSync(dirname(this.configPath), { recursive: true });
    const payload: StoredConfig = {
      version: 1,
      environments: records.map(({ builtIn: _b, ...rest }) => rest),
    };
    writeFileSync(this.configPath, `${JSON.stringify(payload, null, 2)}\n`, 'utf8');
  }

  list(): EnvironmentRecord[] {
    const primary = this.primaryRecord();
    const stored = this.readStored().filter(
      (e) => e.id !== primary.id && e.path.toLowerCase() !== primary.path.toLowerCase(),
    );
    return [primary, ...stored];
  }

  get(id: string): EnvironmentRecord | undefined {
    return this.list().find((e) => e.id === id);
  }

  add(input: { name?: string; path: string; customServices?: CustomServiceDef[] }): EnvironmentRecord {
    const absPath = resolve(input.path.trim());
    if (!absPath) throw new Error('Path is required');
    if (!existsSync(absPath)) throw new Error(`Directory does not exist: ${absPath}`);

    const all = this.list();
    if (all.some((e) => e.path.toLowerCase() === absPath.toLowerCase())) {
      throw new Error(`Environment is already registered for ${absPath}`);
    }

    const name = input.name?.trim() || inferEnvironmentName(absPath);
    const baseId = slugify(name);
    let id = baseId;
    let n = 2;
    while (all.some((e) => e.id === id)) {
      id = `${baseId}-${n++}`;
    }

    const record: EnvironmentRecord = {
      id,
      name,
      path: absPath,
      customServices: input.customServices?.length ? input.customServices : undefined,
    };

    const stored = this.readStored();
    stored.push(record);
    this.writeStored(stored);
    return record;
  }

  update(
    id: string,
    patch: { name?: string; path?: string; customServices?: CustomServiceDef[] },
  ): EnvironmentRecord {
    if (id === 'primary') {
      if (patch.path !== undefined || patch.customServices !== undefined) {
        throw new Error('Only the name of the primary workspace can change');
      }
      if (patch.name !== undefined) this.renamePrimary(patch.name.trim());
      return this.primaryRecord();
    }
    const stored = this.readStored();
    const idx = stored.findIndex((e) => e.id === id);
    if (idx < 0) throw new Error(`Environment not found: ${id}`);

    const current = stored[idx];
    if (patch.path !== undefined && !patch.path.trim()) throw new Error('Path is required');
    const nextPath = patch.path !== undefined ? resolve(patch.path.trim()) : resolve(current.path);
    // Renaming an environment whose folder is gone must still work.
    if (patch.path !== undefined) {
      if (!existsSync(nextPath)) throw new Error(`Directory does not exist: ${nextPath}`);
      if (this.list().some((e) => e.id !== id && e.path.toLowerCase() === nextPath.toLowerCase())) {
        throw new Error(`Environment is already registered for ${nextPath}`);
      }
    }

    const updated: EnvironmentRecord = {
      ...current,
      name: patch.name !== undefined && patch.name.trim() ? patch.name.trim() : current.name,
      path: nextPath,
      customServices: patch.customServices !== undefined ? patch.customServices : current.customServices,
    };
    stored[idx] = updated;
    this.writeStored(stored);
    return updated;
  }

  remove(id: string): void {
    if (id === 'primary') throw new Error('Cannot remove the primary workspace');
    const stored = this.readStored();
    const next = stored.filter((e) => e.id !== id);
    if (next.length === stored.length) throw new Error(`Environment not found: ${id}`);
    this.writeStored(next);
  }
}
