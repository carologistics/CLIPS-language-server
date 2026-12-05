/**
 * @file Packages the extension. By default for the platform this runs on, e.g.
 * clips-language-client-linux-x64-0.9.0.vsix, because the grammar's native
 * module in server/ is built for this platform only. With --universal the
 * package has no target. CI uses it after adding the modules of all platforms.
 */

import { execSync } from 'node:child_process';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const universal = process.argv.includes('--universal');
const target = universal ? '' : ` --target ${process.platform}-${process.arch}`;
execSync(`npx vsce package${target} --skip-license --allow-missing-repository`, {
  cwd: resolve(dirname(fileURLToPath(import.meta.url)), '..'),
  stdio: 'inherit'
});
