// Runs one command for the dashboard in a process of its own, so the command outlives a dashboard restart.
// Started by runs.ts as `node runner.ts <logFile> <command>`, detached from the dashboard. Output and the exit
// code go to the log file, one JSON record per line. The file's modification time is a heartbeat.
import { spawn } from 'node:child_process';
import { fstatSync, ftruncateSync, futimesSync, openSync, writeSync } from 'node:fs';

/** The log starts over at this size, so a server left running for weeks cannot fill the disk. */
const MAX_LOG_BYTES = 2_000_000;
const HEARTBEAT_MS = 5000;

const [logFile, command] = process.argv.slice(2);
const fd = openSync(logFile, 'w', 0o600);
let position = 0;
const startedAt = Date.now();

function write(value: Record<string, unknown>): void {
  position += writeSync(fd, `${JSON.stringify({ ts: Date.now(), ...value })}\n`, position);
}

/** The first line says what ran, so an old log can be listed without any other file. */
const header = () => write({ ts: startedAt, command });

function record(value: Record<string, unknown>): void {
  if (fstatSync(fd).size > MAX_LOG_BYTES) {
    ftruncateSync(fd, 0);
    position = 0;
    header();
  }
  write(value);
}

header();

setInterval(() => {
  const now = new Date();
  futimesSync(fd, now, now);
}, HEARTBEAT_MS);

// The dashboard starts this process without a console, so windowsHide gives the shell a hidden one that
// everything under it shares. stdin stays open: some dev servers exit when it closes.
const child = spawn(command, { shell: true, windowsHide: true });
for (const stream of ['stdout', 'stderr'] as const) {
  child[stream].setEncoding('utf8');
  child[stream].on('data', (text: string) => record({ stream, text }));
}
child.on('error', (err) => {
  record({ stream: 'system', text: `Process error: ${err.message}` });
  record({ exit: 1 });
  process.exit(1);
});
child.on('close', (code) => {
  record({ exit: code });
  process.exit(code ?? 1);
});
