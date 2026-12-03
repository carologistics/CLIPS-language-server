/**
 * @file Declaration files without a workspace folder: .clpd files in the
 * open file's folder and above are found and with a client that reports no
 * file changes the server notices a .clpd written on disk itself.
 */

import { spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createMessageConnection, StreamMessageReader, StreamMessageWriter } from 'vscode-jsonrpc/node.js';

/** The built server. */
const serverPath = fileURLToPath(new URL('../dist/server.js', import.meta.url));

const dir = mkdtempSync(join(tmpdir(), 'clips-noroot-'));
mkdirSync(join(dir, 'pkg', 'clips'), { recursive: true });
writeFileSync(join(dir, 'host.clpd'), '(defudf host-above "*" 1 1)\n');
const rulesPath = join(dir, 'pkg', 'clips', 'rules.clp');
const rulesText = '(defrule r => (host-above 1) (host-later 2))\n';
writeFileSync(rulesPath, rulesText);
const rulesUri = pathToFileURL(rulesPath).href;

const child = spawn(process.execPath, [serverPath, '--stdio'], { stdio: ['pipe', 'pipe', 'pipe'] });
child.stderr.on('data', (chunk) => process.stderr.write(`[server stderr] ${chunk}`));
const connection = createMessageConnection(new StreamMessageReader(child.stdout), new StreamMessageWriter(child.stdin));
/** Latest diagnostics of rules.clp. */
let latest = null;
/** Called on each publish of rules.clp. */
let onPublish = () => {};
connection.onNotification('textDocument/publishDiagnostics', (p) => {
  if (p.uri !== rulesUri) return;
  latest = p.diagnostics;
  onPublish();
});
connection.listen();

let failures = 0;
/**
 * Prints a check.
 *
 * @param label - What is checked.
 * @param ok - Whether it holds.
 * @param detail - Shown on failure.
 */
function check(label, ok, detail = '') {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${label}${ok ? '' : `  ${detail}`}`);
  if (!ok) failures++;
}

/**
 * Waits until the diagnostics satisfy `test` or the timeout.
 *
 * @param test - Condition on the diagnostics.
 * @param ms - Timeout.
 * @returns Whether it was met.
 */
function waitFor(test, ms = 3000) {
  return new Promise((resolve) => {
    if (latest && test(latest)) return resolve(true);
    const timer = setTimeout(() => resolve(false), ms);
    onPublish = () => {
      if (latest && test(latest)) {
        clearTimeout(timer);
        resolve(true);
      }
    };
  });
}

/** The names flagged as unknown functions. */
const unknown = (diagnostics) => diagnostics.filter((d) => d.code === 'clips(function-unknown)').map((d) => d.message);

try {
  // No folders and no watcher capability, like Neovim without a root on Linux.
  await connection.sendRequest('initialize', { processId: process.pid, rootUri: null, capabilities: {} });
  connection.sendNotification('initialized', {});
  connection.sendNotification('textDocument/didOpen', { textDocument: { uri: rulesUri, languageId: 'clips', version: 1, text: rulesText } });

  const foundAbove = await waitFor((d) => !unknown(d).some((m) => m.includes('host-above')) && unknown(d).some((m) => m.includes('host-later')));
  check('a .clpd two folders above the open file declares its functions', foundAbove, JSON.stringify(latest && unknown(latest)));

  writeFileSync(join(dir, 'pkg', 'later.clpd'), '(defudf host-later "*" 1 1)\n');
  const seenNew = await waitFor((d) => unknown(d).length === 0);
  check('a .clpd written later is noticed without a client file event', seenNew, JSON.stringify(latest && unknown(latest)));

  rmSync(join(dir, 'host.clpd'));
  const seenDelete = await waitFor((d) => unknown(d).some((m) => m.includes('host-above')));
  check('a deleted .clpd no longer declares its functions', seenDelete, JSON.stringify(latest && unknown(latest)));
} finally {
  await connection.sendRequest('shutdown').catch(() => undefined);
  connection.sendNotification('exit');
  child.kill();
  rmSync(dir, { recursive: true, force: true });
}

console.log(failures ? `\n${failures} check(s) FAILED` : '\nall no-root declaration checks passed');
process.exit(failures ? 1 : 0);
