// Files that are read on every request or snapshot: parsed once, and read again only when they change.
import { readFileSync, statSync } from 'node:fs';

interface Cached {
  stamp: string;
  value: unknown;
}

/**
 * Returns a reader of `parse(content)` for a file, or undefined when the file is missing or does not parse.
 * Each call returns its own copy, so a caller may change it.
 */
export function createFileReader<T>(parse: (content: string) => T): (filePath: string) => T | undefined {
  const cache = new Map<string, Cached>();
  return (filePath) => {
    try {
      // Modified time, change time, size and file number: a rewrite or a replacement changes at least one.
      const stat = statSync(filePath);
      const stamp = `${stat.mtimeMs}:${stat.ctimeMs}:${stat.size}:${stat.ino}`;
      let cached = cache.get(filePath);
      if (cached?.stamp !== stamp) {
        cached = { stamp, value: parse(readFileSync(filePath, 'utf8')) };
        cache.set(filePath, cached);
      }
      return structuredClone(cached.value) as T;
    } catch {
      cache.delete(filePath);
      return undefined;
    }
  };
}
