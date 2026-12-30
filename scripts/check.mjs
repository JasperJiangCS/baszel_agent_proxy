import { execFileSync } from 'node:child_process';
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function collectFiles(dir, extList) {
  const fullDir = path.join(ROOT, dir);
  const results = [];
  const entries = readdirSync(fullDir, { withFileTypes: true }).sort((a, b) =>
    a.name.localeCompare(b.name)
  );
  for (const entry of entries) {
    const abs = path.join(fullDir, entry.name);
    if (entry.isDirectory()) {
      results.push(...collectFiles(path.join(dir, entry.name), extList));
    } else if (entry.isFile() && extList.some((ext) => entry.name.endsWith(ext))) {
      results.push(abs);
    }
  }
  return results;
}

const publicJsFiles = collectFiles('public', ['.js']);
const stylesheets = collectFiles('public', ['.css']);
const jsTargets = [
  path.join(ROOT, 'server.mjs'),
  ...collectFiles('lib', ['.mjs']),
  ...publicJsFiles,
  ...collectFiles('scripts', ['.mjs']),
  ...collectFiles('test', ['.mjs']),
];

const errors = [];

for (const file of jsTargets) {
  try {
    execFileSync(process.execPath, ['--check', file], { stdio: 'pipe' });
  } catch (err) {
    errors.push(
      `Syntax check failed for ${path.relative(ROOT, file)}: ${err.stderr?.toString() || err.message}`
    );
  }
}

const forbiddenFrontendPatterns = [
  { name: 'native dialog (prompt/confirm/alert)', re: /(?:window\.)?\b(?:prompt|confirm|alert)\s*\(/ },
  { name: 'eval()', re: /\beval\s*\(/ },
  { name: 'new Function()', re: /\bnew\s+Function\b/ },
  { name: 'console.log()', re: /\bconsole\.log\s*\(/ },
];

for (const file of publicJsFiles) {
  const src = readFileSync(file, 'utf8');
  // New views must use the shared controls, or they silently lose motion,
  // pending-state behavior and keyboard navigation on rerenders.
  if (file !== path.join(ROOT, 'public/ui/controls.js') &&
      /class="agy-(?:seg(?:-btn)?|switch|fold-button|variant-btn)(?: |")|role="switch"/.test(src)) {
    errors.push(`Use ui/controls.js instead of private controls in ${path.relative(ROOT, file)}`);
  }
  for (const rule of forbiddenFrontendPatterns) {
    if (rule.re.test(src)) {
      errors.push(`Forbidden ${rule.name} found in ${path.relative(ROOT, file)}`);
    }
  }
}

// Check every stylesheet in the recursive manifest.
for (const cssPath of stylesheets) {
  const css = readFileSync(cssPath, 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
  for (const [, specifier] of css.matchAll(/@import\s+(?:url\(\s*)?['"]([^'"]+)['"]/g)) {
    if (!stylesheets.includes(path.resolve(path.dirname(cssPath), specifier))) {
      errors.push(`Missing local stylesheet ${specifier} imported by ${path.relative(ROOT, cssPath)}`);
    }
  }
  const cssStripped = css
    .replace(/"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'/g, '""');
  let braceDepth = 0;
  for (const ch of cssStripped) {
    if (ch === '{') braceDepth++;
    else if (ch === '}') braceDepth--;
    if (braceDepth < 0) {
      errors.push('Unmatched closing brace } in ' + path.relative(ROOT, cssPath));
      break;
    }
  }
  if (braceDepth > 0) {
    errors.push(`Unclosed brace { (${braceDepth}) in ${path.relative(ROOT, cssPath)}`);
  }
}

// Verify /_agy/health handler remains strictly zero-PII and source contains no personal user home paths.
const serverSrc = readFileSync(path.join(ROOT, 'server.mjs'), 'utf8');
const healthMatch = serverSrc.match(/pathname === '\/_agy\/health'[\s\S]*?return;\s*\}/);
if (!healthMatch) {
  errors.push('Could not locate /_agy/health route handler in server.mjs');
} else if (/accountEmail|\.label\b/.test(healthMatch[0])) {
  errors.push('/_agy/health handler must not expose accountEmail or custom profile labels');
}

for (const file of jsTargets) {
  if (file === path.join(ROOT, 'scripts', 'check.mjs')) continue;
  const src = readFileSync(file, 'utf8');
  if (/\/home\/hejunjiang/.test(src)) {
    errors.push(`Hardcoded personal home path found in ${path.relative(ROOT, file)}`);
  }
}

if (errors.length > 0) {
  console.error('Check failed:\n' + errors.map((e) => `  - ${e}`).join('\n'));
  process.exit(1);
}

console.log(
  `Check passed: ${jsTargets.length} JS/MJS files syntax-checked, CSS balanced, frontend & health hygiene verified.`
);
