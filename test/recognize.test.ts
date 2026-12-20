import assert from 'node:assert/strict';
import test from 'node:test';
import { recognizeCommand } from '../server/recognize.ts';
import { classifyScript } from '../server/discovery.ts';

test('dev servers are recognized as long-running, builds as one-shot tasks', () => {
  const dev = recognizeCommand('vite');
  assert.equal(dev?.tool, 'vite');
  assert.equal(dev?.skip, 'longRunningServer');
  assert.equal(dev?.category, 'app');

  const build = recognizeCommand('vite build');
  assert.equal(build?.summary, 'Builds the app for production with Vite');
  assert.equal(build?.skip, undefined);
  assert.equal(build?.acceptsArgs, true);

  assert.equal(recognizeCommand('vite preview')?.skip, 'longRunningServer');
  assert.equal(recognizeCommand('vite --host')?.skip, 'longRunningServer', 'flags do not change the first word');
  assert.equal(recognizeCommand('esbuild src/index.ts --bundle --watch')?.skip, 'longRunningServer');
  assert.equal(recognizeCommand('esbuild src/index.ts --bundle')?.skip, undefined);
});

test('wrappers and package-manager exec are looked through', () => {
  assert.equal(recognizeCommand('cross-env NODE_ENV=production vite build')?.tool, 'vite');
  assert.equal(recognizeCommand('NODE_ENV=test vitest run')?.tool, 'vitest');
  assert.equal(recognizeCommand('pnpm exec vite build')?.tool, 'vite');
  assert.equal(recognizeCommand('npx --yes eslint . --fix')?.summary, 'Lints the code with ESLint and fixes what it can');
  assert.equal(recognizeCommand('dotenv -e .env -- vite build')?.tool, 'vite');
});

test('a chain is described step by step, and the first step names the tool', () => {
  const check = recognizeCommand('vue-tsc --noEmit && tsc --noEmit -p tsconfig.node.json');
  assert.equal(check?.tool, 'vue-tsc');
  assert.equal(check?.category, 'quality');
  assert.equal(
    check?.summary,
    'Type-checks Vue and TypeScript sources, then type-checks TypeScript without writing files',
  );
});

test('publishing and pushing are recognized so the dashboard never runs them', () => {
  const push = recognizeCommand('git push origin main');
  assert.equal(push?.skip, 'gitPush');
  assert.equal(push?.category, 'release');

  const publish = recognizeCommand('npm publish');
  assert.equal(publish?.skip, 'publish');
  assert.equal(publish?.category, 'release');

  // A chain that publishes is held back even when its first step is a build.
  assert.equal(recognizeCommand('pnpm build && git push')?.skip, 'gitPush');

  assert.equal(recognizeCommand('vercel')?.skip, 'publish');
  assert.equal(recognizeCommand('vercel build')?.skip, undefined, 'a local build of the Vercel output');
});

test('node runs a file: the file name decides between a server, a check and a plain script', () => {
  const serve = recognizeCommand('node server/standalone.ts');
  assert.equal(serve?.skip, 'longRunningServer');
  assert.equal(serve?.summary, 'Runs the server in server/standalone.ts');

  const tests = recognizeCommand('node --test test/*.test.ts');
  assert.equal(tests?.category, 'quality');
  assert.equal(tests?.skip, undefined);

  assert.equal(recognizeCommand('node scripts/ship.mjs')?.summary, 'Runs scripts/ship.mjs with Node.js');
  assert.equal(recognizeCommand('node scripts/server-smoke.mjs')?.skip, undefined, 'a smoke test is not a server');
  assert.equal(recognizeCommand('tsx watch src/index.ts')?.skip, 'longRunningServer');
});

test('interactive commands are recognized so they are left to the terminal', () => {
  assert.equal(recognizeCommand('prisma migrate dev')?.skip, 'interactive');
  assert.equal(recognizeCommand('prisma migrate deploy')?.skip, undefined);
  assert.equal(recognizeCommand('prisma migrate deploy')?.category, 'data');
});

test('categories come from the tool when the command is known', () => {
  assert.equal(recognizeCommand('tsc --noEmit')?.category, 'quality');
  assert.equal(recognizeCommand('tsc -p tsconfig.json')?.category, 'app');
  assert.equal(recognizeCommand('tailwindcss -i in.css -o out.css')?.category, 'assets');
  assert.equal(recognizeCommand('tailwindcss -i in.css -o out.css --watch')?.skip, 'longRunningServer');
  assert.equal(recognizeCommand('lighthouse http://localhost:3000')?.category, 'perf');
  assert.equal(recognizeCommand('rimraf dist')?.category, 'other');
});

test('commands that only delegate or run unknown programs are not recognized', () => {
  assert.equal(recognizeCommand('pnpm dev'), undefined);
  assert.equal(recognizeCommand('pnpm --parallel dev'), undefined);
  assert.equal(recognizeCommand('echo done'), undefined);
  assert.equal(recognizeCommand('./scripts/custom-tool --flag'), undefined);
  // Names that exist on Object.prototype must not match a rule.
  assert.equal(recognizeCommand('constructor'), undefined);
  assert.equal(recognizeCommand('toString'), undefined);
});

test('a script with no manifest entry gets its description and runnable state from the command', () => {
  const build = classifyScript('build:app', 'vite build', new Map());
  assert.equal(build.description, 'Builds the app for production with Vite.');
  assert.equal(build.tool, 'vite');
  assert.equal(build.category, 'app');
  assert.equal(build.runnable, true);
  assert.equal(build.supportsArgs, true);

  const serve = classifyScript('serve', 'node server/standalone.ts', new Map());
  assert.equal(serve.runnable, false);
  assert.equal(serve.reason, 'longRunningServer');

  const publish = classifyScript('publish-npm', 'npm publish', new Map());
  assert.equal(publish.runnable, false);
  assert.equal(publish.reason, 'publish');

  // The name says release, the command says npm publish: the command's reason is the accurate one.
  const release = classifyScript('release', 'npm publish', new Map());
  assert.equal(release.reason, 'publish');
  assert.equal(release.category, 'release');

  // Without a recognized command, the name rule decides.
  const ship = classifyScript('ship', 'node scripts/ship.mjs', new Map());
  assert.equal(ship.reason, 'gitPush');

  const unknown = classifyScript('models', 'node build.mjs', new Map());
  assert.equal(unknown.description, 'Runs build.mjs with Node.js.');
  assert.equal(unknown.tool, 'node');
});
