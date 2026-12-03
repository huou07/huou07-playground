// Minifies the release copy of the web shell.
//
// The repository keeps readable sources: this project has no bundler, and a
// checked-in minified file would be the only copy anyone could debug. The
// packaged artifact is different — it is what a phone downloads over 4G, and
// Brotli still leaves around 30% on the table for unminified JavaScript.
//
// Usage: node tools/minify-web-assets.mjs <static-dir>
// Falls back to an unchanged copy when terser is unavailable, and says so, so a
// build machine without node tooling still produces a working package.

import { execFileSync, spawnSync } from 'node:child_process';
import { readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';

const root = resolve(process.argv[2] ?? '');
if (!process.argv[2] || !statSync(root).isDirectory()) {
  console.error('usage: node tools/minify-web-assets.mjs <static-dir>');
  process.exit(2);
}

// Vendored libraries are already minified, and rewriting a third-party bundle
// would break its license and its source map story.
const VENDOR = 'vendor/';

function files(directory) {
  const out = [];
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) out.push(...files(path));
    else out.push(path);
  }
  return out;
}

const terser = spawnSync('terser', ['--version'], { encoding: 'utf8' });
if (terser.status !== 0) {
  console.warn('minify: terser is not installed; shipping the readable sources unchanged.');
  process.exit(0);
}

let saved = 0;
for (const path of files(root)) {
  const name = relative(root, path);
  if (!name.endsWith('.js') || name.startsWith(VENDOR)) continue;
  const before = readFileSync(path);
  let after;
  try {
    after = execFileSync('terser', [path, '--compress', '--mangle', '--ecma', '2020'], {
      encoding: 'utf8',
      maxBuffer: 32 * 1024 * 1024,
    });
  } catch (error) {
    // A minifier that cannot parse a file is a broken package waiting to happen.
    console.error(`minify: terser failed on ${name}: ${error.message}`);
    process.exit(1);
  }
  const bytes = Buffer.from(after, 'utf8');
  if (bytes.length >= before.length) continue;
  writeFileSync(path, bytes);
  saved += before.length - bytes.length;
  console.log(`minify: ${name} ${before.length} -> ${bytes.length}`);
}
console.log(`minify: ${saved} bytes removed before compression`);
