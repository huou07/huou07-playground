import { test, expect } from '@playwright/test';

// The point of the worker is bytes: a phone on its own 4G should reload the
// interface with no network at all, and a deploy should still reach it. These
// tests drive the real server and the real registration, so a broken manifest
// or an uncached shell file fails here instead of on the owner's phone.

const fixtures = {
  '/api/owner/session': { authenticated: true, username: 'fixture-owner', csrf: 'fixture-csrf' },
  '/api/metrics': {
    supported: true, sampled_at: 1700000000,
    cpu: { usage_percent: 12, logical_cores: 4 },
    memory: { total: 8589934592, used: 2147483648, available: 6442450944, percent: 25 },
    storage: { total: 107374182400, used: 21474836480, free: 85899345920, percent: 20 },
    storage_devices: [], system: { hostname: 'synthetic-guest', os: 'Debian fixture' },
  },
  '/api/apps': { available: true, total: 0, apps: [] },
  '/api/processes': { available: true, total: 0, processes: [] },
  '/api/services': { available: true, total: 0, services: [] },
  '/api/vpn': { available: false, wireguard: { state: 'Unavailable' }, tailscale: { state: 'Unavailable' } },
  '/api/private-service-ports': { ports: [] },
  '/api/nas/lan': { available: false, enabled: false, reason: 'No private LAN address' },
};

test.beforeEach(async ({ page }) => {
  // Owner data is stubbed: these contracts are about the shell and the worker,
  // not about what the collectors return.
  await page.route('**/api/**', async route => {
    const path = new URL(route.request().url()).pathname;
    await route.fulfill({ contentType: 'application/json', body: JSON.stringify(fixtures[path] ?? {}) });
  });
});

test('manifest and worker register, and the shell is cached for offline use', async ({ page, context }) => {
  await page.goto('/#/home');
  await expect(page.locator('link[rel="manifest"]')).toHaveAttribute('href', '/manifest.webmanifest');
  expect((await (await page.request.get('/manifest.webmanifest')).json()).start_url).toBe('/#/home');

  await page.evaluate(() => navigator.serviceWorker.ready);
  await expect.poll(() => page.evaluate(async () => {
    const [name] = await caches.keys();
    const cache = await caches.open(name);
    return (await cache.keys()).map(request => new URL(request.url).pathname);
  })).toEqual(expect.arrayContaining(['/', '/app.js', '/product.js', '/navigation.js', '/style.css']));

  // A second load is answered by the worker: with the network gone, the shell
  // still comes up.
  await page.reload();
  await expect.poll(() => page.evaluate(() => !!navigator.serviceWorker.controller)).toBe(true);
  await context.setOffline(true);
  await page.reload();
  await expect(page.locator('#sidebar')).toBeVisible();
  await expect(page.locator('.brand img')).toBeVisible();
  await expect(page.locator('#page-home')).toBeVisible();
  await context.setOffline(false);
});

test('the worker never caches owner data', async ({ page }) => {
  await page.goto('/#/home');
  await page.evaluate(() => navigator.serviceWorker.ready);
  await page.waitForTimeout(500);
  const paths = await page.evaluate(async () => {
    const out = [];
    for (const name of await caches.keys()) {
      const cache = await caches.open(name);
      for (const request of await cache.keys()) out.push(new URL(request.url).pathname);
    }
    return out;
  });
  expect(paths.filter(path => path.startsWith('/api/'))).toEqual([]);
});

test('the terminal payload is only fetched when its route is opened', async ({ page }) => {
  const fetched = [];
  page.on('request', request => fetched.push(new URL(request.url()).pathname));
  await page.goto('/#/home');
  await expect(page.locator('#page-home')).toBeVisible();
  await page.waitForTimeout(500);
  expect(fetched).not.toContain('/vendor/xterm/xterm.js');
  expect(fetched).not.toContain('/terminal.js');
  // A route change is what pays for it; opening the hash directly must do the
  // same, because that is how a bookmark or a manifest shortcut arrives.
  await page.evaluate(() => { location.hash = '#/ssh'; });
  await expect.poll(() => fetched.includes('/vendor/xterm/xterm.js')).toBe(true);
  await expect.poll(() => fetched.includes('/terminal.js')).toBe(true);
});

test('a rebuilt shell reloads the page once instead of leaving it half-old', async ({ page }) => {
  await page.goto('/#/home');
  await page.evaluate(() => navigator.serviceWorker.ready);
  let navigations = 0;
  page.on('framenavigated', frame => { if (frame === page.mainFrame()) navigations += 1; });
  // The worker posts this after it refetches the shell; two posts must still be
  // one reload, or a flapping deploy would keep bouncing the owner out.
  await page.evaluate(() => {
    const message = { type: 'ts-shell-updated' };
    navigator.serviceWorker.dispatchEvent(new MessageEvent('message', { data: message }));
    navigator.serviceWorker.dispatchEvent(new MessageEvent('message', { data: message }));
  }).catch(() => {});
  await expect.poll(() => navigations).toBeGreaterThanOrEqual(1);
  await page.waitForTimeout(500);
  expect(navigations).toBe(1);
});

test('a hidden tab stops polling instead of spending the battery', async ({ page }) => {
  await page.goto('/#/home');
  await page.waitForLoadState('networkidle');
  let metrics = 0;
  page.on('request', request => { if (request.url().includes('/api/metrics')) metrics += 1; });
  await page.evaluate(() => {
    Object.defineProperty(document, 'hidden', { configurable: true, get: () => true });
    document.dispatchEvent(new Event('visibilitychange'));
  });
  // The dashboard's default interval is 5 s, so a visible tab answers twice in
  // this window; a hidden one must answer zero times.
  await page.waitForTimeout(6000);
  expect(metrics).toBe(0);
  await page.evaluate(() => {
    delete document.hidden;
    document.dispatchEvent(new Event('visibilitychange'));
  });
  await expect.poll(() => metrics, { timeout: 10000 }).toBeGreaterThan(0);
});
