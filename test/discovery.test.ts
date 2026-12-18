import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  classifyScript,
  discoverScripts,
  discoverServices,
  loadManifest,
  parseToolsDoc,
} from '../server/discovery.ts';
import {
  classifyExternalOrigin,
  extractHtmlTitle,
  matchesCommandLine,
  parsePosixLsof,
  parseWindowsNetstat,
} from '../server/externalDiscovery.ts';
import { extractLocalUrl, stripAnsi } from '../server/processManager.ts';

const repoRoot = fileURLToPath(new URL('../../../..', import.meta.url));

test('parseToolsDoc extracts script descriptions from markdown tables', () => {
  const md = [
    '| I want to | Run |',
    '|---|---|',
    '| Play it while developing | `pnpm dev` |',
    '| Know if everything still holds | `pnpm check` (under a minute) |',
    '| Rebuild the aircraft or tree models | `pnpm models`, `pnpm trees` (need Blender) |',
  ].join('\n');

  const docs = parseToolsDoc(md);
  assert.equal(docs.get('dev'), 'Play it while developing');
  assert.equal(docs.get('check'), 'Know if everything still holds — `pnpm check` (under a minute)');
  assert.equal(docs.get('models'), 'Rebuild the aircraft or tree models — `pnpm models`, `pnpm trees` (need Blender)');
  assert.equal(docs.get('trees'), 'Rebuild the aircraft or tree models — `pnpm models`, `pnpm trees` (need Blender)');
});

test('classifyScript marks ship/bootstrap/dev as non-runnable and check as runnable with args', () => {
  const docs = new Map([['check', 'Know if everything holds — `pnpm check` (--full adds build)']]);
  const check = classifyScript('check', 'node scripts/check.mjs', docs, {
    summary: 'Runs type-checks and unit tests.',
    category: 'quality',
    supportsArgs: true,
    params: [{ name: '--full', description: 'Run full build and smoke test.' }],
  });
  assert.equal(check.runnable, true);
  assert.equal(check.supportsArgs, true);
  assert.equal(check.category, 'quality');
  assert.equal(check.description, 'Runs type-checks and unit tests.');
  assert.equal(check.params?.length, 1);

  const ship = classifyScript('ship', 'node scripts/ship.mjs', docs);
  assert.equal(ship.runnable, false);
  assert.equal(ship.reason, 'gitPush');

  const dev = classifyScript('dev', 'pnpm --parallel dev', docs);
  assert.equal(dev.runnable, false);
  assert.equal(dev.reason, 'longRunningServer');
});

test('root dev-console.json documents every script and includes params for shot/bench/ship', () => {
  const manifest = loadManifest(repoRoot);
  assert.ok(manifest, 'root dev-console.json should exist');

  const scripts = discoverScripts(repoRoot);
  for (const s of scripts) {
    assert.ok(manifest.scripts?.[s.name], `root dev-console.json should document script "${s.name}"`);
  }

  const shot = scripts.find((s) => s.name === 'shot');
  assert.ok(shot?.params?.some((p) => p.name === '--at x,z'));
  assert.ok((shot?.examples?.length ?? 0) > 0);

  const ship = scripts.find((s) => s.name === 'ship');
  assert.equal(ship?.runnable, false);
  assert.ok(ship?.reasonText);
  assert.ok(ship?.params?.some((p) => p.name === '--full'));
});

test('discoverServices finds dev, preview, api, and other apps/tools in f-light-simulator', () => {
  const services = discoverServices({
    id: 'primary',
    name: 'f-light-simulator',
    path: repoRoot,
    builtIn: true,
  });

  const ids = services.map((s) => s.id);
  assert.ok(ids.includes('dev'));
  assert.ok(ids.includes('preview'));
  assert.ok(ids.includes('api'));
  assert.ok(ids.includes('tool:controller'));
  assert.ok(ids.includes('tool:race-track-builder'));
  assert.ok(ids.includes('tool:geodata'));
  assert.ok(!ids.includes('tool:console'), 'console should not list itself as a child tool');

  const controller = services.find((s) => s.id === 'tool:controller');
  assert.equal(controller?.port, 5181);
  const track = services.find((s) => s.id === 'tool:race-track-builder');
  assert.equal(track?.port, 5180);
  const geodata = services.find((s) => s.id === 'tool:geodata');
  assert.equal(geodata?.port, 8790);
});

test('discoverScripts reads root package.json and documents scripts', () => {
  const scripts = discoverScripts(repoRoot);
  assert.ok(scripts.length > 10);
  const check = scripts.find((s) => s.name === 'check');
  assert.ok(check);
  assert.ok(check.description.length > 5);
});

test('discoverServices handles generic external Node projects', () => {
  const dir = mkdtempSync(join(tmpdir(), 'console-ext-'));
  try {
    mkdirSync(dir, { recursive: true });
    writeFileSync(
      join(dir, 'package.json'),
      JSON.stringify({ name: 'side-project', scripts: { dev: 'vite', test: 'node --test' } }),
    );
    const services = discoverServices({ id: 'ext', name: 'side-project', path: dir });
    assert.equal(services.length, 1);
    assert.equal(services[0].id, 'dev');
    assert.equal(services[0].command, 'npm run dev');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('stripAnsi and extractLocalUrl parse Vite output cleanly', () => {
  const raw = '\x1b[32m  ➜  Local:   \x1b[36mhttp://localhost:5174/\x1b[39m';
  const clean = stripAnsi(raw);
  assert.equal(extractLocalUrl(clean), 'http://localhost:5174/');
});

test('externalDiscovery parses netstat, lsof, HTML titles, and command-line hints', () => {
  const netstat = [
    'Active Connections',
    '  Proto  Local Address          Foreign Address        State           PID',
    '  TCP    0.0.0.0:5182           0.0.0.0:0              LISTENING       4242',
    '  TCP    127.0.0.1:8787         0.0.0.0:0              LISTENING       9001',
    '  TCP    127.0.0.1:5182         127.0.0.1:55555        ESTABLISHED     4242',
  ].join('\r\n');
  const winEntries = parseWindowsNetstat(netstat);
  assert.equal(winEntries.length, 2);
  assert.deepEqual(winEntries[0], { port: 5182, pid: 4242 });
  assert.deepEqual(winEntries[1], { port: 8787, pid: 9001 });

  const lsof = ['p4242', 'n*:5182', 'p9001', 'n127.0.0.1:8787'].join('\n');
  const posixEntries = parsePosixLsof(lsof);
  assert.equal(posixEntries.length, 2);
  assert.deepEqual(posixEntries[0], { port: 5182, pid: 4242 });

  assert.equal(
    extractHtmlTitle('<!doctype html><html><head><title>f-light controller manager</title></head></html>'),
    'f-light controller manager',
  );

  assert.equal(
    matchesCommandLine('node C:\\dev\\f-light\\apps\\tools\\controller\\node_modules\\vite\\bin\\vite.js', [
      'apps/tools/controller',
    ]),
    true,
  );
  assert.equal(
    matchesCommandLine('node C:\\dev\\f-light\\apps\\tools\\geodata\\src\\server.ts', [
      'apps/tools/controller',
    ]),
    false,
  );
});

test('classifyExternalOrigin distinguishes this environment from other environments/folders', () => {
  const envs = [
    { name: 'main-repo', path: 'C:\\dev\\f-light-simulator' },
    { name: 'worktree-b', path: 'C:\\dev\\f-light-worktree-b' },
  ];

  // Running from this environment
  assert.deepEqual(
    classifyExternalOrigin(
      'node C:\\dev\\f-light-simulator\\apps\\tools\\controller\\node_modules\\vite\\bin\\vite.js',
      'C:\\dev\\f-light-simulator',
      envs,
    ),
    { origin: 'thisEnv' },
  );

  // Running from another registered environment
  assert.deepEqual(
    classifyExternalOrigin(
      'node C:\\dev\\f-light-worktree-b\\apps\\tools\\controller\\node_modules\\vite\\bin\\vite.js',
      'C:\\dev\\f-light-simulator',
      envs,
    ),
    { origin: 'otherEnv', otherEnvName: 'worktree-b', otherPath: 'C:\\dev\\f-light-worktree-b' },
  );

  // Running from an unregistered different folder
  const unregistered = classifyExternalOrigin(
    'node C:\\dev\\some-other-copy\\apps\\tools\\controller\\node_modules\\vite\\bin\\vite.js',
    'C:\\dev\\f-light-simulator',
    envs,
  );
  assert.equal(unregistered.origin, 'otherEnv');
  assert.equal(unregistered.otherPath, 'c:/dev/some-other-copy');

  // Missing command line -> unknown
  assert.deepEqual(classifyExternalOrigin(undefined, 'C:\\dev\\f-light-simulator', envs), {
    origin: 'unknown',
  });
});
