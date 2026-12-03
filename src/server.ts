#!/usr/bin/env node
/**
 * @file Server entry point: LSP connection, capabilities and handlers.
 * A changed file is re-checked at once. Other files are re-checked only if
 * its definition signature changed (see signature.ts) and they use a changed
 * name, one per event-loop turn, so requests are answered in between.
 */

import {
  CodeActionKind,
  createConnection,
  DidChangeConfigurationNotification,
  DidChangeWatchedFilesNotification,
  ProposedFeatures,
  TextDocuments,
  TextDocumentSyncKind,
  type CodeAction,
  type CodeActionParams,
  type CompletionItem,
  type CompletionParams,
  type DefinitionParams,
  type Diagnostic,
  type DidChangeWatchedFilesParams,
  type DocumentSymbol,
  type DocumentSymbolParams,
  type Hover,
  type HoverParams,
  type InitializeParams,
  type InitializeResult,
  type Location,
  type SymbolInformation,
  type WorkspaceSymbolParams
} from 'vscode-languageserver/node.js';
import { TextDocument } from 'vscode-languageserver-textdocument';
import { superclassNames } from './classes.js';
import { provideCodeActions } from './codeActions.js';
import { provideCompletion, resolveCompletionItem, type CompletionData } from './completion.js';
import { collectDeclarationDiagnostics } from './declarationDiagnostics.js';
import { DeclarationWatcher } from './declarationWatcher.js';
import { declarationApplies, isDeclarationFile } from './declarations.js';
import { provideDefinition } from './definitions.js';
import { collectSemanticDiagnostics, type ProgramContext } from './diagnostics.js';
import { provideHover } from './hover.js';
import { buildLoadGraph, programFiles, type LoadGraph } from './loads.js';
import {
  collectSyntaxDiagnostics,
  getAllDocuments,
  getCompletionScope,
  getDeclarationFiles,
  getDeclarationTables,
  getGeneration,
  getScope,
  getSymbolTable,
  getText,
  getTree,
  parseDocument
} from './parsing.js';
import { compareSignatures, forgetTokens, signatureOf, tokensOf, type Signature, type SignatureChange } from './signature.js';
import { searchWorkspaceSymbols, toDocumentSymbols } from './symbolQueries.js';
import { mergeSymbolTables, type SymbolTable } from './symbolTable.js';
import { uriKey } from './uri.js';
import {
  addWorkspaceFolders,
  declarationWatchDirs,
  indexDeclarationsAbove,
  isIndexedFile,
  isOpen,
  markClosed,
  markOpen,
  removeWorkspaceFolders,
  syncFromDisk,
  workspaceFolderKeys,
  type IndexCount
} from './workspace.js';

/** The LSP connection; the transport comes from the command line (`--stdio`, `--node-ipc`, ...). */
const connection = createConnection(ProposedFeatures.all);
/** The open documents. */
const documents = new TextDocuments(TextDocument);

/** Workspace folders from `initialize`, indexed after `initialized`. */
let initialFolders: string[] = [];
/** Client sends `workspace/didChangeWorkspaceFolders`. */
let supportsFolderChanges = false;
/** Client answers `workspace/configuration`. */
let supportsConfiguration = false;
/** Client allows registering for configuration changes. */
let supportsConfigurationRegistration = false;
/** Client allows registering file watchers. */
let supportsWatcherRegistration = false;
/** Our own .clpd watcher, if the client can't report file changes. */
let declarationWatcher: DeclarationWatcher | undefined;
/** Client renders Markdown in completion documentation. */
let completionMarkdown = false;
/** Client supports snippets. */
let completionSnippetSupport = false;
/** Client can create files in a workspace edit (for `externals.clpd`). */
let canCreateFiles = false;
/** `clips.completion.snippets`. */
let snippetsEnabled = true;
/** `clips.completion.unlinkedFiles`: other files' constructs for documents no load links to. */
let unlinkedFiles: 'include' | 'exclude' = 'include';

/** `clips.diagnostics.scope`: diagnostics for open files only, or for all indexed files. */
type DiagnosticsScope = 'openFiles' | 'workspace';
/** Current value of `clips.diagnostics.scope`. */
let diagnosticsScope: DiagnosticsScope = 'openFiles';

/**
 * The scope from a `clips` settings object.
 *
 * @param settings - The settings object, possibly malformed.
 * @returns The scope; `openFiles` for unknown values.
 */
function scopeFromSettings(settings: unknown): DiagnosticsScope {
  const value = (settings as { diagnostics?: { scope?: unknown } } | null | undefined)?.diagnostics?.scope;
  return value === 'workspace' ? 'workspace' : 'openFiles';
}

/**
 * Applies a `clips` settings object.
 *
 * @param settings - The settings object, possibly malformed.
 */
function applySettings(settings: unknown): void {
  diagnosticsScope = scopeFromSettings(settings);
  const completion = (settings as { completion?: { snippets?: unknown; unlinkedFiles?: unknown } } | null | undefined)?.completion;
  snippetsEnabled = completion?.snippets !== false;
  unlinkedFiles = completion?.unlinkedFiles === 'exclude' ? 'exclude' : 'include';
}

/**
 * Records the workspace folders and client capabilities.
 *
 * @param params - The initialize params; `workspaceFolders` or `rootUri` name the folders.
 * @returns The server's capabilities.
 */
connection.onInitialize((params: InitializeParams): InitializeResult => {
  if (params.workspaceFolders) {
    initialFolders = params.workspaceFolders.map((f) => f.uri);
  } else if (params.rootUri) {
    initialFolders = [params.rootUri];
  }
  supportsFolderChanges = !!params.capabilities.workspace?.workspaceFolders;
  supportsConfiguration = !!params.capabilities.workspace?.configuration;
  supportsConfigurationRegistration =
    !!params.capabilities.workspace?.didChangeConfiguration?.dynamicRegistration;
  supportsWatcherRegistration = !!params.capabilities.workspace?.didChangeWatchedFiles?.dynamicRegistration;
  completionMarkdown =
    params.capabilities.textDocument?.completion?.completionItem?.documentationFormat?.includes('markdown') ?? false;
  completionSnippetSupport = !!params.capabilities.textDocument?.completion?.completionItem?.snippetSupport;
  const workspaceEdit = params.capabilities.workspace?.workspaceEdit;
  canCreateFiles = !!workspaceEdit?.documentChanges && !!workspaceEdit.resourceOperations?.includes('create');

  return {
    capabilities: {
      textDocumentSync: TextDocumentSyncKind.Incremental,
      definitionProvider: true,
      hoverProvider: true,
      completionProvider: { triggerCharacters: ['(', '?', '['], resolveProvider: true },
      documentSymbolProvider: true,
      codeActionProvider: { codeActionKinds: [CodeActionKind.QuickFix] },
      workspaceSymbolProvider: true,
      workspace: {
        workspaceFolders: { supported: true, changeNotifications: true }
      }
    }
  };
});

/**
 * Registers for changes, then indexes the workspace in the background and
 * re-checks documents opened in the meantime.
 */
connection.onInitialized(async () => {
  connection.console.log('CLIPS language server started');

  if (supportsConfigurationRegistration) {
    await connection.client.register(DidChangeConfigurationNotification.type, undefined).catch(() => undefined);
  }
  if (supportsWatcherRegistration) {
    // Many clients only report file changes for watchers the server registers.
    await connection.client
      .register(DidChangeWatchedFilesNotification.type, { watchers: [{ globPattern: '**/*.{clp,CLP,clpd}' }] })
      .catch(() => undefined);
  }
  await loadConfiguration();

  if (supportsFolderChanges) {
    connection.workspace.onDidChangeWorkspaceFolders(async (event) => {
      removeWorkspaceFolders(event.removed.map((f) => f.uri));
      const count = await addWorkspaceFolders(event.added.map((f) => f.uri));
      connection.console.log(`Indexed ${describeCount(count)} from added workspace folder(s)`);
      declarationWatcher?.watch(declarationWatchDirs());
      revalidateEverything();
    });
  }

  if (!supportsWatcherRegistration) {
    declarationWatcher = new DeclarationWatcher((uris) => void handleFileChanges(uris));
    connection.console.log('The client reports no file changes: watching .clpd folders');
  }

  // Documents opened before indexing finishes are re-checked afterwards.
  void addWorkspaceFolders(initialFolders).then((count) => {
    connection.console.log(`Indexed ${describeCount(count)} in the workspace`);
    declarationWatcher?.watch(declarationWatchDirs());
    revalidateEverything();
  });
});

/**
 * The indexing log text, e.g. `12 .clp file(s) and 1 .clpd file(s)`.
 *
 * @param count - What was indexed.
 * @returns The text.
 */
function describeCount(count: IndexCount): string {
  return `${count.clp} .clp file(s) and ${count.clpd} .clpd file(s)`;
}

/**
 * Go to definition, across files.
 *
 * @param params - Document and position.
 * @returns The locations, or `null`.
 */
connection.onDefinition((params: DefinitionParams): Location[] | null => {
  const uri = params.textDocument.uri;
  const tree = getTree(uri);
  const scope = getScope(uri);
  if (!tree || !scope) return null;
  return provideDefinition(tree, scope, uri, params.position, getAllDocuments(), programFiles(currentLoadGraph().graph, uri)?.files);
});

/**
 * Hover, with usage counts over all indexed documents.
 *
 * @param params - Document and position.
 * @returns The hover, or `null`.
 */
connection.onHover((params: HoverParams): Hover | null => {
  const uri = params.textDocument.uri;
  const tree = getTree(uri);
  const scope = getScope(uri);
  if (!tree || !scope) return null;
  const documents = [...getAllDocuments()];
  const roots = documents.map((d) => d.tree.rootNode);
  const program = programFiles(currentLoadGraph().graph, uri);
  return provideHover(tree, scope, params.position, { uri, roots, documents, program });
});

/**
 * Completion, for open documents only.
 *
 * @param params - Document and position.
 * @returns The items.
 */
connection.onCompletion((params: CompletionParams): CompletionItem[] => {
  const document = documents.get(params.textDocument.uri);
  // In a program whose load graph is complete, offer only its files. With no
  // load links at all, follow clips.completion.unlinkedFiles. A program with a
  // computed load path may contain files we can't see, so filter nothing.
  const program = programFiles(currentLoadGraph().graph, params.textDocument.uri);
  const admit = program?.complete
    ? (other: string) => program.files.has(uriKey(other))
    : !program && unlinkedFiles === 'exclude'
      ? () => false
      : () => true;
  const scope = getCompletionScope(params.textDocument.uri, admit);
  if (!document || !scope) return [];
  return provideCompletion(document.getText(), document.offsetAt(params.position), params.position, scope, document.uri, {
    snippets: completionSnippetSupport && snippetsEnabled,
    unlinked: !program,
    linked: program && !program.complete ? program.files : undefined
  });
});

/**
 * Adds the hover card as the item's documentation.
 *
 * @param item - A completion item from this server.
 * @returns The item.
 */
connection.onCompletionResolve((item: CompletionItem): CompletionItem => {
  const data = item.data as CompletionData | undefined;
  if (!data) return item;
  const scope = getCompletionScope(data.uri);
  const roots = [...getAllDocuments()].map((d) => d.tree.rootNode);
  return resolveCompletionItem(item, scope, { uri: data.uri, roots }, completionMarkdown);
});

/**
 * Quick fixes (see `codeActions.ts`).
 *
 * @param params - Document, range and diagnostics.
 * @returns The quick fixes.
 */
connection.onCodeAction((params: CodeActionParams): CodeAction[] => {
  const uri = params.textDocument.uri;
  const tree = getTree(uri);
  const scope = getScope(uri);
  if (!tree || !scope) return [];
  // The fixes need each diagnostic's `data`. Some clients drop it, so fall
  // back to what we last published, matched by code and range.
  const known = lastDiagnostics.get(uriKey(uri)) ?? [];
  /** Same code and range. */
  const sameRange = (a: Diagnostic, b: Diagnostic) =>
    a.code === b.code && a.range.start.line === b.range.start.line && a.range.start.character === b.range.start.character &&
    a.range.end.line === b.range.end.line && a.range.end.character === b.range.end.character;
  const diagnostics = params.context.diagnostics.map((d) => (d.data !== undefined ? d : (known.find((k) => sameRange(k, d)) ?? d)));
  const documents = [...getAllDocuments()].map((d) => ({ uri: d.uri, tree: d.tree, text: getText(d.uri) ?? '' }));
  return provideCodeActions(diagnostics, {
    uri,
    tree,
    scope,
    documents,
    declarationFiles: getDeclarationFiles(uri),
    allDiagnostics: known,
    canCreateFiles
  });
});

/**
 * The document outline.
 *
 * @param params - The document.
 * @returns The outline.
 */
connection.onDocumentSymbol((params: DocumentSymbolParams): DocumentSymbol[] => {
  const table = getSymbolTable(params.textDocument.uri);
  return table ? toDocumentSymbols(table) : [];
});

/**
 * Symbol search over all indexed documents.
 *
 * @param params - The query.
 * @returns The matching symbols.
 */
connection.onWorkspaceSymbol((params: WorkspaceSymbolParams): SymbolInformation[] => {
  return searchWorkspaceSymbols(
    [...getAllDocuments()].map((d) => d.table),
    params.query
  );
});

/**
 * A .clp or .clpd file changed on disk. Closed files are re-read; open
 * files keep the editor's text.
 *
 * @param params - The file events.
 */
connection.onDidChangeWatchedFiles((params: DidChangeWatchedFilesParams) => handleFileChanges(params.changes.map((c) => c.uri)));

/**
 * Re-reads changed files and re-checks what they affect.
 *
 * @param uris - Files created, changed or deleted on disk.
 */
async function handleFileChanges(uris: string[]): Promise<void> {
  const affected = new Set<string>();
  let everything = false;
  for (const changed of uris) {
    if (!isIndexedFile(changed)) continue;
    // Created, changed and deleted are all handled by re-reading; a deleted file is dropped.
    const change = await trackChange(changed, () => syncFromDisk(changed));
    everything ||= change.everything;
    if (!change.everything) for (const uri of affectedBy(change, changed, true)) affected.add(uri);
  }
  if (everything) revalidateEverything();
  else enqueueRevalidation(affected);
}

/**
 * Parses an open document and publishes its diagnostics.
 *
 * @param document - The document.
 */
function validate(document: TextDocument): void {
  parseDocument(document.uri, document.getText());
  publish(document.uri, computeDiagnostics(document.uri));
}

/**
 * Syntax and semantic diagnostics of a cached document.
 *
 * @param uri - The document's URI.
 * @returns The diagnostics.
 */
function computeDiagnostics(uri: string): Diagnostic[] {
  const tree = getTree(uri);
  if (!tree) return [];
  const diagnostics = collectSyntaxDiagnostics(tree);
  const table = getSymbolTable(uri);
  if (table && isDeclarationFile(uri)) {
    // A .clpd file only gets its own checks, none of the program checks.
    const described = [...getAllDocuments()].filter((d) => !isDeclarationFile(d.uri) && declarationApplies(uri, d.uri));
    const dumps = getDeclarationFiles(uri)
      .filter((f) => f.generated !== null)
      .flatMap((f) => {
        const dumpTable = getSymbolTable(f.uri);
        return dumpTable ? [{ uri: f.uri, table: dumpTable }] : [];
      });
    diagnostics.push(...collectDeclarationDiagnostics(tree, table, described, dumps));
    return diagnostics;
  }
  const scope = getScope(uri);
  if (table && scope) {
    diagnostics.push(...collectSemanticDiagnostics(tree, table, uri, scope, programContext(uri, table)));
  }
  return diagnostics;
}

/** The load graph and tables by key, cached until a document changes. */
let loadGraphCache:
  | { generation: number; folders: string; graph: LoadGraph; tables: Map<string, SymbolTable> }
  | undefined;

/**
 * The load graph, rebuilt only when a document or the folders changed.
 *
 * @returns The graph and the symbol tables of the `.clp` files by key.
 */
function currentLoadGraph(): { graph: LoadGraph; tables: Map<string, SymbolTable> } {
  const folderKeys = workspaceFolderKeys();
  const folders = folderKeys.join('\n');
  const generation = getGeneration();
  if (loadGraphCache?.generation !== generation || loadGraphCache.folders !== folders) {
    const docs = [...getAllDocuments()].filter((d) => !isDeclarationFile(d.uri));
    loadGraphCache = {
      generation,
      folders,
      graph: buildLoadGraph(docs, folderKeys),
      tables: new Map(docs.map((d) => [uriKey(d.uri), d.table]))
    };
  }
  return loadGraphCache;
}

/**
 * A document's load calls and, if known, the other files of its program.
 *
 * @param uri - The document's URI.
 * @param table - Its own symbol table.
 * @returns The context for the program checks.
 */
function programContext(uri: string, table: SymbolTable): ProgramContext {
  const { graph, tables } = currentLoadGraph();
  const key = uriKey(uri);
  const loadCalls = graph.calls.get(key) ?? [];
  const declarations = getDeclarationFiles(uri);
  const program = programFiles(graph, uri);
  if (!program) return { loadCalls, declarations, program: null };

  const otherTables: SymbolTable[] = [];
  for (const file of program.files) {
    const other = file === key ? undefined : tables.get(file);
    if (other) otherTables.push(other);
  }
  // Host declarations apply to every program in their folder, so they are
  // never "not loaded".
  const scope = program.complete ? mergeSymbolTables(table, otherTables, getDeclarationTables(uri)) : null;
  return { loadCalls, declarations, program: { otherTables, scope } };
}

/**
 * Documents with diagnostics on display (key to published URI). The client
 * keeps them until it gets an empty list, so we track what to clear.
 */
const published = new Map<string, string>();
/** Last published diagnostics per document, used by the quick fixes. */
const lastDiagnostics = new Map<string, Diagnostic[]>();

/**
 * Publishes a document's diagnostics.
 *
 * @param uri - The document's URI.
 * @param diagnostics - The diagnostics.
 */
function publish(uri: string, diagnostics: Diagnostic[]): void {
  published.set(uriKey(uri), uri);
  lastDiagnostics.set(uriKey(uri), diagnostics);
  connection.sendDiagnostics({ uri, diagnostics });
}

/**
 * Clears a document's diagnostics, if any are shown.
 *
 * @param uri - The document's URI.
 */
function clearPublished(uri: string): void {
  const key = uriKey(uri);
  const publishedUri = published.get(key);
  if (publishedUri === undefined) return;
  published.delete(key);
  lastDiagnostics.delete(key);
  connection.sendDiagnostics({ uri: publishedUri, diagnostics: [] });
}

/** Documents waiting to be re-checked, key to URI, in queue order. */
const pendingRevalidation = new Map<string, string>();
/** Whether the queue is being worked off. */
let revalidating = false;

/**
 * Queues documents for re-checking. A document already queued is checked
 * once. Always ends with a `clips/revalidated` notification, also when
 * nothing was queued, so clients and tests can wait for it.
 *
 * @param uris - The documents.
 */
function enqueueRevalidation(uris: Iterable<string>): void {
  for (const uri of uris) pendingRevalidation.set(uriKey(uri), uri);
  if (!revalidating) {
    revalidating = true;
    setImmediate(revalidateNext);
  }
}

/** Re-checks one queued document per event-loop turn, so requests are answered in between. */
function revalidateNext(): void {
  const next = pendingRevalidation.entries().next();
  if (next.done) {
    revalidating = false;
    void connection.sendNotification('clips/revalidated', {});
    return;
  }
  const [key, uri] = next.value;
  pendingRevalidation.delete(key);
  recheck(uri);
  setImmediate(revalidateNext);
}

/**
 * Re-checks one document if it is in the diagnostics scope, else clears it.
 *
 * @param uri - The document's URI.
 */
function recheck(uri: string): void {
  const key = uriKey(uri);
  if (!getTree(uri)) {
    clearPublished(uri); // dropped from the index meanwhile
    return;
  }
  if (isOpen(uri)) {
    publish(uri, computeDiagnostics(uri));
  } else if (diagnosticsScope === 'workspace') {
    const diagnostics = computeDiagnostics(uri);
    if (diagnostics.length > 0 || published.has(key)) publish(uri, diagnostics);
  } else {
    clearPublished(uri);
  }
}

/** Re-checks everything in the diagnostics scope and clears the rest. */
function revalidateEverything(): void {
  const inScope = new Map<string, string>();
  for (const document of documents.all()) inScope.set(uriKey(document.uri), document.uri);
  if (diagnosticsScope === 'workspace') {
    for (const { uri } of getAllDocuments()) inScope.set(uriKey(uri), uri);
  }
  for (const [key, uri] of [...published]) {
    if (!inScope.has(key)) clearPublished(uri);
  }
  enqueueRevalidation(inScope.values());
}

/**
 * A document's current signature or `undefined` if it isn't indexed.
 *
 * @param uri - The document's URI.
 */
function currentSignature(uri: string): Signature | undefined {
  const table = getSymbolTable(uri);
  const text = getText(uri);
  return table && text !== undefined ? signatureOf(text, table, isDeclarationFile(uri)) : undefined;
}

/**
 * Applies a change to a document's index entry and reports what changed in
 * its signature. The old signature is taken first, before the re-parse.
 *
 * @param uri - The document's URI.
 * @param apply - Re-parses, re-reads or drops the document.
 * @returns The signature change.
 */
async function trackChange(uri: string, apply: () => unknown): Promise<SignatureChange> {
  const before = currentSignature(uri);
  await apply();
  const after = currentSignature(uri);
  if (!after) forgetTokens(uriKey(uri));
  if (before === after) return { everything: false, names: new Set() }; // same table, nothing re-parsed
  return compareSignatures(before, after, definedElsewhereTest(uri));
}

/**
 * A test for "another document defines `type|name`", building its set of
 * keys on first use (one pass over all symbol tables).
 *
 * @param uri - The changed document, left out.
 */
function definedElsewhereTest(uri: string): (key: string) => boolean {
  const self = uriKey(uri);
  let keys: Set<string> | undefined;
  return (key) => {
    if (!keys) {
      keys = new Set();
      for (const doc of getAllDocuments()) {
        if (uriKey(doc.uri) === self) continue;
        for (const entry of doc.table.entries) keys.add(`${entry.definitionNode.type}|${entry.name}`);
      }
    }
    return keys.has(key);
  };
}

/**
 * Documents in the diagnostics scope that a signature change can affect:
 * those whose text uses a changed name (or a subclass of a changed class)
 * and the declaration files that describe the changed document.
 *
 * @param change - The change. The caller handles `everything`.
 * @param changedUri - The changed document.
 * @param includeChanged - Whether the changed document itself is a candidate.
 * @returns The URIs.
 */
function affectedBy(change: SignatureChange, changedUri: string, includeChanged: boolean): string[] {
  if (change.names.size === 0) return includeChanged ? [changedUri] : [];
  const names = withSubclasses(change.names, changedUri);
  const changedKey = uriKey(changedUri);
  const candidates = new Map<string, string>();
  for (const document of documents.all()) candidates.set(uriKey(document.uri), document.uri);
  if (diagnosticsScope === 'workspace') for (const { uri } of getAllDocuments()) candidates.set(uriKey(uri), uri);

  const result: string[] = [];
  for (const [key, uri] of candidates) {
    if (key === changedKey) {
      if (includeChanged) result.push(uri);
      continue;
    }
    if (isDeclarationFile(uri) && declarationApplies(uri, changedUri)) {
      result.push(uri);
      continue;
    }
    const tokens = tokensOf(key, documents.get(uri)?.getText() ?? getText(uri) ?? '');
    for (const name of names) {
      if (tokens.has(name)) {
        result.push(uri);
        break;
      }
    }
  }
  return result;
}

/**
 * Adds the subclasses, direct and indirect, of changed classes: a file can
 * use a class's slots through a subclass without naming the class.
 *
 * @param names - The changed names.
 * @param uri - A document whose scope has all classes.
 * @returns The names plus the subclass names.
 */
function withSubclasses(names: Set<string>, uri: string): Set<string> {
  const scope = getScope(uri);
  if (!scope || scope.classes.size === 0) return names;
  const result = new Set(names);
  let grew = true;
  while (grew) {
    grew = false;
    for (const [name, entry] of scope.classes) {
      if (result.has(name)) continue;
      if (superclassNames(entry.definitionNode).some((parent) => result.has(parent))) {
        result.add(name);
        grew = true;
      }
    }
  }
  return result;
}

/**
 * Re-checks what a change made outside the edited document's own check.
 *
 * @param uri - The changed document (already re-checked).
 * @param change - What changed in its signature.
 */
function revalidateAfter(uri: string, change: SignatureChange): void {
  if (change.everything) revalidateEverything();
  else enqueueRevalidation(affectedBy(change, uri, false));
}

/** Fetches the `clips` settings, if the client supports `workspace/configuration`. */
async function loadConfiguration(): Promise<void> {
  if (!supportsConfiguration) return;
  try {
    applySettings(await connection.workspace.getConfiguration('clips'));
  } catch {
    // Keep the current settings.
  }
}

/** Re-reads the settings; re-validates if the diagnostics scope changed. */
connection.onDidChangeConfiguration(async (change) => {
  const before = diagnosticsScope;
  if (supportsConfiguration) await loadConfiguration();
  else applySettings((change.settings as { clips?: unknown } | null)?.clips);
  if (diagnosticsScope !== before) revalidateEverything();
});

/** Marks a document as open; `onDidChangeContent` follows and parses it. */
/** Marks the document open, then indexes the .clpd files above it. */
documents.onDidOpen(async (event) => {
  markOpen(event.document.uri);
  const found = await indexDeclarationsAbove(event.document.uri);
  declarationWatcher?.watch(declarationWatchDirs());
  if (found.length > 0) revalidateEverything();
});

/** Re-checks a document on every change, then the others it can affect. */
documents.onDidChangeContent((event) => {
  const uri = event.document.uri;
  // validate is synchronous, so the edited document is published before any queued one
  void trackChange(uri, () => validate(event.document)).then((change) => revalidateAfter(uri, change));
});

/**
 * On close the file on disk is used again, or the document is dropped if
 * it isn't a workspace file.
 */
documents.onDidClose(async (event) => {
  const uri = event.document.uri;
  markClosed(uri);
  if (diagnosticsScope === 'openFiles') clearPublished(uri);
  // The text on disk replaces the editor's, so unsaved changes count as an edit.
  const change = await trackChange(uri, () => syncFromDisk(uri));
  if (change.everything) revalidateEverything();
  else enqueueRevalidation(affectedBy(change, uri, diagnosticsScope === 'workspace'));
});

connection.onShutdown(() => declarationWatcher?.dispose());

documents.listen(connection);
connection.listen();
