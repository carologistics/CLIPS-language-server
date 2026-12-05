/**
 * @file VS Code client: starts the CLIPS language server with the system
 * Node.js over stdio for CLIPS documents.
 *
 * The server is run with a separately installed `node` rather than VS Code's
 * built-in Electron runtime, because the native tree-sitter bindings can
 * crash (SIGSEGV) under Electron.
 *
 * In a packaged extension the server lies in `server/` next to this file's
 * folder (see scripts/stage-server.mjs). When the extension is run from the
 * repository (F5), the server built in the repository root is used instead.
 */

import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import * as path from 'node:path';
import { window, workspace, type ExtensionContext } from 'vscode';
import {
  LanguageClient,
  type LanguageClientOptions,
  type ServerOptions
} from 'vscode-languageclient/node';

/** Oldest Node.js major version the server runs on. */
const MIN_NODE_MAJOR = 20;

/** The running client, stopped in {@link deactivate}. */
let client: LanguageClient | undefined;

/**
 * Finds the server script: the bundled copy if there is one, otherwise the
 * build in the repository root.
 *
 * @param context - The extension context.
 * @returns The absolute path of `server.js`.
 */
function serverModulePath(context: ExtensionContext): string {
  const bundled = context.asAbsolutePath(path.join('server', 'dist', 'server.js'));
  return existsSync(bundled) ? bundled : context.asAbsolutePath(path.join('..', 'dist', 'server.js'));
}

/**
 * Checks that `node` can be started and is recent enough.
 *
 * @param node - The command or path from the `clips.server.nodePath` setting.
 * @returns An error message or undefined if the version is fine.
 */
function checkNode(node: string): string | undefined {
  const result = spawnSync(node, ['--version'], { encoding: 'utf8' });
  if (result.error || result.status !== 0) {
    return `CLIPS: could not start Node.js ("${node}"). Install Node.js ${MIN_NODE_MAJOR} or later `
      + 'or set "clips.server.nodePath" to the full path of the node executable.';
  }
  const version = result.stdout.trim();
  const major = Number(/^v(\d+)/.exec(version)?.[1]);
  if (!(major >= MIN_NODE_MAJOR)) {
    return `CLIPS: the language server needs Node.js ${MIN_NODE_MAJOR} or later, but "${node}" is ${version}. `
      + 'Update Node.js or set "clips.server.nodePath" to a newer one.';
  }
  return undefined;
}

/**
 * Starts the language server.
 *
 * @param context - The extension context, used to find the server.
 */
export function activate(context: ExtensionContext): void {
  const serverModule = serverModulePath(context);
  const node = workspace.getConfiguration('clips').get<string>('server.nodePath') || 'node';

  const problem = checkNode(node);
  if (problem) {
    void window.showErrorMessage(problem);
    return;
  }

  const serverOptions: ServerOptions = {
    run: {
      command: node,
      args: [serverModule, '--stdio']
    },
    debug: {
      command: node,
      args: ['--nolazy', '--inspect=6009', serverModule, '--stdio']
    }
  };

  const clientOptions: LanguageClientOptions = {
    // No file watcher here; the server registers its own.
    documentSelector: [{ scheme: 'file', language: 'clips' }]
  };

  client = new LanguageClient(
    'clipsLanguageServer',
    'CLIPS Language Server',
    serverOptions,
    clientOptions
  );

  void client.start();
}

/**
 * Stops the language server.
 *
 * @returns Resolves when the server has stopped.
 */
export function deactivate(): Thenable<void> | undefined {
  return client?.stop();
}
