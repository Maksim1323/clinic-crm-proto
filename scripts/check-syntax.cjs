'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const ROOT = path.resolve(__dirname, '..');
const SCAN_DIRS = ['apps/api/src', 'apps/web/js', 'scripts', 'tests'];
const EXTENSIONS = new Set(['.js', '.cjs', '.mjs']);

function collectJavaScriptFiles(directory, files = []) {
  if (!fs.existsSync(directory)) return files;
  const entries = fs.readdirSync(directory, { withFileTypes: true })
    .sort((left, right) => left.name.localeCompare(right.name));

  for (const entry of entries) {
    const filename = path.join(directory, entry.name);
    if (entry.isDirectory()) {
      collectJavaScriptFiles(filename, files);
    } else if (entry.isFile() && EXTENSIONS.has(path.extname(entry.name))) {
      files.push(filename);
    }
  }
  return files;
}

const files = [];
for (const entry of fs.readdirSync(ROOT, { withFileTypes: true })) {
  if (entry.isFile() && EXTENSIONS.has(path.extname(entry.name))) {
    files.push(path.join(ROOT, entry.name));
  }
}
for (const directory of SCAN_DIRS) {
  collectJavaScriptFiles(path.join(ROOT, directory), files);
}
files.sort((left, right) => left.localeCompare(right));

let failures = 0;
for (const filename of files) {
  const result = spawnSync(process.execPath, ['--check', filename], {
    cwd: ROOT,
    encoding: 'utf8',
  });
  if (result.status === 0) continue;

  failures += 1;
  console.error(`Syntax check failed: ${path.relative(ROOT, filename)}`);
  if (result.stdout) process.stderr.write(result.stdout);
  if (result.stderr) process.stderr.write(result.stderr);
  if (result.error) console.error(result.error.message);
}

if (failures > 0) {
  console.error(`Syntax check failed for ${failures} of ${files.length} JavaScript files.`);
  process.exitCode = 1;
} else {
  console.log(`Syntax OK: ${files.length} JavaScript files.`);
}
