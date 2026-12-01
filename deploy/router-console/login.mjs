// Log in to the VNPT iGate console and persist the session cookies.
//
// The firmware has a quirk: the first form submit of a fresh browser context is
// always rejected (and decrements the attempt counter) but it *creates* the
// session; the second submit in the same context authenticates and returns the
// md5 cookie. Opening a new context per attempt can never succeed, so this
// retries inside one context and only gives up after the lockout window.
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';

// Playwright lives in the project's node_modules; ESM ignores NODE_PATH, so
// resolve it explicitly and keep the helper independent of the CWD.
const require = createRequire(process.env.PLAYWRIGHT_BASE || '/home/huou07/Projects/TurtleShell/package.json');
const { chromium } = require('playwright');

const BASE = process.env.ROUTER_URL || 'https://192.168.1.1';
const USER = process.env.ROUTER_USER;
const PASS = process.env.ROUTER_PASS;
const OUT = process.env.ROUTER_STATE || '/var/lib/ts-router/state.json';

if (!USER || !PASS) { console.error('router login: ROUTER_USER/ROUTER_PASS missing'); process.exit(2); }

const browser = await chromium.launch({
  executablePath: '/usr/bin/chromium',
  args: ['--no-sandbox', '--disable-dev-shm-usage'],
});

async function submit(page) {
  await page.evaluate(([u, p]) => {
    document.getElementById('username').value = u;
    document.getElementById('password').value = p;
    const raw = `uid =${u}; psw=${p}`;
    let enc;
    try { enc = Base64Encoding(raw); } catch { enc = Buffer.from(raw, 'utf8').toString('base64'); }
    document.cookie = `base64 = ${enc};path=/;`;
    const flag = document.configform.querySelector('[name=StatusActionFlag]');
    if (flag) flag.value = '1';
  }, [USER, PASS]).catch(() => {});
  await Promise.all([
    page.waitForNavigation({ waitUntil: 'domcontentloaded', timeout: 15000 }).catch(() => null),
    page.evaluate(() => document.configform.submit()).catch(() => {}),
  ]);
  await page.waitForTimeout(1000);
  return page.evaluate(() => !/login\.asp/.test(top.location.pathname)).catch(() => false);
}

const ctx = await browser.newContext({ ignoreHTTPSErrors: true });
const page = await ctx.newPage();
let ok = false;

for (let attempt = 0; attempt < 8 && !ok; attempt += 1) {
  await page.goto(`${BASE}/cgi-bin/login.asp`, { waitUntil: 'domcontentloaded' }).catch(() => {});
  const locked = await page.evaluate(() => document.getElementById('login_button')?.disabled ?? true).catch(() => true);
  if (locked) { await page.waitForTimeout(20000); continue; }
  ok = await submit(page);
  if (!ok) { ok = await submit(page); }
  if (!ok) await page.waitForTimeout(6000);
}

if (!ok) { await browser.close(); console.error('router login: failed'); process.exit(1); }

// Verify the session can actually load a page before saving it.
await page.goto(`${BASE}/cgi-bin/index.asp`, { waitUntil: 'domcontentloaded' }).catch(() => {});
const good = await page.evaluate(() => /frameset/i.test(document.documentElement.outerHTML)).catch(() => false);
const state = await ctx.storageState();
const cookies = state.cookies.filter((c) => c.name === 'SESSIONID' || c.name === 'md5');
await browser.close();

if (!good || cookies.length < 2) { console.error('router login: session did not verify'); process.exit(1); }

fs.mkdirSync(path.dirname(OUT), { recursive: true });
fs.writeFileSync(OUT, JSON.stringify({ saved_at: new Date().toISOString(), base: BASE, cookies }));
fs.chmodSync(OUT, 0o600);
console.log(`router login: ok cookies=${cookies.map((c) => c.name).join(',')} state=${OUT}`);
