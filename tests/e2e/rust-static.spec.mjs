import { test, expect } from '@playwright/test';
import { get } from 'node:http';
import { brotliDecompressSync } from 'node:zlib';

// The bytes that actually crossed the socket, before any client-side decoding.
function rawTransfer(base, path, encoding) {
  return new Promise((resolve, reject) => {
    const url = new URL(path, base);
    const request = get({
      hostname: url.hostname,
      port: url.port,
      path: url.pathname,
      headers: { 'Accept-Encoding': encoding },
    }, response => {
      const chunks = [];
      response.on('data', chunk => chunks.push(chunk));
      response.on('end', () => resolve({
        status: response.statusCode,
        encoding: response.headers['content-encoding'],
        body: Buffer.concat(chunks),
      }));
    });
    request.on('error', reject);
  });
}

test('migrated health and static assets are served by the actual Rust process', async ({ request }) => {
  expect(process.env.TS_E2E_BACKEND).toBe('rust');
  const health = await request.get('/api/health');
  expect(health.status()).toBe(200);
  expect(await health.json()).toEqual({ ok: true });
  expect(health.headers()['cache-control']).toBe('no-store');
  const shell = await request.get('/');
  expect(shell.status()).toBe(200);
  expect(shell.headers()['content-security-policy']).toContain("frame-ancestors 'none'");
  expect(await shell.text()).toContain('id="sidebar"');
  const script = await request.get('/navigation.js');
  expect(script.status()).toBe(200);
  expect(await script.text()).toContain('function closeNavigation');
  for (const asset of ['/product.js', '/product.css']) {
    expect((await request.get(asset)).status()).toBe(200);
  }
  // Static assets are revalidated, not re-sent: the browser keeps the copy and a
  // deploy still shows up on the first request.
  const asset = await request.get('/product.js');
  expect(asset.headers()['cache-control']).toBe('no-cache');
  const etag = asset.headers()['etag'];
  expect(etag).toBeTruthy();
  const revalidate = await request.get('/product.js', { headers: { 'If-None-Match': etag } });
  expect(revalidate.status()).toBe(304);
  expect((await revalidate.body()).length).toBe(0);
  // The payload a phone on 4G pays for: Brotli is offered to a browser and the
  // bytes actually shrink on the wire. Playwright decodes the body it hands
  // back, so the transfer size is measured from a raw HTTP read.
  const transferred = await rawTransfer(process.env.TS_E2E_BASE_URL, '/vendor/xterm/xterm.js', 'br');
  expect(transferred.encoding).toBe('br');
  expect(transferred.body.length).toBeLessThan(150000);
  expect(brotliDecompressSync(transferred.body).length).toBe(488663);
  // PWA shell: the manifest is typed, the worker is served, icons resolve.
  const manifest = await request.get('/manifest.webmanifest');
  expect(manifest.status()).toBe(200);
  expect(manifest.headers()['content-type']).toContain('application/manifest+json');
  for (const icon of ['/icons/icon-192.png', '/icons/icon-512.png', '/icons/icon-180.png']) {
    expect((await request.get(icon)).status()).toBe(200);
  }
  // The worker is a script the browser re-fetches on every update check, so it
  // must never be answered from a stale HTTP cache.
  const worker = await request.get('/sw.js');
  expect(worker.status()).toBe(200);
  expect(worker.headers()['cache-control']).toBe('no-cache');
  // Real Rust responses, with no interception: anonymous callers cannot read
  // telemetry or owner data without a session.
  expect(await (await request.get('/api/owner/session')).json()).toEqual({ authenticated: false });
  for (const endpoint of ['/api/metrics', '/api/fs/list?area=nas&path=/']) {
    expect((await request.get(endpoint)).status()).toBe(401);
  }
  expect((await request.post('/api/control/apply', { data: {} })).status()).toBe(401);
});
