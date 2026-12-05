/**
 * @file Packages the extension for the platform this runs on, e.g.
 * clips-language-server-linux-x64-0.9.0.vsix. The target is set because the
 * native modules in server/ are built for this platform only, so VS Code
 * refuses to install the package anywhere else.
 */

import { execSync } from 'node:child_process';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const target = `${process.platform}-${process.arch}`;
execSync(`npx vsce package --target ${target} --skip-license --allow-missing-repository`, {
  cwd: resolve(dirname(fileURLToPath(import.meta.url)), '..'),
  stdio: 'inherit'
});
