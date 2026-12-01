// Report router state using the stored session from login.mjs.
//
// `nat` lists the IPv4 virtual-server (port forward) rules and `wan` prints the
// WAN summary table. Both only read; nothing here changes the configuration.
import { createRequire } from 'node:module';
import fs from 'node:fs';

const require = createRequire(process.env.PLAYWRIGHT_BASE || '/home/huou07/Projects/TurtleShell/package.json');
const { chromium } = require('playwright');

const BASE = process.env.ROUTER_URL || 'https://192.168.1.1';
const STATE = '/var/lib/ts-router/state.json';
const what = process.argv[2];

if (!fs.existsSync(STATE)) { console.error('no stored session; run: sudo -n ts-router login'); process.exit(2); }

const browser = await chromium.launch({ executablePath: '/usr/bin/chromium', args: ['--no-sandbox', '--disable-dev-shm-usage'] });
const ctx = await browser.newContext({ ignoreHTTPSErrors: true, storageState: STATE });
const page = await ctx.newPage();

if (what === 'nat') {
  await page.goto(`${BASE}/cgi-bin/adv_nat_virsvr.asp`, { waitUntil: 'networkidle' });
  await page.waitForTimeout(1500);
  const fr = page.frames().find((f) => /virsvr_table/.test(f.url()));
  if (!fr) {
    const body = await page.content();
    console.log(/401/.test(body) || body.length < 500 ? 'SESSION_EXPIRED (run: sudo -n ts-router login)' : 'no NAT frame');
    await browser.close(); process.exit(/401/.test(body) || body.length < 500 ? 3 : 0);
  }
  const rows = await fr.evaluate(() => [...document.querySelectorAll('tr')]
    .map((tr) => [...tr.children].map((c) => (c.textContent || '').trim()))
    .filter((td) => td.length >= 6 && /^\d+$/.test(td[0]) && td[1] !== 'N/A'));
  if (rows.length === 0) console.log('IPv4 port forwards: none');
  else {
    console.log('index  proto-port  local');
    for (const r of rows) console.log(`${r[0].padEnd(6)} ${r[1].padEnd(10)} ${r[3]}`);
  }
} else if (what === 'wan') {
  await page.goto(`${BASE}/cgi-bin/status_wan_summary.asp`, { waitUntil: 'networkidle' });
  await page.waitForTimeout(1200);
  const text = await page.evaluate(() => document.body.innerText).catch(async () => page.content());
  const lines = text.split('\n').map((l) => l.trim()).filter(Boolean).filter((l) => !/^(WAN Summary|.*Status.*)$/i.test(l));
  console.log(lines.slice(0, 25).join('\n'));
}

await browser.close();
