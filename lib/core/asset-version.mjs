import crypto from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';

function collectStaticEntries(rootDir, relDir = '') {
  const fullDir = relDir ? path.join(rootDir, relDir) : rootDir;
  const entries = readdirSync(fullDir, { withFileTypes: true }).sort((a, b) =>
    a.name.localeCompare(b.name)
  );
  const out = [];
  for (const entry of entries) {
    const nextRel = relDir ? `${relDir}/${entry.name}` : entry.name;
    const abs = path.join(rootDir, nextRel);
    if (entry.isDirectory()) {
      out.push(...collectStaticEntries(rootDir, nextRel));
    } else if (entry.isFile() && /\.(?:js|css)$/i.test(entry.name)) {
      out.push({ rel: nextRel.replace(/\\/g, '/'), abs });
    }
  }
  return out;
}

/**
 * Discovers all `.js` / `.css` assets under `public/` recursively and computes a
 * deterministic short hash so long-lived browser tabs can detect proxy updates.
 */
export function buildStaticAssetManifest(publicDir) {
  const files = collectStaticEntries(publicDir);
  const hash = crypto.createHash('sha256');
  const assets = new Map();

  for (const { rel, abs } of files) {
    const content = readFileSync(abs);
    hash.update(rel);
    hash.update('\0');
    hash.update(content);
    hash.update('\0');
    const type = rel.endsWith('.css')
      ? 'text/css; charset=utf-8'
      : 'application/javascript; charset=utf-8';
    assets.set(`/_agy/${rel}`, { filePath: abs, type });
  }

  return {
    version: hash.digest('hex').slice(0, 12),
    assets,
  };
}
