import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, readFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { buildStaticAssetManifest } from '../lib/core/asset-version.mjs';

const chrome = process.env.CHROME_BIN || ['/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser'].find(existsSync);

test('mobile browser: painted quota follows the latest target, including mid-transition updates', {
  skip: !chrome && 'Set CHROME_BIN to a Chromium executable to check actual layout',
}, async t => {
  const profile = await mkdtemp(join(tmpdir(), 'beszel-meter-test-'));
  t.after(() => rm(profile, { recursive: true, force: true, maxRetries: 3 }));
  const { assets } = buildStaticAssetManifest(fileURLToPath(new URL('../public', import.meta.url)));
  const pages = new Map([['/', ['text/html', `<!doctype html><meta charset="utf-8">
    <link rel="stylesheet" href="/_agy/styles.css"><div id="agy-usage-host" style="width:390px"></div>
    <script type="module" src="/meters.mjs"></script>`]],
    ['/meters.mjs', ['application/javascript', readFileSync(new URL('./browser/meters.mjs', import.meta.url))]]]);
  for (const [url, item] of assets) pages.set(url, [item.type, readFileSync(item.filePath)]);
  const server = createServer((req, res) => {
    const page = pages.get(req.url);
    if (!page) return res.writeHead(404).end();
    res.writeHead(200, { 'Content-Type': page[0] }).end(page[1]);
  });
  t.after(() => { server.closeAllConnections(); server.close(); });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { stdout } = await promisify(execFile)(chrome, [
    '--headless', '--disable-gpu', '--password-store=basic', '--no-first-run', '--disable-background-networking', '--disable-extensions',
    `--user-data-dir=${profile}`, '--window-size=430,932', '--dump-dom', `http://127.0.0.1:${server.address().port}/`,
  ], { timeout: 15_000 });
  assert.match(stdout, /<body>METERS_OK<\/body>/);
});
