// The processes the dashboard starts. Each runs under runner.ts, detached, and is described by two files in the
// runs folder: <id>.json (what it is) and <id>.log (its output). A dashboard that restarts reads them to take
// the processes back.
import { spawn, type ChildProcess } from 'node:child_process';
import { createHash } from 'node:crypto';
import { closeSync, existsSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, rmSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { writePrivateFile } from './security.ts';
import type { LogEntry } from './types.ts';

const POLL_MS = 250;
/** A runner whose log is older than this is gone, even if its process id is in use again. */
const STALE_MS = 30_000;
// runner.ts in the repository, runner.js in the published package.
const RUNNER = fileURLToPath(new URL(`./runner.${import.meta.url.endsWith('.ts') ? 'ts' : 'js'}`, import.meta.url));

export interface RunMeta {
  key: string;
  pid: number;
  command: string;
  cwd: string;
  startedAt: number;
  args?: string;
  detectedUrl?: string;
}

export interface RunHandlers {
  output(stream: LogEntry['stream'], text: string, ts: number): void;
  /** Called once. Null: the process was killed, or ended while nothing recorded why. */
  exit(code: number | null): void;
}

export function killProcessTree(pid: number): Promise<void> {
  return new Promise((resolve) => {
    if (process.platform === 'win32') {
      const fallback = () => {
        try {
          process.kill(pid);
        } catch {
          // already exited
        }
        resolve();
      };
      const killer = spawn('taskkill', ['/PID', String(pid), '/T', '/F'], {
        windowsHide: true,
        stdio: 'ignore',
      });
      killer.on('error', fallback);
      killer.on('close', (code) => {
        if (code !== 0) fallback();
        else resolve();
      });
      return;
    }
    try {
      process.kill(-pid, 'SIGTERM');
    } catch {
      try {
        process.kill(pid, 'SIGTERM');
      } catch {
        // already exited
      }
    }
    setTimeout(() => {
      try {
        process.kill(-pid, 'SIGKILL');
      } catch {
        // already exited
      }
      resolve();
    }, 800);
  });
}

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
}

function filesFor(dir: string, key: string): { meta: string; log: string } {
  const id = createHash('sha256').update(key).digest('hex').slice(0, 16);
  return { meta: join(dir, `${id}.json`), log: join(dir, `${id}.log`) };
}

export class Run {
  readonly meta: RunMeta;
  ended = false;
  private readonly files: { meta: string; log: string };
  private readonly child?: ChildProcess;
  private handlers?: RunHandlers;
  private timer?: ReturnType<typeof setInterval>;
  private offset = 0;
  private startError?: string;

  constructor(dir: string, meta: RunMeta, child?: ChildProcess) {
    this.files = filesFor(dir, meta.key);
    this.meta = meta;
    this.child = child;
    child?.on('error', (err) => {
      this.startError = err.message;
    });
  }

  /** Reads what the process has written so far, then keeps following it. */
  watch(handlers: RunHandlers): void {
    this.handlers = handlers;
    this.timer = setInterval(() => this.poll(), POLL_MS);
    this.child?.once('exit', () => this.poll());
    this.poll();
  }

  private read(): void {
    let size: number;
    try {
      size = statSync(this.files.log).size;
    } catch {
      return;
    }
    if (size < this.offset) this.offset = 0; // the runner started the log over
    if (size === this.offset) return;
    const buffer = Buffer.alloc(size - this.offset);
    const fd = openSync(this.files.log, 'r');
    let length: number;
    try {
      length = readSync(fd, buffer, 0, buffer.length, this.offset);
    } finally {
      closeSync(fd);
    }
    // Only whole lines: the rest is read once it is complete.
    const end = buffer.lastIndexOf('\n', length - 1) + 1;
    this.offset += end;
    for (const line of buffer.toString('utf8', 0, end).split('\n')) {
      if (!line) continue;
      let entry: { ts?: number; stream?: LogEntry['stream']; text?: string; exit?: number | null };
      try {
        entry = JSON.parse(line) as typeof entry;
      } catch {
        continue;
      }
      if ('exit' in entry) this.finish(entry.exit ?? null);
      else if (entry.stream && typeof entry.text === 'string') {
        this.handlers?.output(entry.stream, entry.text, entry.ts ?? Date.now());
      }
    }
  }

  private hasEnded(): boolean {
    // A process this dashboard started is known to it. One taken back is known only by its id.
    if (this.child) return Boolean(this.startError) || this.child.exitCode !== null || this.child.signalCode !== null;
    return this.meta.pid <= 0 || !isAlive(this.meta.pid); // signal 0 to pid 0 would ask about this process group
  }

  poll(): void {
    if (this.ended) return;
    this.read();
    if (this.ended || !this.hasEnded()) return;
    this.read();
    if (this.startError) this.handlers?.output('system', `Process error: ${this.startError}`, Date.now());
    this.finish(this.startError ? 1 : (this.child?.exitCode ?? null));
  }

  private finish(code: number | null): void {
    if (this.ended) return;
    this.ended = true;
    clearInterval(this.timer);
    this.handlers?.exit(code);
  }

  /** Stops the process and everything it started, and forgets it. */
  async stop(): Promise<void> {
    this.poll();
    if (!this.ended && this.meta.pid) await killProcessTree(this.meta.pid);
    this.read();
    this.finish(null);
    rmSync(this.files.meta, { force: true });
  }

  /** Stops following the process and leaves it running. */
  release(): void {
    clearInterval(this.timer);
    this.child?.unref();
  }

  save(): void {
    writePrivateFile(this.files.meta, `${JSON.stringify(this.meta)}\n`);
  }
}

/** Starts a command that keeps running when this process ends. */
export function startRun(dir: string, spec: Omit<RunMeta, 'pid' | 'startedAt'> & { env: NodeJS.ProcessEnv }): Run {
  const { env, ...rest } = spec;
  const files = filesFor(dir, spec.key);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  rmSync(files.log, { force: true });
  const child = spawn(process.execPath, [RUNNER, files.log, spec.command], {
    cwd: spec.cwd,
    env,
    detached: true,
    windowsHide: true,
    stdio: 'ignore',
  });
  const run = new Run(dir, { ...rest, pid: child.pid ?? 0, startedAt: Date.now() }, child);
  if (child.pid) run.save();
  return run;
}

/** The processes recorded in the folder, running or finished. A finished one still has its output. */
export function findRuns(dir: string): Run[] {
  if (!existsSync(dir)) return [];
  const runs: Run[] = [];
  for (const name of readdirSync(dir)) {
    if (!name.endsWith('.json')) continue;
    try {
      const meta = JSON.parse(readFileSync(join(dir, name), 'utf8')) as RunMeta;
      if (typeof meta.key !== 'string' || !Number.isInteger(meta.pid) || meta.pid <= 0) continue;
      // A log without a recent heartbeat is from before a reboot or a kill: its process id means nothing now.
      const stale = Date.now() - statSync(filesFor(dir, meta.key).log).mtimeMs > STALE_MS;
      const run = new Run(dir, meta);
      if (stale) run.meta.pid = 0;
      runs.push(run);
    } catch {
      // unreadable or half written: not a run
    }
  }
  return runs;
}
