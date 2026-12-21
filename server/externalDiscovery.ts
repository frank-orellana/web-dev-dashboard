import { execFile } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

export interface ListeningEntry {
  port: number;
  pid: number;
  commandLine?: string;
}

/**
 * Parses `netstat -ano -p TCP` output on Windows into unique (port, pid) entries
 * for sockets in LISTENING state.
 */
export function parseWindowsNetstat(output: string): ListeningEntry[] {
  const byPort = new Map<number, ListeningEntry>();
  for (const raw of output.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line.startsWith('TCP')) continue;
    const parts = line.split(/\s+/);
    // TCP  0.0.0.0:5182  0.0.0.0:0  LISTENING  12345
    if (parts.length < 5 || parts[3] !== 'LISTENING') continue;
    const localAddr = parts[1];
    const portMatch = /:(\d+)$/.exec(localAddr);
    if (!portMatch) continue;
    const port = Number(portMatch[1]);
    const pid = Number(parts[4]);
    if (!port || !pid || port < 1024) continue;
    if (!byPort.has(port)) {
      byPort.set(port, { port, pid });
    }
  }
  return [...byPort.values()];
}

/**
 * Parses `lsof -iTCP -sTCP:LISTEN -nP -F pn` output on POSIX.
 */
export function parsePosixLsof(output: string): ListeningEntry[] {
  const byPort = new Map<number, ListeningEntry>();
  let currentPid = 0;
  for (const line of output.split(/\r?\n/)) {
    if (line.startsWith('p')) {
      currentPid = Number(line.slice(1)) || 0;
    } else if (line.startsWith('n') && currentPid) {
      const m = /:(\d+)$/.exec(line.slice(1));
      if (!m) continue;
      const port = Number(m[1]);
      if (port >= 1024 && !byPort.has(port)) {
        byPort.set(port, { port, pid: currentPid });
      }
    }
  }
  return [...byPort.values()];
}

/**
 * Parses `ss -H -ltnp` output on Linux. It is the fallback for machines without `lsof`, which minimal
 * installs often lack. Without root, `ss` shows the process only for sockets that belong to the current user.
 */
export function parseLinuxSs(output: string): ListeningEntry[] {
  const byPort = new Map<number, ListeningEntry>();
  for (const raw of output.split(/\r?\n/)) {
    // LISTEN 0 4096 127.0.0.1:5190 0.0.0.0:* users:(("node",pid=1234,fd=19))
    const parts = raw.trim().split(/\s+/);
    if (parts[0] !== 'LISTEN' || parts.length < 4) continue;
    const portMatch = /:(\d+)$/.exec(parts[3]);
    const pidMatch = /pid=(\d+)/.exec(raw);
    if (!portMatch || !pidMatch) continue;
    const port = Number(portMatch[1]);
    const pid = Number(pidMatch[1]);
    if (port >= 1024 && pid && !byPort.has(port)) {
      byPort.set(port, { port, pid });
    }
  }
  return [...byPort.values()];
}

/**
 * Extracts `<title>...</title>` from an HTML snippet.
 */
export function extractHtmlTitle(html: string): string | undefined {
  const m = /<title[^>]*>([^<]{1,200})<\/title>/i.exec(html);
  return m?.[1]?.trim() || undefined;
}

/**
 * Reads `<title>` from `<dir>/index.html` if present.
 */
export function readHtmlTitle(dir: string): string | undefined {
  const htmlPath = join(dir, 'index.html');
  if (!existsSync(htmlPath)) return undefined;
  try {
    return extractHtmlTitle(readFileSync(htmlPath, 'utf8'));
  } catch {
    return undefined;
  }
}

async function attachWindowsCommandLines(entries: ListeningEntry[]): Promise<void> {
  const pids = [...new Set(entries.map((e) => e.pid))];
  if (!pids.length) return;
  try {
    const filter = pids.map((p) => `ProcessId=${p}`).join(' OR ');
    const ps = `Get-CimInstance Win32_Process -Filter "${filter}" | Select-Object ProcessId,CommandLine | ConvertTo-Json -Compress`;
    const { stdout } = await execFileAsync(
      'powershell',
      ['-NoProfile', '-NonInteractive', '-Command', ps],
      { timeout: 3000, windowsHide: true },
    );
    const trimmed = stdout.trim();
    if (!trimmed) return;
    const raw = JSON.parse(trimmed) as
      | { ProcessId: number; CommandLine?: string }
      | { ProcessId: number; CommandLine?: string }[];
    const list = Array.isArray(raw) ? raw : [raw];
    const byPid = new Map<number, string>();
    for (const item of list) {
      if (item.ProcessId && item.CommandLine) {
        byPid.set(item.ProcessId, item.CommandLine);
      }
    }
    for (const entry of entries) {
      const cmd = byPid.get(entry.pid);
      if (cmd) entry.commandLine = cmd;
    }
  } catch {
    // Fallback: command lines optional; HTML title matching still works.
  }
}

async function attachPosixCommandLines(entries: ListeningEntry[]): Promise<void> {
  const pids = [...new Set(entries.map((e) => e.pid))];
  if (!pids.length) return;
  try {
    const { stdout } = await execFileAsync('ps', ['-o', 'pid=,args=', '-p', pids.join(',')], {
      timeout: 2000,
    });
    const byPid = new Map<number, string>();
    for (const line of stdout.split(/\r?\n/)) {
      const m = /^\s*(\d+)\s+(.+)$/.exec(line);
      if (m) byPid.set(Number(m[1]), m[2].trim());
    }
    for (const entry of entries) {
      const cmd = byPid.get(entry.pid);
      if (cmd) entry.commandLine = cmd;
    }
  } catch {
    // optional
  }
}

/**
 * Lists currently listening local TCP ports (>= 1024) with their PID and command line.
 */
export async function listListeningPorts(excludePids: number[] = []): Promise<ListeningEntry[]> {
  const excluded = new Set(excludePids.filter((p) => p > 0));
  try {
    if (process.platform === 'win32') {
      const { stdout } = await execFileAsync('netstat', ['-ano', '-p', 'TCP'], {
        timeout: 2500,
        windowsHide: true,
      });
      const entries = parseWindowsNetstat(stdout).filter((e) => !excluded.has(e.pid));
      await attachWindowsCommandLines(entries);
      return entries;
    }
    let entries: ListeningEntry[];
    try {
      const { stdout } = await execFileAsync('lsof', ['-iTCP', '-sTCP:LISTEN', '-nP', '-F', 'pn'], {
        timeout: 2500,
      });
      entries = parsePosixLsof(stdout);
    } catch (err) {
      // lsof is not installed (common on minimal Linux): ss is part of iproute2 and nearly always is.
      if (process.platform !== 'linux') throw err;
      const { stdout } = await execFileAsync('ss', ['-H', '-ltnp'], { timeout: 2500 });
      entries = parseLinuxSs(stdout);
    }
    entries = entries.filter((e) => !excluded.has(e.pid));
    await attachPosixCommandLines(entries);
    return entries;
  } catch {
    return [];
  }
}

export function matchesCommandLine(commandLine: string | undefined, hints: string[] | undefined): boolean {
  if (!commandLine || !hints?.length) return false;
  const norm = commandLine.toLowerCase().replace(/\\/g, '/');
  return hints.every((h) => norm.includes(h.toLowerCase()));
}

export interface ExternalOrigin {
  origin: 'thisEnv' | 'otherEnv' | 'unknown';
  otherEnvName?: string;
  otherPath?: string;
}

function normalizePathForMatch(p: string): string {
  return p.toLowerCase().replace(/\\/g, '/').replace(/\/+$/, '');
}

/**
 * Determines whether a listening process's command line belongs to the active
 * environment's folder, another registered environment, or another folder on disk.
 */
/** True when `folder` appears in `normCmd` as a whole path, so `/x/app` does not match `/x/app-2`. */
function commandRunsFrom(normCmd: string, folder: string): boolean {
  const escaped = folder.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`${escaped}(?=/|["'\\s]|$)`).test(normCmd);
}

export function classifyExternalOrigin(
  commandLine: string | undefined,
  envPath: string,
  allEnvs: { name: string; path: string }[],
): ExternalOrigin {
  if (!commandLine) return { origin: 'unknown' };
  const normCmd = commandLine.toLowerCase().replace(/\\/g, '/');
  const normEnv = normalizePathForMatch(envPath);
  if (normEnv && commandRunsFrom(normCmd, normEnv)) {
    return { origin: 'thisEnv' };
  }

  for (const other of allEnvs) {
    const normOther = normalizePathForMatch(other.path);
    if (!normOther || normOther === normEnv) continue;
    if (commandRunsFrom(normCmd, normOther)) {
      return { origin: 'otherEnv', otherEnvName: other.name, otherPath: other.path };
    }
  }

  // Try to find another project's folder in the command line: the path before a node_modules
  // folder (e.g. "C:/dev/other-copy/node_modules/vite/bin/vite.js").
  const workspaceMatch =
    /([a-z]:\/[^\s"']+?)\/node_modules\//i.exec(normCmd) ??
    /(\/(?:home|users|var|opt|srv|workspaces)\/[^\s"']+?)\/node_modules\//i.exec(normCmd);
  if (workspaceMatch) {
    const found = normalizePathForMatch(workspaceMatch[1]);
    if (found && found !== normEnv && !found.includes('/appdata/') && !found.includes('/program files')) {
      return { origin: 'otherEnv', otherPath: workspaceMatch[1] };
    }
  }

  return { origin: 'unknown' };
}
