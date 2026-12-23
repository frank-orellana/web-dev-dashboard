// The processes the dashboard starts. Each runs under runner.ts, detached, and is described by two files in the
// runs folder: <id>.json (what it is) and <id>.log (its output). A dashboard that restarts reads them to take
// the processes back.
import { spawn, type ChildProcess } from 'node:child_process';
import { createHash } from 'node:crypto';
import { closeSync, existsSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, renameSync, rmSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { writePrivateFile } from './security.ts';
import type { LogEntry, RunSummary } from './types.ts';

const POLL_MS = 250;
/** Earlier logs kept for each command or service, besides the newest. */
const KEPT_RUNS = 4;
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
  /** The service's usual port, when something else held it at start. */
  takenPort?: number;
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
  const id = idFor(key);
  return { meta: join(dir, `${id}.json`), log: join(dir, `${id}.log`) };
}

function idFor(key: string): string {
  return createHash('sha256').update(key).digest('hex').slice(0, 16);
}

interface LogRecord {
  ts?: number;
  stream?: LogEntry['stream'];
  text?: string;
  command?: string;
  exit?: number | null;
}

function parseRecords(text: string): LogRecord[] {
  const records: LogRecord[] = [];
  for (const line of text.split('\n')) {
    if (!line) continue;
    try {
      records.push(JSON.parse(line) as LogRecord);
    } catch {
      // half written
    }
  }
  return records;
}

/** The log files of one key: `<id>.log` is the newest run, `<id>.<startedAt>.log` are the ones before it. */
function logNames(dir: string, key: string): string[] {
  if (!existsSync(dir)) return [];
  const pattern = new RegExp(`^${idFor(key)}(\\.\\d+)?\\.log$`);
  return readdirSync(dir).filter((name) => pattern.test(name));
}

/** Sets the newest log aside before the next run writes over it, and drops the oldest ones. */
function archiveLog(dir: string, key: string): void {
  const { log } = filesFor(dir, key);
  if (existsSync(log)) {
    const startedAt = parseRecords(readFileSync(log, 'utf8'))[0]?.ts ?? Math.round(statSync(log).mtimeMs);
    try {
      renameSync(log, join(dir, `${idFor(key)}.${startedAt}.log`));
    } catch {
      rmSync(log, { force: true });
    }
  }
  // The names differ only in a timestamp of the same length, so sorting them sorts by age.
  const older = logNames(dir, key).filter((name) => name !== `${idFor(key)}.log`).sort();
  for (const name of older.slice(0, -KEPT_RUNS)) rmSync(join(dir, name), { force: true });
}

/** The runs of a command or service that left a log, newest first. */
export function runHistory(dir: string, key: string): RunSummary[] {
  const runs: RunSummary[] = [];
  for (const name of logNames(dir, key)) {
    try {
      const records = parseRecords(readFileSync(join(dir, name), 'utf8'));
      const first = records[0];
      if (!first?.ts) continue;
      const last = records[records.length - 1];
      runs.push({
        id: String(first.ts),
        startedAt: first.ts,
        finishedAt: last.ts ?? first.ts,
        exitCode: 'exit' in last ? (last.exit ?? null) : null,
      });
    } catch {
      // removed while listing
    }
  }
  return runs.sort((a, b) => b.startedAt - a.startedAt);
}

/** The output of one run listed by runHistory, or undefined when its log is gone. */
export function readRun(dir: string, key: string, id: string): LogRecord[] | undefined {
  for (const name of logNames(dir, key)) {
    const records = parseRecords(readFileSync(join(dir, name), 'utf8'));
    if (String(records[0]?.ts) === id) return records;
  }
  return undefined;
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
  archiveLog(dir, spec.key);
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
