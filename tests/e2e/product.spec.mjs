import { test, expect } from '@playwright/test';

const automaticSignIn = new WeakSet();
async function signInOwner(page) {
  const login = page.getByRole('dialog', { name: 'Owner sign in' });
  await expect(login).toBeVisible();
  await login.getByLabel('Username').fill('fixture-owner');
  await login.getByLabel('Password').fill('synthetic-password');
  await login.getByRole('button', { name: 'Sign in', exact: true }).click();
  await expect(login).toHaveCount(0);
}
async function gotoOwner(page, path) {
  await page.goto(path);
  if (!automaticSignIn.has(page)) return;
  await page.evaluate(() => window.tsSessionReady);
  if (!(await page.locator('#owner-account').textContent()).includes('Sign out')) await signInOwner(page);
}

// Browser interaction contracts use synthetic responses; they do not prove OS isolation.
async function fixture(page, { authenticated = true, entries = [], apps = [], failList = false } = {}) {
  const calls = [], files = [...entries], tickets = new Map();
  if (authenticated) automaticSignIn.add(page);
  let signedIn = authenticated, listFailure = failList;
  await page.route('**/api/**', async route => {
    const request = route.request(), url = new URL(request.url()), path = url.pathname;
    let body; try { body = request.postDataJSON(); } catch {}
    calls.push({ path, method: request.method(), body, headers: request.headers(), url });
    let response = {}, status = 200;
    const proof = request.headers()['x-ts-csrf'] === 'fixture-csrf';
    const ticket = tickets.get(url.searchParams.get('ticket'));
    const ticketAllowed = ticket && path === '/api/fs/' + ticket.kind && url.searchParams.get('area') === ticket.area && url.searchParams.get('path') === ticket.path;
    if (!path.startsWith('/api/owner/') && path !== '/api/health' && (!signedIn || (!proof && !ticketAllowed))) return route.fulfill({ status: 401, json: { error: 'Owner proof required' } });
    if (path === '/api/owner/session') response = { authenticated: signedIn && proof, username: signedIn && proof ? 'fixture-owner' : undefined };
    else if (path === '/api/owner/login') { signedIn = true; response = { authenticated: true, username: 'fixture-owner', csrf: 'fixture-csrf' }; }
    else if (path === '/api/owner/logout') { signedIn = false; response = { ok: true }; }
    else if (path === '/api/fs/ticket') {
      const ticket = 'fixture-ticket-' + tickets.size; tickets.set(ticket, body);
      response = { url: '/api/fs/' + body.kind + '?' + new URLSearchParams({ area: body.area, path: body.path, ticket }) };
    } else if (path === '/api/fs/places') {
      // The shared fixture keeps `/` as the readable place so the existing
      // journeys keep addressing the root; the dedicated places test overrides
      // this route with a host-style list.
      response = { places: [{ label: url.searchParams.get('area') === 'nas' ? 'Private NAS' : 'Root', path: '/' }] };
    } else if (path === '/api/fs/list') {
      if (listFailure) { listFailure = false; status = 403; response = { error: 'Permission denied for fixture path' }; }
      else response = { path: url.searchParams.get('path'), parent: '/', private: url.searchParams.get('area') === 'nas', entries: files, total: files.length, capacity: { total: 10737418240, used: 2147483648, free: 8589934592, available: 7516192768 } };
    } else if (path === '/api/fs/mutate') {
      if (body.action === 'mkdir') files.push({ name: body.path.split('/').at(-1), path: body.path, kind: 'directory' });
      if (body.action === 'rename') { const entry = files.find(item => item.path === body.path); if (entry) { entry.path = body.destination; entry.name = body.destination.split('/').at(-1); } }
      if (body.action === 'delete') { const index = files.findIndex(item => item.path === body.path); if (index >= 0) files.splice(index, 1); }
      response = { ok: true };
    } else if (path === '/api/fs/download') {
      return route.fulfill({ contentType: 'application/octet-stream', headers: { 'Content-Disposition': 'attachment; filename=fixture.bin' }, body: 'fixture-download' });
    } else if (path === '/api/fs/preview') {
      if (/\.png$/.test(url.searchParams.get('path'))) return route.fulfill({ contentType: 'image/png', body: Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIHWP4z8DwHwAFgAI/ScLbtAAAAABJRU5ErkJggg==', 'base64') });
      if (/\.webm$/.test(url.searchParams.get('path'))) return route.fulfill({ contentType: 'video/webm', body: '' });
      return route.fulfill({ contentType: 'text/plain', body: '<img src=x onerror="window.fixtureExecuted=true"> fixture text' });
    } else if (path === '/api/fs/upload') response = { ok: true };
    else if (path === '/api/metrics') response = { supported: true, sampled_at: 1700000000, cpu: { usage_percent: 12, logical_cores: 4 }, memory: { total: 8589934592, used: 2147483648, available: 6442450944, percent: 25 }, storage: { total: 107374182400, used: 21474836480, free: 85899345920, percent: 20 }, storage_devices: [], system: { hostname: 'fixture', os: 'Debian fixture' } };
    else if (path === '/api/apps') response = { available: true, total: apps.length, apps };
    else if (path === '/api/apps/icon') return route.fulfill({ contentType: 'image/png', body: Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIHWP4z8DwHwAFgAI/ScLbtAAAAABJRU5ErkJggg==', 'base64') });
    else if (path === '/api/apps/launch' && url.searchParams.get('format') === 'json') response = { url: url.origin + '/fixture-harness/?token=synthetic-onetime' };
    else if (path === '/api/processes') response = { available: true, total: 0, processes: [] };
    else if (path === '/api/services') response = { available: true, total: 0, services: [] };
    else if (path === '/api/files') response = { available: false, installed: false, reason: 'Legacy integration not configured' };
    else if (path === '/api/vpn') response = { available: false, wireguard: { state: 'Unavailable' }, tailscale: { state: 'Unavailable' } };
    else if (path === '/api/private-service-ports') response = { ports: [] };
    await route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(response) });
  });
  return { calls };
}

test('owner login keeps credentials out of storage and logout clears private browser data', async ({ page }) => {
  const { calls } = await fixture(page, { authenticated: false, entries: [{ name: 'private.txt', path: '/private.txt', kind: 'file', size: 12 }] });
  await gotoOwner(page, '/#/files');
  const login = page.getByRole('dialog', { name: 'Owner sign in' });
  await expect(login).toBeVisible();
  expect(calls.filter(call => !call.path.startsWith('/api/owner/'))).toHaveLength(0);
  await login.getByLabel('Username').fill('fixture-owner');
  await login.getByLabel('Password').fill('synthetic-password');
  await login.getByRole('button', { name: 'Sign in', exact: true }).click();
  await expect(page.getByRole('button', { name: 'private.txt', exact: true })).toBeVisible();
  expect(calls.some(call => call.path === '/api/metrics')).toBe(false);
  const storage = await page.evaluate(() => JSON.stringify({ local: { ...localStorage }, session: { ...sessionStorage } }));
  expect(storage).not.toMatch(/fixture-csrf|synthetic-password/);
  await page.getByRole('button', { name: 'fixture-owner · Sign out' }).click();
  await expect(page.getByRole('button', { name: 'private.txt', exact: true })).toHaveCount(0);
  expect(calls.find(call => call.path === '/api/owner/logout').headers['x-ts-csrf']).toBe('fixture-csrf');
});

test('NAS safely previews text, downloads active formats and requires permanent-delete confirmation', async ({ page }) => {
  const { calls } = await fixture(page, { entries: [{ name: 'note.txt', path: '/note.txt', kind: 'file', size: 50 }, { name: 'active.svg', path: '/active.svg', kind: 'file', size: 30 }] });
  await gotoOwner(page, '/#/files');
  await page.getByRole('button', { name: 'note.txt', exact: true }).click();
  const preview = page.getByRole('dialog', { name: 'note.txt' });
  await expect(preview.locator('pre')).toContainText('<img src=x onerror=');
  expect(await page.evaluate(() => window.fixtureExecuted)).toBeUndefined();
  await page.keyboard.press('Escape');
  await expect(page.getByRole('button', { name: 'note.txt', exact: true })).toBeFocused();
  await page.getByRole('button', { name: 'active.svg', exact: true }).click();
  await expect(page.getByRole('dialog').getByRole('status')).toContainText('download only');
  expect(calls.filter(call => call.path === '/api/fs/preview')).toHaveLength(1);
  await page.keyboard.press('Escape');
  await page.getByLabel('Select note.txt', { exact: true }).check();
  await page.locator('#nas-browser').getByRole('button', { name: 'Delete', exact: true }).click();
  expect(calls.filter(call => call.body?.action === 'delete')).toHaveLength(0);
  await page.getByRole('button', { name: 'Permanently delete', exact: true }).click();
  await expect(page.getByRole('dialog').getByRole('status')).toContainText('note.txt: deleted');
  expect(calls.find(call => call.body?.action === 'delete').body.confirmed).toBe(true);
  expect(calls.find(call => call.body?.action === 'delete').headers['x-ts-csrf']).toBe('fixture-csrf');
});

test('Storage opens a readable place and explains a root it may not list', async ({ page }) => {
  // A hardened host grants `--x` on `/`: traversal works, listing does not. The
  // browser must open somewhere readable instead of dead-ending on the root.
  await fixture(page, { entries: [{ name: 'readme.txt', path: '/home/fixture/readme.txt', kind: 'file', size: 12 }] });
  await page.route('**/api/fs/places*', route => route.fulfill({
    json: { places: [{ label: 'Home', path: '/home/fixture' }, { label: 'Temporary', path: '/tmp' }] },
  }));
  const requests = [];
  page.on('request', request => { if (request.url().includes('/api/fs/list')) requests.push(new URL(request.url()).searchParams.get('path')); });
  await gotoOwner(page, '/#/storage');
  const browser = page.locator('#host-browser');
  await expect(browser.locator('.place-chip')).toHaveCount(2);
  await expect(browser.locator('.place-chip').first()).toHaveAttribute('aria-current', 'true');
  await expect(browser.getByRole('button', { name: 'Open Temporary at /tmp' })).toBeVisible();
  await expect.poll(() => requests[0]).toBe('/home/fixture');
  await browser.getByRole('button', { name: 'Open Temporary at /tmp' }).click();
  await expect.poll(() => requests.at(-1)).toBe('/tmp');

  // A folder the account cannot list is explained, and the places stay usable.
  await page.route('**/api/fs/list*', route => route.fulfill({ status: 403, json: { error: 'Permission denied (os error 13)' } }));
  await browser.getByRole('button', { name: 'Refresh', exact: true }).click();
  await expect(browser.getByRole('status').first()).toContainText('cannot be listed by your account');
  await expect(browser.getByRole('status').first()).toContainText('/tmp');
  await expect(browser.locator('.place-chip')).toHaveCount(2);
});

test('both file surfaces keep the chrome to one bar and give the icons the width', async ({ page }) => {
  // The complaint this guards: a button row, a search row and an address row
  // each took height, and the grid stopped short of the panel's right edge.
  await fixture(page, { entries: Array.from({ length: 24 }, (_, index) => ({ name: `item-${index}.txt`, path: `/item-${index}.txt`, kind: 'file', size: 10 + index })) });
  for (const [route, root] of [['/#/files', '#nas-browser'], ['/#/storage', '#host-browser']]) {
    await gotoOwner(page, route);
    const browser = page.locator(root);
    // One permanent bar: Up, breadcrumbs, the search disclosure, Tools and the
    // view switch. The address and search forms are closed until asked for.
    await expect(browser.locator('.browser-bar')).toBeVisible();
    await expect(browser.getByRole('searchbox')).toHaveCount(0);
    await expect(browser.locator('.browser-tools')).not.toHaveAttribute('open', '');
    const grid = browser.locator('.file-grid');
    await expect(grid).toBeVisible();
    const metrics = await page.evaluate(selector => {
      const grid = document.querySelector(selector + ' .file-grid').getBoundingClientRect();
      const scroll = document.querySelector(selector + ' .file-scroll').getBoundingClientRect();
      const main = document.querySelector(selector + ' .product-main').getBoundingClientRect();
      const panel = document.querySelector(selector + ' .panel').getBoundingClientRect();
      return {
        gridRight: Math.round(grid.right), scrollRight: Math.round(scroll.right),
        mainWidth: Math.round(main.width), panelWidth: Math.round(panel.width),
        columns: getComputedStyle(document.querySelector(selector + ' .file-grid')).gridTemplateColumns.split(' ').length,
      };
    }, root);
    // The items own the width: no reserved details column in icon view, and the
    // grid reaches the panel edge it is drawn inside.
    expect(metrics.gridRight).toBeGreaterThanOrEqual(metrics.scrollRight - 3);
    expect(metrics.mainWidth).toBeGreaterThanOrEqual(metrics.panelWidth - 40);
    expect(metrics.columns).toBeGreaterThanOrEqual(4);
    // Search opens on one tap and closes again, so it never becomes permanent.
    await browser.getByRole('button', { name: /Search (NAS|Storage) filenames/ }).click();
    await expect(browser.getByRole('searchbox')).toBeVisible();
    await browser.getByRole('button', { name: /Search (NAS|Storage) filenames/ }).click();
    await expect(browser.getByRole('searchbox')).toHaveCount(0);
  }
});

test('host errors retry and desktop/mobile themes retain usable layout', async ({ page }, testInfo) => {
  await fixture(page, { failList: true, entries: [{ name: 'ordinary-file-with-long-name.txt', path: '/ordinary-file-with-long-name.txt', kind: 'file', size: 4 }] });
  const errors=[];page.on('pageerror',error=>errors.push(error.message));
  await gotoOwner(page, '/#/storage');
  const browser=page.locator('#host-browser');
  await expect(browser.getByRole('status').first()).toContainText('cannot be listed by your account');
  await browser.getByRole('button', { name: 'Refresh', exact: true }).click();
  await expect(browser.getByText('7.00 GiB')).toBeVisible();
  await expect(browser.locator('.file-grid')).toBeVisible();
  await browser.locator('[data-view-mode="list"]').click();
  await expect(browser.locator('.product-side')).toBeVisible();
  const nasCapacity = page.locator('#nas-browser .product-capacity');
  await expect(nasCapacity).toHaveCount(0);
  await page.emulateMedia({ reducedMotion: 'reduce' });
  for (const width of [1440, 360]) {
    await page.setViewportSize({ width, height: 900 });
    for (const theme of ['dark', 'light']) {
      await page.evaluate(theme => { document.documentElement.dataset.theme = theme; }, theme);
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
      const screenshot = testInfo.outputPath('storage-' + theme + '-' + width + '.png');
      await page.screenshot({ fullPage: true, path: screenshot, animations: 'disabled' });
      await testInfo.attach('storage-' + theme + '-' + width, { path: screenshot, contentType: 'image/png' });
    }
  }
  await gotoOwner(page, '/#/home');
  await expect(page.locator('#fans-value')).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(360);
  const screenshot = testInfo.outputPath('home-light-360.png');
  await page.screenshot({ fullPage: true, path: screenshot, animations: 'disabled' });
  await testInfo.attach('home-light-360', { path: screenshot, contentType: 'image/png' });
  expect(errors).toEqual([]);
});

test('partial cut preserves failed items and upload sends raw bytes with CSRF', async ({ page }) => {
  const state = await fixture(page, { entries: [{ name: 'first.txt', path: '/first.txt', kind: 'file', size: 2 }, { name: 'collision.txt', path: '/collision.txt', kind: 'file', size: 2 }] });
  await page.route('**/api/fs/mutate', async route => {
    const body = route.request().postDataJSON();
    if (body.path === '/collision.txt') await route.fulfill({ status: 409, contentType: 'application/json', body: JSON.stringify({ error: 'Destination exists. Original file preserved.' }) });
    else await route.fallback();
  });
  await gotoOwner(page, '/#/files');
  const nas = page.locator('#nas-browser');
  await nas.getByLabel('Select all visible files').check();
  await nas.getByRole('button', { name: 'Cut', exact: true }).click();
  await nas.getByRole('button', { name: 'Paste', exact: true }).click();
  const paste = page.getByRole('dialog', { name: 'Confirm move' });
  await paste.getByLabel('Destination folder').fill('/destination');
  await paste.getByRole('button', { name: 'Paste here' }).click();
  await expect(paste.getByRole('status')).toContainText('Original file preserved');
  await expect(nas.getByText(/1 to move/)).toBeVisible();
  await paste.getByRole('button', { name: 'Close', exact: true }).click();
  await nas.locator('input[name="upload"]').setInputFiles({ name: 'upload.txt', mimeType: 'text/plain', buffer: Buffer.from('synthetic-upload') });
  await expect(page.getByRole('dialog', { name: 'Upload to /' }).getByRole('status')).toContainText('uploaded');
  const upload = state.calls.find(call => call.path === '/api/fs/upload');
  expect(upload.method).toBe('PUT');
  expect(upload.headers['x-ts-csrf']).toBe('fixture-csrf');
  expect(upload.url.searchParams.get('path')).toBe('/upload.txt');
});

test('legacy application editor sends owner CSRF and refreshes telemetry immediately after login', async ({ page }) => {
  const state = await fixture(page, { authenticated: false });
  await gotoOwner(page, '/#/home');
  const login = page.getByRole('dialog', { name: 'Owner sign in' });
  await login.getByLabel('Username').fill('fixture-owner');
  await login.getByLabel('Password').fill('synthetic-password');
  await login.getByRole('button', { name: 'Sign in', exact: true }).click();
  await expect(page.locator('#connection-label')).toHaveText('Connected');
  await page.locator('#sidebar [data-route="settings"]').click();
  await page.locator('#app-form input[name="name"]').fill('CSRF fixture');
  await page.locator('#app-form input[name="url"]').fill('https://fixture.invalid/');
  await page.getByRole('button', { name: 'Add application', exact: true }).click();
  await expect(page.locator('#app-form-status')).toHaveText('Saved.');
  const save = state.calls.find(call => call.path === '/api/apps' && call.method === 'POST');
  expect(save.headers['x-ts-csrf']).toBe('fixture-csrf');
  expect(save.body.app.name).toBe('CSRF fixture');
});

test('failed login retains username, clears password and permits safe retry', async ({ page }) => {
  await fixture(page, { authenticated: false });
  let attempts = 0;
  await page.route('**/api/owner/login', async route => {
    if (++attempts === 1) await route.fulfill({ status: 401, json: { error: 'Invalid owner credentials' } });
    else await route.fallback();
  });
  await gotoOwner(page, '/#/home');
  const login = page.getByRole('dialog', { name: 'Owner sign in' });
  await login.getByLabel('Username').fill('fixture-owner');
  await login.getByLabel('Password').fill('synthetic-wrong');
  await login.getByRole('button', { name: 'Sign in', exact: true }).click();
  await expect(login.getByRole('status')).toHaveText('Invalid owner credentials');
  await expect(login.getByLabel('Username')).toHaveValue('fixture-owner');
  await expect(login.getByLabel('Password')).toHaveValue('');
  await login.getByLabel('Password').fill('synthetic-correct');
  await login.getByRole('button', { name: 'Sign in', exact: true }).click();
  await expect(login).toHaveCount(0);
  await expect(page.locator('#connection-label')).toHaveText('Connected');
});

test('VPN HTTP origin opens owner dialogs without randomUUID and applies nothing', async ({ page }) => {
  // WireGuard-only access is plain HTTP, where crypto.randomUUID is unavailable.
  // Every dialog must still open and keep its heading association there.
  await page.addInitScript(() => Object.defineProperty(Crypto.prototype, 'randomUUID', { value: undefined }));
  const errors=[];page.on('pageerror',error=>errors.push(error.message));
  const { calls: recorded } = await fixture(page, { authenticated: false });
  await page.route('**/api/apps/discover', route => {
    recorded.push({ path: '/api/apps/discover', method: route.request().method(), headers: route.request().headers() });
    return route.fulfill({ json: { available: true, apps: [{ name: 'Web service 8088', url: 'http://127.0.0.1:8088/', scope: 'localhost', http_status: 200, loopback_only: true }], checked: 1, partial: false, note: 'Login stays unchanged.' } });
  });
  await gotoOwner(page, '/#/settings');
  await signInOwner(page);
  await page.getByRole('button', { name:'Detect web services', exact:true }).click();
  const scan=page.getByRole('dialog', { name:'Detect web services' });
  const labelledBy=await scan.getAttribute('aria-labelledby');
  expect(labelledBy).toBeTruthy();
  await expect(page.locator(`#${labelledBy}`)).toHaveText('Detect web services');
  await expect(scan.getByRole('status')).toContainText('web services detected');
  const detectRequests=recorded.filter(call=>call.path==='/api/apps/discover');
  expect(detectRequests).toHaveLength(1);
  expect(errors).toEqual([]);
});

test('NAS and Storage search scopes filenames and opens a result folder', async ({ page }) => {
  await fixture(page);
  const requests=[];
  await page.route('**/api/fs/search',async route=>{
    requests.push(route.request().postDataJSON());
    expect(route.request().headers()['x-ts-csrf']).toBe('fixture-csrf');
    await route.fulfill({json:{path:'/',entries:[{name:'Report.txt',path:'/nested/Report.txt',kind:'file',size:12}],total:1,visited:20,partial:true,private:true}});
  });
  for(const [routeName,area,label] of [['files','nas','Search NAS filenames'],['storage','storage','Search Storage filenames']]){
    await gotoOwner(page,'/#/'+routeName);
    const browser=page.locator(area==='nas'?'#nas-browser':'#host-browser');
    // Search is a disclosure: the toggle is the only permanent control, so the
    // items keep the height instead of a permanent form row.
    await browser.getByRole('button',{name:label,exact:true}).click();
    await browser.getByRole('searchbox',{name:label}).fill('Report');
    await browser.getByRole('button',{name:'Search',exact:true}).click();
    await expect(browser.getByRole('status').first()).toContainText('Partial results');
    await expect(browser.getByText('/nested/Report.txt',{exact:true})).toBeVisible();
    expect(requests.at(-1)).toMatchObject({area,path:'/',query:'Report',recursive:true});
    await browser.getByRole('button',{name:'Open folder',exact:true}).click();
    // The address input lives inside the `Tools` disclosure now, so the path is
    // read from there after opening it; the contract "this is the open folder"
    // is unchanged.
    await browser.getByText('Tools',{exact:true}).click();
    await expect(browser.getByRole('textbox',{name:area==='nas'?'NAS path':'Host path',exact:true})).toHaveValue('/nested');
  }
});

test('expired session clears private files and telemetry before prompting for sign-in', async ({ page }) => {
  await fixture(page, { entries: [{ name: 'private-fixture.txt', path: '/private-fixture.txt', kind: 'file', size: 4 }] });
  const errors = []; page.on('pageerror', error => errors.push(error.message));
  await gotoOwner(page, '/#/home');
  await expect(page.locator('#cpu-value')).toHaveText('12%');
  await page.locator('#sidebar [data-route="files"]').click();
  await expect(page.getByRole('button', { name: 'private-fixture.txt', exact: true })).toBeVisible();
  await expect(page.locator('#cpu-value')).toHaveText('12%');
  await page.route('**/api/fs/list?**', route => route.fulfill({ status: 401, json: { error: 'Owner sign in required' } }));
  await page.locator('#nas-browser').getByRole('button', { name: 'Refresh', exact: true }).click();
  await expect(page.getByRole('dialog', { name: 'Owner sign in' })).toBeVisible();
  await expect(page.getByRole('button', { name: 'private-fixture.txt', exact: true })).toHaveCount(0);
  await expect(page.locator('#cpu-value')).toHaveText('N/A');
  await expect(page.locator('#connection-label')).toHaveText('Owner sign in required');
  expect(errors).toEqual([]);
});


test('cookie alone reveals no owner proof and reload requires signing in again', async ({ page }) => {
  const { calls } = await fixture(page);
  await page.goto('/#/files');
  await expect(page.getByRole('dialog', { name: 'Owner sign in' })).toBeVisible();
  expect(calls.filter(call => !call.path.startsWith('/api/owner/'))).toHaveLength(0);
  await signInOwner(page);
  const confirmation = calls.filter(call => call.path === '/api/owner/session').at(-1);
  expect(confirmation.headers['x-ts-csrf']).toBe('fixture-csrf');
  // Signing in opens the page's own data, so let that settle before the reload
  // snapshot; otherwise the post-reload window also holds the pre-reload load.
  await expect.poll(() => calls.some(call => call.path === '/api/fs/list')).toBe(true);
  await page.locator('#nas-browser').getByRole('status').first().waitFor();
  const beforeReload = calls.length;
  await page.reload();
  await expect(page.getByRole('dialog', { name: 'Owner sign in' })).toBeVisible();
  const afterReload = calls.slice(beforeReload);
  expect(afterReload.filter(call => !call.path.startsWith('/api/owner/'))).toHaveLength(0);
  expect(afterReload.find(call => call.path === '/api/owner/session').headers['x-ts-csrf']).toBeUndefined();
  expect(await page.evaluate(() => JSON.stringify({ ...localStorage, ...sessionStorage }))).not.toContain('fixture-csrf');
});

test('login proof accompanies every private API GET including text preview and session confirmation', async ({ page }) => {
  const { calls } = await fixture(page, { entries: [{ name: 'proof.txt', path: '/proof.txt', kind: 'file', size: 8 }] });
  await gotoOwner(page, '/#/home');
  await expect(page.locator('#cpu-value')).toHaveText('12%');
  await page.locator('#sidebar [data-route="files"]').click();
  await page.getByRole('button', { name: 'proof.txt', exact: true }).click();
  await expect(page.getByRole('dialog', { name: 'proof.txt' }).locator('pre')).toBeVisible();
  const privateReads = calls.filter(call => call.method === 'GET' && !['/api/owner/session', '/api/health'].includes(call.path));
  expect(privateReads.some(call => call.path === '/api/metrics')).toBe(true);
  expect(privateReads.some(call => call.path === '/api/fs/preview')).toBe(true);
  for (const call of privateReads) expect(call.headers['x-ts-csrf'], call.path).toBe('fixture-csrf');
  expect(calls.filter(call => call.path === '/api/owner/session').at(-1).headers['x-ts-csrf']).toBe('fixture-csrf');
});

test('image video and download browser requests use path-scoped tickets without owner proof in URLs', async ({ page }) => {
  const { calls } = await fixture(page, { entries: [{ name: 'photo.png', path: '/photo.png', kind: 'file', size: 90 }, { name: 'clip.webm', path: '/clip.webm', kind: 'file', size: 100 }] });
  await gotoOwner(page, '/#/files');
  await page.getByRole('button', { name: 'photo.png', exact: true }).click();
  const image = page.getByRole('dialog', { name: 'photo.png' }).getByRole('img');
  await expect(image).toHaveAttribute('src', /ticket=fixture-ticket-/);
  expect(new URL(await image.getAttribute('src')).searchParams.get('path')).toBe('/photo.png');
  await page.keyboard.press('Escape');
  await page.getByRole('button', { name: 'clip.webm', exact: true }).click();
  await expect(page.getByRole('dialog', { name: 'clip.webm' }).locator('video')).toHaveAttribute('src', /ticket=fixture-ticket-/);
  await page.keyboard.press('Escape');
  await page.getByLabel('Select photo.png', { exact: true }).check();
  const downloaded = page.waitForEvent('download');
  await page.locator('#nas-browser').getByRole('button', { name: 'Download', exact: true }).click();
  await downloaded;
  const tickets = calls.filter(call => call.path === '/api/fs/ticket');
  expect(tickets.some(call => call.body.kind === 'preview' && call.body.path === '/photo.png')).toBe(true);
  expect(tickets.some(call => call.body.kind === 'preview' && call.body.path === '/clip.webm')).toBe(true);
  expect(tickets.some(call => call.body.kind === 'download')).toBe(true);
  for (const call of tickets) expect(call.headers['x-ts-csrf']).toBe('fixture-csrf');
  for (const call of calls.filter(call => ['/api/fs/preview', '/api/fs/download'].includes(call.path))) {
    expect(call.url.searchParams.get('ticket')).toMatch(/^fixture-ticket-/);
    expect(call.url.href).not.toContain('fixture-csrf');
    expect(call.headers['x-ts-csrf']).toBeUndefined();
  }
});

test('ticket rejection keeps browser media requests from starting and shows a recoverable error', async ({ page }) => {
  const { calls } = await fixture(page, { entries: [{ name: 'blocked.png', path: '/blocked.png', kind: 'file', size: 90 }] });
  await page.route('**/api/fs/ticket', route => route.fulfill({ status: 403, json: { error: 'File access denied. Retry after signing in.' } }));
  const errors = []; page.on('pageerror', error => errors.push(error.message));
  await gotoOwner(page, '/#/files');
  await page.getByRole('button', { name: 'blocked.png', exact: true }).click();
  const preview = page.getByRole('dialog', { name: 'blocked.png' });
  await expect(preview.getByRole('status')).toContainText('File access denied');
  await expect(preview.getByRole('img')).toHaveCount(0);
  await expect(preview.getByRole('link', { name: 'Download file' })).toHaveCount(0);
  expect(calls.filter(call => ['/api/fs/preview', '/api/fs/download'].includes(call.path))).toHaveLength(0);
  expect(errors).toEqual([]);
});

test('apps refresh keeps the icon it already downloaded', async ({ page }) => {
  // The apps view rebuilds every 15 s. Each rebuild used to fetch every icon
  // again, which on a phone is megabytes an hour for logos that never change.
  const { calls } = await fixture(page, { apps: [
    { name: 'OpenCode Web', url: 'http://127.0.0.1:4096/', category: 'Tools', status: 'available' },
    { name: 'WireGuard Easy', url: 'http://127.0.0.1:51821/', category: 'Tools', status: 'available' },
  ] });
  await gotoOwner(page, '/#/apps');
  await expect(page.locator('.app-icon').first()).toHaveAttribute('src', /^blob:/);
  await expect.poll(() => calls.filter(call => call.path === '/api/apps/icon').length).toBe(2);
  // Force the same render the poll performs, twice, and count again.
  await page.evaluate(() => window.dispatchEvent(new Event('metrics-refresh-change')));
  await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
  await page.waitForTimeout(600);
  expect(calls.filter(call => call.path === '/api/apps/icon')).toHaveLength(2);
  await expect(page.locator('.app-icon').first()).toHaveAttribute('src', /^blob:/);
  await page.getByRole('button', { name: 'fixture-owner · Sign out' }).click();
  await expect(page.locator('.app-icon')).toHaveCount(0);
});

test('app icons use authenticated blobs and harness launch fetches its private URL before navigating', async ({ page }) => {
  await page.context().route('**/fixture-harness/**', route => route.fulfill({ contentType: 'text/html', body: '<!doctype html><title>Synthetic harness fixture</title><p>Fixture destination</p>' }));
  await page.addInitScript(() => {
    window.fixtureRevoked = [];
    const revoke = URL.revokeObjectURL.bind(URL);
    URL.revokeObjectURL = value => { window.fixtureRevoked.push(value); revoke(value); };
  });
  const { calls } = await fixture(page, { apps: [
    { name: 'DeepSeek Harness', url: 'http://127.0.0.1:3080/', category: 'Tools', status: 'available' },
    { name: 'Ordinary', url: 'https://example.invalid/ordinary', category: 'Tools', status: 'unmonitored' },
  ] });
  await gotoOwner(page, '/#/apps');
  await expect(page.locator('.app-icon').first()).toHaveAttribute('src', /^blob:/);
  const iconCalls = calls.filter(call => call.path === '/api/apps/icon');
  expect(iconCalls.length).toBeGreaterThan(0);
  for (const call of iconCalls) expect(call.headers['x-ts-csrf']).toBe('fixture-csrf');
  const ordinary = page.getByRole('link', { name: 'Open Ordinary', exact: true });
  await expect(ordinary).toHaveAttribute('href', 'https://example.invalid/ordinary');
  const opened = page.waitForEvent('popup');
  await page.getByRole('link', { name: 'Open DeepSeek Harness', exact: true }).click();
  const popup = await opened;
  await expect(popup).toHaveURL(/fixture-harness\/\?token=synthetic-onetime/);
  const launch = calls.find(call => call.path === '/api/apps/launch');
  expect(launch.url.searchParams.get('format')).toBe('json');
  expect(launch.headers['x-ts-csrf']).toBe('fixture-csrf');
  expect(launch.url.href).not.toContain('fixture-csrf');
  await popup.close();
  await page.getByRole('button', { name: 'fixture-owner · Sign out' }).click();
  await expect(page.locator('.app-icon')).toHaveCount(0);
  expect((await page.evaluate(() => window.fixtureRevoked)).length).toBeGreaterThan(0);
});

test('web discovery is explicit and offers a registry draft without changing app authentication', async ({ page }) => {
  const { calls } = await fixture(page);
  await page.route('**/api/apps/discover', route => route.fulfill({json:{available:true,apps:[{name:'Web service 8088',url:'http://127.0.0.1:8088/',scope:'localhost',http_status:200,loopback_only:true}],checked:1,partial:false,note:'Login stays unchanged.'}}));
  await gotoOwner(page,'/#/settings');
  expect(calls.filter(call=>call.path==='/api/apps/discover')).toHaveLength(0);
  await page.getByRole('button',{name:'Detect web services',exact:true}).click();
  const detection=page.getByRole('dialog',{name:'Detect web services',exact:true});
  await expect(detection).toContainText('http://127.0.0.1:8088/');
  await expect(detection).toContainText('Login unchanged');
  await detection.getByRole('button',{name:'Use this service'}).click();
  await expect(page.locator('#app-form input[name="url"]')).toHaveValue('http://127.0.0.1:8088/');
  expect(calls.filter(call=>call.path==='/api/apps'&&call.method==='POST')).toHaveLength(0);
  await expect(page.locator('#app-form-status')).toContainText('Login remains unchanged');
});

test('VPN setup reviews a selected app and preserves anonymous app authentication', async ({ page }) => {
  const {calls}=await fixture(page);
  await page.route('**/api/apps/discover',route=>route.fulfill({json:{available:true,apps:[{name:'Anonymous fixture',url:'http://127.0.0.1:8088/',port:8088,scope:'localhost',http_status:200,loopback_only:true}]}}));
  await gotoOwner(page,'/#/settings');
  await page.getByRole('button',{name:'Detect web services',exact:true}).click();
  await page.getByRole('button',{name:'Set up VPN access',exact:true}).click();
  const review=page.getByRole('dialog',{name:'Set up app VPN access',exact:true});
  await expect(review).toContainText('apps without passwords stay without passwords');
  await review.getByLabel('VPN port').fill('18088');
  await review.getByRole('button',{name:'Create VPN relay'}).click();
  await expect(review).toContainText('http://10.8.0.1:18088/');
  const call=calls.find(call=>call.path==='/api/setup/vpn/apps/add');
  expect(call.body.config).toEqual({name:'Anonymous fixture',target:'127.0.0.1:8088',port:18088});
  expect(Object.keys(call.body.config)).not.toContain('password');
  expect(call.headers['x-ts-csrf']).toBe('fixture-csrf');
  expect(calls.filter(call=>call.path==='/api/apps'&&call.method==='POST')).toHaveLength(0);
});

test('password export starts unselected, requires replace confirmation and never changes anonymous apps', async ({page})=>{
  const {calls}=await fixture(page);
  await page.route('**/api/setup/logins',route=>route.request().method()==='GET'?route.fulfill({json:{file:{exists:true,version:'fixture-version'},sources:[{id:'opencode-public',name:'Existing public web login',available:true,description:'Web login only'}],note:'Apps without passwords need no entry.'}}):route.fulfill({json:{saved:true,path:'/apps-login-password.md',credentials_returned:false}}));
  await gotoOwner(page,'/#/settings');
  await page.getByRole('button',{name:'Detect passwords',exact:true}).click();
  const d=page.getByRole('dialog',{name:'Selected app login passwords'});
  await expect(d.getByRole('checkbox',{name:'Existing public web login'})).not.toBeChecked();
  await expect(d).toContainText('Apps without passwords need no entry');
  await d.getByRole('button',{name:'Save selected logins to NAS'}).click();
  await expect(d).toContainText('Confirm replacement');
  await d.getByRole('checkbox',{name:'Existing public web login'}).check();
  await d.getByRole('checkbox',{name:/Replace the entire/}).check();
  await d.getByRole('button',{name:'Save selected logins to NAS'}).click();
  await expect(d).toContainText('Saved privately as apps-login-password.md');
  expect(calls.filter(call=>call.path.startsWith('/api/setup/vpn/')&&call.method==='POST')).toHaveLength(0);
  expect(await page.evaluate(()=>JSON.stringify({...localStorage,...sessionStorage}))).not.toContain('password');
});

test('supported existing web password change requires confirmation and clears password fields', async ({page})=>{
  await fixture(page);
  let changed=null;
  await page.route('**/api/setup/logins',route=>route.fulfill({json:{file:{exists:false,version:'absent'},sources:[{id:'opencode-public',name:'Existing bridge',available:true,can_change:true,description:'Existing web login'}]}}));
  await page.route('**/api/setup/logins/change',route=>{changed=route.request().postDataJSON();return route.fulfill({json:{changed:true,credentials_returned:false}});});
  await gotoOwner(page,'/#/settings');
  await page.getByRole('button',{name:'Detect passwords',exact:true}).click();
  await page.getByRole('button',{name:'Change existing Existing bridge password'}).click();
  const d=page.getByRole('dialog',{name:'Change existing app password'});
  await d.getByLabel('New password',{exact:true}).fill('synthetic-new-fixture-password');
  await d.getByRole('button',{name:'Change password',exact:true}).click();
  expect(changed).toBeNull();
  await d.getByLabel('Confirm new password').fill('synthetic-new-fixture-password');
  await d.getByRole('button',{name:'Change password',exact:true}).click();
  await expect(d).toContainText('Existing web password changed');
  expect(changed).toEqual({source:'opencode-public',password:'synthetic-new-fixture-password'});
  await expect(d.getByLabel('New password',{exact:true})).toHaveValue('');
  expect(await page.evaluate(()=>JSON.stringify({...localStorage,...sessionStorage}))).not.toContain('synthetic-new-fixture-password');
});

test('file and storage views do not poll unrelated telemetry collectors',async({page})=>{
  const {calls}=await fixture(page);
  await gotoOwner(page,'/#/files');
  await expect(page.locator('#nas-browser')).toContainText('This folder is empty');
  await page.evaluate(async()=>{for(let index=0;index<3;index++){await refresh();await refreshOperations();await refreshVpn();}});
  const telemetry=['/api/metrics','/api/processes','/api/services','/api/apps','/api/vpn','/api/cockpit'];
  expect(calls.filter(call=>telemetry.includes(call.path))).toHaveLength(0);
  await page.locator('#sidebar [data-route="services"]').click();
  await expect.poll(()=>calls.some(call=>call.path==='/api/processes')).toBe(true);
  expect(calls.some(call=>call.path==='/api/apps')).toBe(false);
  expect(calls.some(call=>call.path==='/api/vpn')).toBe(false);
  // Cockpit is uninstalled, and no page asks the dashboard about it any more.
  expect(calls.some(call=>call.path==='/api/cockpit')).toBe(false);
  await page.locator('#sidebar [data-route="settings"]').click();
  await page.waitForTimeout(300);
  expect(calls.some(call=>call.path==='/api/cockpit')).toBe(false);
});


test('generated login exports update selected entries without requiring whole-file replacement', async ({page})=>{
  await fixture(page);
  let saved;
  await page.route('**/api/setup/logins',async route=>{
    if(route.request().method()==='GET')return route.fulfill({json:{file:{exists:true,version:'fixture-version',merge_supported:true},sources:[{id:'opencode-public',name:'Existing public web login',available:true}],note:'Existing logins only'}});
    saved=route.request().postDataJSON();return route.fulfill({json:{saved:true}});
  });
  await gotoOwner(page,'/#/settings');
  await page.getByRole('button',{name:'Detect passwords',exact:true}).click();
  const d=page.getByRole('dialog',{name:'Selected app login passwords'});
  await expect(d).toContainText('other saved app logins will be kept');
  await d.getByRole('checkbox',{name:'Existing public web login'}).check();
  await d.getByRole('button',{name:'Save selected logins to NAS'}).click();
  await expect(d).toContainText('Saved privately');
  expect(saved).toMatchObject({mode:'merge',replace:false,expected_version:'fixture-version',selected:['opencode-public']});
});
