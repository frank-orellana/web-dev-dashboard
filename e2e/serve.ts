// Starts the dashboard for the browser tests, on throwaway data. Run by Playwright's webServer.
// It never reads or writes ~/.web-dev-dashboard: the stores are pointed at a temp folder first.
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DASHBOARD_PORT, DATA_DIR, FIXTURE_PORT, OTHER_DIR, PROJECT_DIR, STORES_DIR } from './paths.ts';

rmSync(DATA_DIR, { recursive: true, force: true });
mkdirSync(PROJECT_DIR, { recursive: true });
mkdirSync(OTHER_DIR, { recursive: true });
mkdirSync(STORES_DIR, { recursive: true });

// The project the dashboard manages: two scripts and one server it can start and stop.
writeFileSync(
  join(PROJECT_DIR, 'package.json'),
  JSON.stringify({
    name: 'e2e-project',
    scripts: {
      hello: 'node -e "console.log(\'hello-from-e2e\')"',
      boom: 'node -e "process.exit(3)"',
    },
  }),
);
writeFileSync(
  join(PROJECT_DIR, 'server.js'),
  `require('node:http')
  .createServer((req, res) => {
    res.setHeader('content-type', 'text/html');
    res.end('<title>E2E API</title>ok');
  })
  .listen(${FIXTURE_PORT}, '127.0.0.1', () => console.log('fixture-api-listening'));
`,
);
writeFileSync(
  join(PROJECT_DIR, 'dev-dashboard.json'),
  JSON.stringify({
    scripts: { hello: { summary: 'Says hello.', params: [{ name: '--shout', description: 'Loudly.' }] } },
    services: [
      {
        id: 'e2e-api',
        kind: 'custom',
        name: 'E2E API',
        description: 'A small server for the browser tests.',
        command: 'node server.js',
        url: `http://127.0.0.1:${FIXTURE_PORT}`,
        healthUrl: `http://127.0.0.1:${FIXTURE_PORT}`,
        port: FIXTURE_PORT,
      },
    ],
  }),
);
// A second folder, for registering another environment from the page.
writeFileSync(join(OTHER_DIR, 'package.json'), JSON.stringify({ name: 'other-project' }));

process.env.DASHBOARD_ROOT = PROJECT_DIR;
process.env.DASHBOARD_PORT = String(DASHBOARD_PORT);
// No DASHBOARD_HOST: the empty access file below means this PC only, and the Devices tab stays editable.
delete process.env.DASHBOARD_HOST;
process.env.DASHBOARD_ENVIRONMENTS = join(STORES_DIR, 'environments.json');
process.env.DASHBOARD_DEVICES = join(STORES_DIR, 'devices.json');
process.env.DASHBOARD_ACCESS = join(STORES_DIR, 'access.json');

await import('../server/standalone.ts');
