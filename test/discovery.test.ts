import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import {
  classifyScript,
  dashboardTitle,
  discoverScripts,
  discoverServices,
  loadManifest,
  parseToolsDoc,
} from '../server/discovery.ts';
import {
  classifyExternalOrigin,
  extractHtmlTitle,
  matchesCommandLine,
  parseLinuxSs,
  parsePosixLsof,
  parseWindowsNetstat,
} from '../server/externalDiscovery.ts';
import { extractLocalUrl, stripAnsi } from '../server/processManager.ts';

/** Writes a throwaway project: each key is a path relative to the project, each value its text. */
function makeProject(files: Record<string, string>): { dir: string; cleanup: () => void } {
  const dir = mkdtempSync(join(tmpdir(), 'dashboard-project-'));
  for (const [rel, text] of Object.entries(files)) {
    const abs = join(dir, rel);
    mkdirSync(dirname(abs), { recursive: true });
    writeFileSync(abs, text);
  }
  return { dir, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

test('parseToolsDoc extracts script descriptions from markdown tables', () => {
  const md = [
    '| I want to | Run |',
    '|---|---|',
    '| Play it while developing | `pnpm dev` |',
    '| Know if everything still holds | `pnpm check` (under a minute) |',
    '| Rebuild the models | `pnpm models`, `pnpm trees` (need Blender) |',
  ].join('\n');

  const docs = parseToolsDoc(md);
  assert.equal(docs.get('dev'), 'Play it while developing');
  assert.equal(docs.get('check'), 'Know if everything still holds — `pnpm check` (under a minute)');
  assert.equal(docs.get('models'), 'Rebuild the models — `pnpm models`, `pnpm trees` (need Blender)');
  assert.equal(docs.get('trees'), 'Rebuild the models — `pnpm models`, `pnpm trees` (need Blender)');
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

test('discoverScripts reads only the commandDocs file that dev-dashboard.json names', () => {
  const docs = '| I want to | Run |\n|---|---|\n| Rebuild the models | `pnpm models` |\n';
  const withDocs = makeProject({
    'package.json': JSON.stringify({ name: 'docs-app', scripts: { models: 'node build.mjs' } }),
    'dev-dashboard.json': JSON.stringify({ commandDocs: 'docs/COMMANDS.md' }),
    'docs/COMMANDS.md': docs,
  });
  try {
    const [models] = discoverScripts(withDocs.dir);
    assert.equal(models.description, 'Rebuild the models');
  } finally {
    withDocs.cleanup();
  }

  const withoutDocs = makeProject({
    'package.json': JSON.stringify({ name: 'docs-app', scripts: { models: 'node build.mjs' } }),
    'docs/COMMANDS.md': docs,
  });
  try {
    const [models] = discoverScripts(withoutDocs.dir);
    assert.notEqual(models.description, 'Rebuild the models', 'docs/ is not read unless the manifest names it');
    assert.equal(models.description, 'Runs build.mjs with Node.js.', 'the command itself describes the script');
  } finally {
    withoutDocs.cleanup();
  }
});

test('discoverServices lists tool apps only from the toolsDirs named in dev-dashboard.json', () => {
  const project = makeProject({
    'package.json': JSON.stringify({ name: 'my-app', scripts: { dev: 'vite' } }),
    'dev-dashboard.json': JSON.stringify({ toolsDirs: ['tools'] }),
    'tools/alpha/package.json': JSON.stringify({ name: 'alpha-tool', scripts: { dev: 'vite' } }),
    'tools/alpha/vite.config.ts': 'export default { server: { port: 5181 } };',
    'tools/alpha/index.html': '<title>Alpha tool</title>',
    'tools/beta/package.json': JSON.stringify({ name: 'beta-lib', scripts: { build: 'tsc' } }),
    'apps/tools/gamma/package.json': JSON.stringify({ name: 'gamma', scripts: { dev: 'vite' } }),
  });
  try {
    const ids = discoverServices({ id: 'primary', name: 'my-app', path: project.dir, builtIn: true })
      .map((s) => s.id);
    assert.ok(ids.includes('dev'));
    assert.ok(ids.includes('tool:alpha'));
    assert.ok(!ids.includes('tool:beta'), 'a folder with no dev script is not a tool app');
    assert.ok(!ids.includes('tool:gamma'), 'apps/tools is scanned only when the manifest names it');

    const alpha = discoverServices({ id: 'primary', name: 'my-app', path: project.dir })
      .find((s) => s.id === 'tool:alpha');
    assert.equal(alpha?.port, 5181);
    assert.equal(alpha?.titleHint, 'Alpha tool');
  } finally {
    project.cleanup();
  }
});

test('discoverServices uses the services in dev-dashboard.json as given', () => {
  const project = makeProject({
    'package.json': JSON.stringify({ name: 'my-app', scripts: { dev: 'vite' } }),
    'dev-dashboard.json': JSON.stringify({
      services: [{ id: 'api', name: 'API', description: 'Local API', command: 'node api.js', port: 8787 }],
    }),
  });
  try {
    const services = discoverServices({ id: 'primary', name: 'my-app', path: project.dir });
    assert.deepEqual(services.map((s) => s.id), ['api']);
    assert.equal(services[0].kind, 'dev');
    assert.equal(services[0].healthUrl, undefined);
  } finally {
    project.cleanup();
  }
});

test('loadManifest returns undefined for a project without dev-dashboard.json', () => {
  const project = makeProject({ 'package.json': '{}' });
  try {
    assert.equal(loadManifest(project.dir), undefined);
  } finally {
    project.cleanup();
  }
});

test('discoverServices handles generic external Node projects', () => {
  const project = makeProject({
    'package.json': JSON.stringify({ name: 'side-project', scripts: { dev: 'vite', test: 'node --test' } }),
  });
  try {
    const services = discoverServices({ id: 'ext', name: 'side-project', path: project.dir });
    assert.equal(services.length, 1);
    assert.equal(services[0].id, 'dev');
    assert.equal(services[0].command, 'npm run dev');
  } finally {
    project.cleanup();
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
    extractHtmlTitle('<!doctype html><html><head><title>Alpha tool</title></head></html>'),
    'Alpha tool',
  );

  assert.equal(
    matchesCommandLine('node C:\\dev\\main-app\\tools\\alpha\\node_modules\\vite\\bin\\vite.js', ['tools/alpha']),
    true,
  );
  assert.equal(
    matchesCommandLine('node C:\\dev\\main-app\\tools\\beta\\src\\server.ts', ['tools/alpha']),
    false,
  );
});

test('classifyExternalOrigin distinguishes this environment from other environments/folders', () => {
  const envs = [
    { name: 'main-repo', path: 'C:\\dev\\main-app' },
    { name: 'worktree-b', path: 'C:\\dev\\main-app-worktree-b' },
  ];

  // Running from this environment
  assert.deepEqual(
    classifyExternalOrigin(
      'node C:\\dev\\main-app\\tools\\alpha\\node_modules\\vite\\bin\\vite.js',
      'C:\\dev\\main-app',
      envs,
    ),
    { origin: 'thisEnv' },
  );

  // Running from another registered environment
  assert.deepEqual(
    classifyExternalOrigin(
      'node C:\\dev\\main-app-worktree-b\\tools\\alpha\\node_modules\\vite\\bin\\vite.js',
      'C:\\dev\\main-app',
      envs,
    ),
    { origin: 'otherEnv', otherEnvName: 'worktree-b', otherPath: 'C:\\dev\\main-app-worktree-b' },
  );

  // Running from an unregistered different folder
  const unregistered = classifyExternalOrigin(
    'node C:\\dev\\some-other-copy\\node_modules\\vite\\bin\\vite.js',
    'C:\\dev\\main-app',
    envs,
  );
  assert.equal(unregistered.origin, 'otherEnv');
  assert.equal(unregistered.otherPath, 'c:/dev/some-other-copy');

  // Missing command line -> unknown
  assert.deepEqual(classifyExternalOrigin(undefined, 'C:\\dev\\main-app', envs), {
    origin: 'unknown',
  });
});

test('dashboardTitle: other projects get "<name> - Dev Dashboard", the dashboard\'s own folder gets "Dev Dashboard"', () => {
  const shop = makeProject({ 'package.json': JSON.stringify({ name: '@acme/shop' }) });
  const self = makeProject({ 'package.json': JSON.stringify({ name: 'web-dev-dashboard' }) });
  const bare = makeProject({});
  try {
    assert.equal(dashboardTitle(shop.dir), '@acme/shop - Dev Dashboard');
    assert.equal(dashboardTitle(self.dir, { root: self.dir, port: 5190 }), 'Dev Dashboard');
    // No package.json name: the folder name is the project name.
    assert.equal(dashboardTitle(bare.dir), `${bare.dir.split(/[\\/]/).pop()} - Dev Dashboard`);
  } finally {
    shop.cleanup();
    self.cleanup();
    bare.cleanup();
  }
});

test('dashboardTitle: a title in dev-dashboard.json replaces the default, trimmed and capped at 120 characters', () => {
  const custom = makeProject({
    'package.json': JSON.stringify({ name: 'shop' }),
    'dev-dashboard.json': JSON.stringify({ title: '  Shop admin  ' }),
  });
  const long = makeProject({
    'dev-dashboard.json': JSON.stringify({ title: 'x'.repeat(200) }),
  });
  const notText = makeProject({
    'package.json': JSON.stringify({ name: 'shop' }),
    'dev-dashboard.json': JSON.stringify({ title: 42 }),
  });
  try {
    assert.equal(dashboardTitle(custom.dir, { root: custom.dir, port: 5190 }), 'Shop admin');
    assert.equal(dashboardTitle(long.dir).length, 120);
    // A non-text title is ignored, so the default applies.
    assert.equal(dashboardTitle(notText.dir), 'shop - Dev Dashboard');
  } finally {
    custom.cleanup();
    long.cleanup();
    notText.cleanup();
  }
});

test('parseLinuxSs reads listening ports and pids from ss output, and skips what it cannot attribute', () => {
  const ss = [
    'LISTEN 0 4096 127.0.0.1:5190 0.0.0.0:* users:(("node",pid=1234,fd=19))',
    'LISTEN 0 511 *:8787 *:* users:(("node",pid=9001,fd=22),("node",pid=9002,fd=22))',
    'LISTEN 0 4096 [::1]:5300 [::]:* users:(("vite",pid=777,fd=5))',
    // A system service on a low port, and a socket of another user (no users: column): both skipped.
    'LISTEN 0 4096 127.0.0.53%lo:53 0.0.0.0:* users:(("systemd-resolve",pid=300,fd=14))',
    'LISTEN 0 128 0.0.0.0:3000 0.0.0.0:*',
  ].join('\n');
  assert.deepEqual(parseLinuxSs(ss), [
    { port: 5190, pid: 1234 },
    { port: 8787, pid: 9001 },
    { port: 5300, pid: 777 },
  ]);
  assert.deepEqual(parseLinuxSs(''), []);
});
