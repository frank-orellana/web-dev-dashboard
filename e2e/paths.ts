// Shared by the browser tests (Playwright) and by serve.ts (run by Node). Unusual ports, so a dashboard
// you have open on 5190 is never touched.
import { tmpdir } from 'node:os';
import { join } from 'node:path';

export const DASHBOARD_PORT = 48391;
/** The port of the small server that the fixture project declares as a service. */
export const FIXTURE_PORT = 48392;
export const BASE_URL = `http://127.0.0.1:${DASHBOARD_PORT}`;

/** Everything a test run creates lives here: the fixture folders and the stores. It is recreated on each run. */
export const DATA_DIR = join(tmpdir(), 'web-dev-dashboard-e2e');
export const PROJECT_DIR = join(DATA_DIR, 'project');
export const OTHER_DIR = join(DATA_DIR, 'other');
export const STORES_DIR = join(DATA_DIR, 'stores');
