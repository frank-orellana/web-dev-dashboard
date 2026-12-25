import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';
import { spawn } from 'node:child_process';
import { FIXTURE_PORT, OTHER_DIR, PROJECT_DIR } from './paths.ts';

const tab = (page: Page, name: RegExp) => page.getByRole('navigation').getByRole('button', { name });

test.beforeEach(async ({ page }) => {
  await page.goto('/');
  // The live event stream is connected once the page has its first state.
  await expect(page.getByText('Live', { exact: true })).toBeVisible();
});

test('shows the project the dashboard manages', async ({ page }) => {
  await expect(page).toHaveTitle('e2e-project - Dev Dashboard');
  await expect(page.getByRole('heading', { name: 'Apps & Services' })).toBeVisible();
  await expect(page.getByText('e2e-project').first()).toBeVisible();
  await expect(page.locator('article.card', { hasText: 'E2E API' })).toBeVisible();
});

test('starts and stops a service, and the server really answers', async ({ page, request }) => {
  const card = page.locator('article.card', { hasText: 'E2E API' });
  await expect(card.getByText('Stopped', { exact: true })).toBeVisible();

  await card.getByRole('button', { name: 'Start', exact: true }).click();
  await expect(card.getByText('Running', { exact: true })).toBeVisible({ timeout: 30_000 });
  await expect(card.getByText(/HTTP 200/)).toBeVisible();
  const answer = await request.get(`http://127.0.0.1:${FIXTURE_PORT}`);
  expect(answer.ok()).toBe(true);

  await card.getByRole('button', { name: 'Stop', exact: true }).click();
  await expect(card.getByText('Stopped', { exact: true })).toBeVisible({ timeout: 30_000 });
});

test('shows the logs of a started service', async ({ page }) => {
  const card = page.locator('article.card', { hasText: 'E2E API' });
  await card.getByRole('button', { name: 'Start', exact: true }).click();
  await expect(card.getByText('Running', { exact: true })).toBeVisible({ timeout: 30_000 });
  try {
    await card.getByRole('button', { name: 'Logs' }).click();
    // The log keeps lines from earlier starts, so more than one line can match.
    await expect(page.locator('.log-drawer').getByText('fixture-api-listening').first()).toBeVisible();
    await page.getByRole('button', { name: 'Close' }).click();
  } finally {
    await card.getByRole('button', { name: 'Stop', exact: true }).click();
    await expect(card.getByText('Stopped', { exact: true })).toBeVisible({ timeout: 30_000 });
  }
});

test('finds a server started outside the dashboard, and stops it from the page', async ({ page }) => {
  // Started from a terminal, as a developer would: the dashboard did not start it. It finds it by its port.
  const outside = spawn(process.execPath, ['server.js'], { cwd: PROJECT_DIR, stdio: 'ignore', windowsHide: true });
  try {
    const card = page.locator('article.card', { hasText: 'E2E API' });
    await expect(async () => {
      await page.getByRole('button', { name: 'Refresh health' }).click();
      await expect(card.getByText('Running (outside dashboard)')).toBeVisible({ timeout: 2000 });
    }).toPass({ timeout: 20_000 });

    await card.getByRole('button', { name: 'Stop', exact: true }).click();
    await expect(card.getByText('Stopped', { exact: true })).toBeVisible({ timeout: 20_000 });
  } finally {
    outside.kill();
  }
});

test('runs a script and shows its output, and reports a failing one', async ({ page }) => {
  await tab(page, /^Commands/).click();
  const hello = page.locator('.cmd-row', { hasText: 'hello' }).first();
  await hello.getByRole('button', { name: 'Run', exact: true }).click();
  await expect(hello.getByText(/^Passed/)).toBeVisible({ timeout: 30_000 });
  await hello.getByRole('button', { name: 'Output' }).click();
  await expect(page.locator('.log-drawer').getByText('hello-from-e2e', { exact: true })).toBeVisible();
  await page.getByRole('button', { name: 'Close' }).click();

  const boom = page.locator('.cmd-row', { hasText: 'boom' }).first();
  await boom.getByRole('button', { name: 'Run', exact: true }).click();
  await expect(boom.getByText(/^Failed \(3/)).toBeVisible({ timeout: 30_000 });
});

test('filters the commands', async ({ page }) => {
  await tab(page, /^Commands/).click();
  await page.getByPlaceholder('Filter commands or descriptions…').fill('hello');
  await expect(page.locator('.cmd-row', { hasText: 'hello' })).toBeVisible();
  await expect(page.locator('.cmd-row', { hasText: 'boom' })).toHaveCount(0);
  await page.getByPlaceholder('Filter commands or descriptions…').fill('nothing-matches-this');
  await expect(page.getByText('No package.json scripts match this filter.')).toBeVisible();
});

test('registers another environment, switches to it, and removes it', async ({ page }) => {
  await tab(page, /^Environments/).click();
  await page.getByLabel('Folder path on this computer').fill(OTHER_DIR);
  await page.getByRole('button', { name: 'Register Environment' }).click();
  await expect(page.getByText('Registered "other-project".')).toBeVisible();

  const other = page.locator('article.card', { hasText: 'other-project' });
  await other.getByRole('button', { name: 'Open in Dashboard' }).click();
  await expect(page.getByRole('heading', { name: 'Apps & Services' })).toBeVisible();
  await expect(page.locator('.pill.accent', { hasText: 'other-project' })).toBeVisible();

  await tab(page, /^Environments/).click();
  page.once('dialog', (dialog) => void dialog.accept());
  await page.locator('article.card', { hasText: 'other-project' }).getByRole('button', { name: 'Remove' }).click();
  await expect(page.locator('article.card', { hasText: 'other-project' })).toHaveCount(0);
});

test('the Devices tab explains that pairing needs network access', async ({ page }) => {
  await tab(page, /^Devices/).click();
  await expect(page.getByRole('heading', { name: 'Trusted Devices & LAN Access' })).toBeVisible();
  await expect(page.getByText('This PC only')).toBeVisible();
  // The dashboard listens on this PC only, so there is no other device to pair yet.
  await expect(page.getByText('To pair another device, turn on network access above, save, and restart the dashboard.')).toBeVisible();
  await expect(page.getByRole('button', { name: 'Generate Pairing Code' })).toHaveCount(0);
});

test('saving network access asks for a restart and does not change what is running', async ({ page }) => {
  await tab(page, /^Devices/).click();
  await page.getByLabel('Allow devices on the network').setChecked(true);
  await page.getByRole('button', { name: 'Save settings' }).click();
  await expect(page.getByText('Network settings saved.')).toBeVisible();
  await expect(page.getByText('Restart the dashboard to apply these settings.')).toBeVisible();
  // Pairing says why it is not offered yet.
  await expect(page.getByText('Network access is saved but not running yet.')).toBeVisible();
  // Still this PC only until the restart: the saved setting is for the next start.
  await expect(page.getByText('This PC only')).toBeVisible();
});

test('switches the interface language between English and Spanish', async ({ page }) => {
  await expect(tab(page, /^Apps & Health/)).toBeVisible();
  await page.getByRole('button', { name: 'EN', exact: true }).click();
  await expect(tab(page, /^Apps y Salud/)).toBeVisible();
  await expect(tab(page, /^Comandos/)).toBeVisible();
  await expect(page.locator('html')).toHaveAttribute('lang', 'es');

  await page.getByRole('button', { name: 'ES', exact: true }).click();
  await expect(tab(page, /^Apps & Health/)).toBeVisible();
  await expect(page.locator('html')).toHaveAttribute('lang', 'en');
});

test('an untrusted request is refused by the API the page uses', async ({ request }) => {
  // A cross-site POST, as a page on another website would send it, is refused before it does anything.
  const refused = await request.post('/dashboard-api/environments', {
    headers: { Origin: 'https://example.com', 'Content-Type': 'text/plain' },
    data: JSON.stringify({ path: OTHER_DIR }),
  });
  expect(refused.status()).toBe(403);
});

test('pins a command to the top and collapses descriptions, and both are remembered', async ({ page }) => {
  await tab(page, /^Commands/).click();
  const names = page.locator('.cmd-row .cmd-name');
  const last = (await names.allInnerTexts()).at(-1) as string;
  await page.getByRole('button', { name: `Keep ${last} at the top` }).click();
  await expect(names.first()).toHaveText(last);
  await page.getByRole('button', { name: 'Collapse all' }).click();
  await expect(page.locator('.cmd-row .cmd-code')).toHaveCount(0);

  await page.reload();
  await tab(page, /^Commands/).click();
  await expect(names.first()).toHaveText(last);
  await expect(page.locator('.cmd-row .cmd-code')).toHaveCount(0);
  await page.getByRole('button', { name: `Show or hide the description of ${last}` }).click();
  await expect(page.locator('.cmd-row .cmd-code')).toHaveCount(1);
});

test('favorites are shared with another browser, and addresses follow the page', async ({ page, browser }) => {
  await tab(page, /^Commands/).click();
  await expect(page).toHaveURL(/\/commands$/);
  await page.getByRole('button', { name: 'Keep hello at the top' }).click();
  await expect(page.getByRole('heading', { name: 'Favorites' })).toBeVisible();

  // A second browser, with nothing stored of its own.
  const other = await browser.newContext();
  const second = await other.newPage();
  await second.goto(page.url());
  await expect(second.getByRole('heading', { name: 'Favorites' })).toBeVisible();
  await expect(second.getByRole('button', { name: 'Keep hello at the top' })).toHaveAttribute('aria-pressed', 'true');
  await page.getByRole('button', { name: 'Keep hello at the top' }).click();
  await expect(second.getByRole('button', { name: 'Keep hello at the top' })).toHaveAttribute('aria-pressed', 'false');
  await other.close();

  await tab(page, /^Devices/).click();
  await page.reload();
  await expect(page.getByRole('heading', { name: 'Trusted Devices & LAN Access' })).toBeVisible();
  await page.goBack();
  await expect(page).toHaveURL(/\/commands$/);
  await expect(page.locator('.cmd-row').first()).toBeVisible();
  await page.goForward();
  await expect(page.getByRole('heading', { name: 'Trusted Devices & LAN Access' })).toBeVisible();
});

test('on a phone the command text keeps the width of the card and nothing scrolls sideways', async ({ page }) => {
  await page.setViewportSize({ width: 360, height: 740 });
  await tab(page, /^Commands/).click();
  const row = page.locator('.cmd-row', { hasText: 'hello' }).first();
  const rowBox = await row.boundingBox();
  const textBox = await row.locator('.cmd-info').boundingBox();
  expect(textBox?.width).toBeGreaterThan((rowBox?.width ?? 0) - 40);
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(360);
  for (const name of [/^Apps & Health/, /^Devices/]) await expect(tab(page, name)).toBeInViewport({ ratio: 1 });
});

test('renames an environment, and the page has its icons', async ({ page, request }) => {
  await tab(page, /^Environments/).click();
  const card = page.locator('article.card').first();
  const before = await card.getByRole('heading').innerText();
  for (const name of ['Renamed here', before]) {
    await card.getByRole('button', { name: 'Edit' }).click();
    await card.getByLabel('Display name').fill(name);
    await card.getByRole('button', { name: 'Save' }).click();
    await expect(card.getByRole('heading')).toHaveText(name);
  }

  for (const [path, type] of [['/favicon.svg', 'image/svg+xml'], ['/site.webmanifest', 'application/manifest+json']]) {
    const response = await request.get(path);
    expect(response.headers()['content-type']).toContain(type);
  }
});

test('a browser on another address can open a tool at localhost', async ({ page, baseURL }) => {
  // The dashboard is only reachable on loopback here, so the other address is one the browser maps to it.
  const port = new URL(baseURL as string).port;
  await page.route('http://pc.example/**', async (route) => {
    const url = route.request().url().replace('http://pc.example', `http://127.0.0.1:${port}`);
    await route.fulfill({ response: await route.fetch({ url }) });
  });
  // The live stream never ends, so it cannot be passed through; the page works from its first state without it.
  await page.route('http://pc.example/dashboard-api/events**', (route) => route.abort());
  await page.goto('http://pc.example/');
  const card = page.locator('article.card', { hasText: 'E2E API' });
  await expect(card.getByRole('combobox')).toBeHidden();
  await card.getByText('Advanced options').click();
  await expect(card.getByText(/pc\.example:\d+/)).toBeVisible();
  await card.getByRole('combobox').selectOption('localhost');
  await expect(card.getByText(/localhost:\d+|127\.0\.0\.1:\d+/)).toBeVisible();
});

test('a command parameter is picked with a checkbox and reaches the command', async ({ page }) => {
  await tab(page, /^Commands/).click();
  const row = page.locator('.cmd-row', { hasText: 'hello' }).first();
  await row.getByRole('button', { name: /Parameters|Options/ }).click();
  await row.getByRole('checkbox', { name: '--shout' }).check();
  await expect(row.locator('.cmd-preview')).toContainText('npm run hello -- --shout');
  // Remembered by this browser.
  await page.reload();
  await expect(row.locator('.cmd-preview')).toContainText('npm run hello -- --shout');
  await row.getByRole('button', { name: 'Run', exact: true }).click();
  await expect(page.locator('.log-body')).toContainText('--shout');
});
