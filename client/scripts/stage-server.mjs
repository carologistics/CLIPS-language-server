/**
 * @file Copies the built server (dist, data and its runtime dependencies)
 * into client/server/ so that `vsce package` puts it into the extension.
 * The native modules are kept for this platform only, so the package only
 * works here. Run `npm run build` in the repository root first.
 */

import { execSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const clientDir = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const rootDir = resolve(clientDir, '..');
const outDir = join(clientDir, 'server');

if (!existsSync(join(rootDir, 'dist', 'server.js'))) {
  console.error('dist/server.js is missing; run `npm run build` in the repository root first.');
  process.exit(1);
}

rmSync(outDir, { recursive: true, force: true });
mkdirSync(join(outDir, 'dist'), { recursive: true });
mkdirSync(join(outDir, 'data'), { recursive: true });

for (const file of readdirSync(join(rootDir, 'dist'))) {
  if (file.endsWith('.js')) cpSync(join(rootDir, 'dist', file), join(outDir, 'dist', file));
}
cpSync(join(rootDir, 'data', 'builtins.json'), join(outDir, 'data', 'builtins.json'));

// file: dependencies are relative to the repository root. Making them absolute
// lets them resolve from server/ too.
const rootPkg = JSON.parse(readFileSync(join(rootDir, 'package.json'), 'utf8'));
const dependencies = Object.fromEntries(
  Object.entries(rootPkg.dependencies).map(([name, spec]) =>
    [name, spec.startsWith('file:') ? `file:${resolve(rootDir, spec.slice(5))}` : spec])
);
writeFileSync(join(outDir, 'package.json'), JSON.stringify({
  name: 'clips-language-server-bundled',
  private: true,
  type: rootPkg.type,
  main: 'dist/server.js',
  dependencies
}, null, 2) + '\n');

// `--install-links` copies file: dependencies instead of linking them, so the
// .vsix contains the grammar itself and not a link to a folder on this machine.
execSync('npm install --omit=dev --install-links --no-audit --no-fund --no-package-lock', {
  cwd: outDir,
  stdio: 'inherit'
});

// tree-sitter ships prebuilt modules for all platforms. Only this one is needed.
const platform = `${process.platform}-${process.arch}`;
for (const pkg of readdirSync(join(outDir, 'node_modules'))) {
  const prebuilds = join(outDir, 'node_modules', pkg, 'prebuilds');
  if (!existsSync(prebuilds)) continue;
  for (const dir of readdirSync(prebuilds)) {
    if (dir !== platform) rmSync(join(prebuilds, dir), { recursive: true, force: true });
  }
}

console.log(`Server staged in ${outDir}`);
