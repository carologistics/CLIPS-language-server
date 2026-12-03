/**
 * @file Revalidation: an edit re-checks exactly the other files that use a
 * changed definition. templates.clp and classes.clp define and rules.clp
 * and objects.clp use them (objects.clp an inherited slot via a subclass).
 */

import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createMessageConnection, StreamMessageReader, StreamMessageWriter } from 'vscode-jsonrpc/node.js';

/** The built server. */
const serverPath = fileURLToPath(new URL('../dist/server.js', import.meta.url));

/** The workspace files. */
const SOURCES = {
  'templates.clp': '(deftemplate person\n  (slot name))\n\n(deffunction greet (?who)\n  (printout t "hi " ?who crlf))\n',
  'classes.clp': '(defclass Base (is-a USER)\n  (slot color))\n\n(defclass Derived (is-a Base))\n',
  'rules.clp': '(defrule welcome\n  (person (name ?n))\n  =>\n  (greet ?n))\n',
  'objects.clp': '(defrule paint\n  (object (is-a Derived) (color ?c))\n  =>\n  (printout t ?c crlf))\n'
};

/**
 * Resolves after `ms` milliseconds.
 *
 * @param ms - The delay.
 * @returns The promise.
 */
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

let failures = 0;
/**
 * Records one check.
 *
 * @param name - What is checked.
 * @param ok - Whether it holds.
 * @param detail - Shown when it fails.
 */
function check(name, ok, detail = '') {
  if (ok) console.log(`ok    ${name}`);
  else {
    failures++;
    console.log(`FAIL  ${name}  ${detail}`);
  }
}

const dir = mkdtempSync(join(tmpdir(), 'clips-revalidation-'));
const uris = {};
for (const [name, text] of Object.entries(SOURCES)) {
  writeFileSync(join(dir, name), text);
  uris[name] = pathToFileURL(join(dir, name)).href;
}

const proc = spawn(process.execPath, [serverPath, '--stdio'], { stdio: ['pipe', 'pipe', 'inherit'] });
const conn = createMessageConnection(new StreamMessageReader(proc.stdout), new StreamMessageWriter(proc.stdin));
/** Latest diagnostics and publish counts per URI. */
const latest = new Map();
const counts = new Map();
let revalidated = 0;
let indexed = false;
conn.onNotification('textDocument/publishDiagnostics', (p) => {
  latest.set(p.uri, p.diagnostics);
  counts.set(p.uri, (counts.get(p.uri) ?? 0) + 1);
});
conn.onNotification('clips/revalidated', () => revalidated++);
conn.onNotification('window/logMessage', (p) => {
  if (/^Indexed \d+/.test(p.message)) indexed = true;
});
conn.onRequest('workspace/configuration', (p) => p.items.map(() => ({})));
conn.onRequest('client/registerCapability', () => null);
conn.listen();

/**
 * Codes of a file's latest diagnostics, sorted.
 *
 * @param name - The file name.
 * @returns The codes.
 */
const codes = (name) => (latest.get(uris[name]) ?? []).map((d) => String(d.code)).sort().join(',');

/**
 * Replaces a file's text and waits until the server is done re-checking.
 *
 * @param name - The file name.
 * @param text - The new text.
 * @returns The other files the server re-published.
 */
let version = 1;
async function change(name, text) {
  const before = new Map(counts);
  const done = revalidated;
  conn.sendNotification('textDocument/didChange', { textDocument: { uri: uris[name], version: ++version }, contentChanges: [{ text }] });
  while (revalidated === done) await sleep(5);
  return Object.keys(SOURCES).filter((n) => n !== name && (counts.get(uris[n]) ?? 0) > (before.get(uris[n]) ?? 0));
}

try {
  await conn.sendRequest('initialize', {
    processId: process.pid,
    rootUri: pathToFileURL(dir).href,
    workspaceFolders: [{ uri: pathToFileURL(dir).href, name: 'w' }],
    capabilities: { workspace: { configuration: true, workspaceFolders: true } }
  });
  conn.sendNotification('initialized', {});
  while (!indexed) await sleep(10);
  for (const [name, text] of Object.entries(SOURCES)) {
    conn.sendNotification('textDocument/didOpen', { textDocument: { uri: uris[name], languageId: 'clips', version: 1, text } });
  }
  await sleep(500);
  const initial = Object.fromEntries(Object.keys(SOURCES).map((n) => [n, codes(n)]));
  check('no unknown names at the start', !/unknown/.test(Object.values(initial).join(',')), JSON.stringify(initial));

  // A body edit changes no definition: nothing else is re-checked.
  let others = await change('templates.clp', SOURCES['templates.clp'].replace('"hi "', '"hello "'));
  check('body edit re-checks no other file', others.length === 0, others.join(','));

  // Renaming the template re-checks the file that uses it and only that one.
  others = await change('templates.clp', SOURCES['templates.clp'].replace('person', 'human'));
  check('template rename re-checks only rules.clp', others.join() === 'rules.clp', others.join(','));
  check('rules.clp reports the unknown template', /template-unknown/.test(codes('rules.clp')), codes('rules.clp'));
  others = await change('templates.clp', SOURCES['templates.clp']);
  check('undoing the rename clears it', codes('rules.clp') === initial['rules.clp'], codes('rules.clp'));

  // A function's parameters are read by arity checks elsewhere.
  others = await change('templates.clp', SOURCES['templates.clp'].replace('(?who)', '(?who ?how)'));
  check('parameter change re-checks rules.clp', others.includes('rules.clp'), others.join(','));
  check('rules.clp reports the arity', codes('rules.clp') !== initial['rules.clp'], codes('rules.clp'));
  await change('templates.clp', SOURCES['templates.clp']);

  // objects.clp reaches Base's slot only through Derived, but is still re-checked.
  others = await change('classes.clp', SOURCES['classes.clp'].replace('\n  (slot color)', ''));
  check('class change re-checks a file using a subclass', others.includes('objects.clp'), others.join(','));
  await change('classes.clp', SOURCES['classes.clp']);

  // Renaming the class objects.clp names makes it unknown there.
  others = await change('classes.clp', SOURCES['classes.clp'].replace('defclass Derived', 'defclass Derived2'));
  check('class rename re-checks objects.clp', others.includes('objects.clp'), others.join(','));
  check('objects.clp reports the unknown class', /class-unknown/.test(codes('objects.clp')), codes('objects.clp'));
  await change('classes.clp', SOURCES['classes.clp']);
  check('undoing the class rename restores objects.clp', codes('objects.clp') === initial['objects.clp'], codes('objects.clp'));

  // Renaming a rule changes no name other files use.
  others = await change('rules.clp', SOURCES['rules.clp'].replace('welcome', 'greeting'));
  check('rule rename re-checks no other file', others.length === 0, others.join(','));
} finally {
  await conn.sendRequest('shutdown').catch(() => undefined);
  conn.sendNotification('exit');
  proc.kill();
  rmSync(dir, { recursive: true, force: true });
}

console.log(failures === 0 ? 'all revalidation checks passed' : `${failures} check(s) failed`);
process.exit(failures === 0 ? 0 : 1);
