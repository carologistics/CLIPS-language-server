/**
 * @file Definition signatures: the parts of a file other files' checks read
 * (definitions up to their bodies, names, load calls). An edit that keeps
 * the signature re-checks only the edited file.
 */

import { createHash } from 'node:crypto';
import type { SymbolEntry, SymbolTable } from './symbolTable.js';

/** A file's definitions as other files see them. */
export interface Signature {
  /** `type|name` → hash of the parts other files' checks read. */
  definitions: Map<string, string>;
  /** `type|name` → the names other files refer to it by. */
  names: Map<string, string[]>;
  /** `type|name` → position of its name, for "first defined here" links. */
  positions: Map<string, string>;
  /** Hash of the `(load ...)`-like calls. */
  loads: string;
  /** Hash of the whole text, for `.clpd` files (read in full by others). */
  declaration: string | null;
}

/** What changed between two signatures of a file. */
export interface SignatureChange {
  /** Re-check every document (modules, loads, declarations, files added or removed). */
  everything: boolean;
  /** Names whose definitions changed. Documents using them are re-checked. */
  names: Set<string>;
}

/** Constructs whose full text other files read. */
const FULL_TEXT = new Set(['deftemplate_construct', 'defclass_construct', 'defmodule_construct', 'defglobal_construct', 'defgeneric_construct']);
/** Constructs read up to their body: parameters, restrictions, handler type. */
const UP_TO_BODY = new Set(['deffunction_construct', 'defmethod_construct', 'defmessage_handler_construct']);
/** Calls that change the load graph (same commands as loads.ts). */
const LOAD_CALL = /\(\s*(?:load\*?|batch\*?)[\s(][^)]*\)?/g;

/** Signature per symbol table. A re-parse makes a new table. */
const cache = new WeakMap<SymbolTable, Signature>();

/**
 * Short hash of a string (96 bits, base64).
 *
 * @param text - The string.
 * @returns The hash.
 */
function hash(text: string): string {
  return createHash('sha1').update(text).digest('base64').slice(0, 16);
}

/**
 * The part of a definition that other files' checks can read.
 *
 * @param entry - The definition.
 * @returns Its text up to the body, all of it or `''` if only the name matters.
 */
function readablePart(entry: SymbolEntry): string {
  const node = entry.definitionNode;
  if (FULL_TEXT.has(node.type)) return node.text;
  if (UP_TO_BODY.has(node.type)) {
    const body = node.children.find((c) => c.type === 'action');
    return body ? node.text.slice(0, body.startIndex - node.startIndex) : node.text;
  }
  return ''; // rules, deffacts, definstances: only the name matters
}

/**
 * The names other files can refer to a definition by.
 *
 * @param entry - The definition.
 * @returns Its name, plus its class for a handler and its `?*name*` spelling for a global.
 */
function referenceNames(entry: SymbolEntry): string[] {
  const node = entry.definitionNode;
  if (node.type === 'defmessage_handler_construct') {
    return node.children.filter((c) => c.type === 'name').map((c) => c.text);
  }
  if (node.type === 'defglobal_construct') {
    const bare = entry.name.replace(/^\?\*|\*$/g, '');
    return [entry.name, `?*${bare}*`];
  }
  return [entry.name];
}

/**
 * A file's signature, cached per symbol table. Take it before re-parsing,
 * which edits the old tree in place.
 *
 * @param text - The file's text.
 * @param table - The file's current symbol table (the one other files' scopes use).
 * @param isDeclaration - Whether the file is a `.clpd` file.
 * @returns The signature.
 */
export function signatureOf(text: string, table: SymbolTable, isDeclaration: boolean): Signature {
  const cached = cache.get(table);
  if (cached) return cached;
  const signature: Signature = {
    definitions: new Map(),
    names: new Map(),
    positions: new Map(),
    loads: hash((text.match(LOAD_CALL) ?? []).join('\n')),
    declaration: isDeclaration ? hash(text) : null
  };
  for (const entry of table.entries) {
    const key = `${entry.definitionNode.type}|${entry.name}`;
    // Methods of a generic share a key: combine them in order.
    signature.definitions.set(key, (signature.definitions.get(key) ?? '') + hash(readablePart(entry)));
    signature.names.set(key, [...new Set([...(signature.names.get(key) ?? []), ...referenceNames(entry)])]);
    const p = entry.nameNode.startPosition;
    signature.positions.set(key, (signature.positions.has(key) ? signature.positions.get(key) + ';' : '') + `${p.row}:${p.column}`);
  }
  cache.set(table, signature);
  return signature;
}

/**
 * What changed between two signatures of one file.
 *
 * @param before - The signature before the change or `undefined` if the file is new.
 * @param after - The signature after it or `undefined` if the file is gone.
 * @param definedElsewhere - Whether another file defines `type|name` (moved duplicates).
 * @returns The change.
 */
export function compareSignatures(
  before: Signature | undefined,
  after: Signature | undefined,
  definedElsewhere: (key: string) => boolean
): SignatureChange {
  const change: SignatureChange = { everything: false, names: new Set() };
  // A file added to or dropped from the index can change how load targets resolve.
  if (!before || !after) return { everything: true, names: change.names };
  if (before.loads !== after.loads || before.declaration !== after.declaration) change.everything = true;

  const keys = new Set([...before.definitions.keys(), ...after.definitions.keys()]);
  for (const key of keys) {
    const moved = before.positions.get(key) !== after.positions.get(key);
    const differs = before.definitions.get(key) !== after.definitions.get(key);
    if (!differs && !(moved && definedElsewhere(key))) continue;
    if (key.startsWith('defmodule_construct|')) change.everything = true; // visibility changes everywhere
    for (const name of [...(before.names.get(key) ?? []), ...(after.names.get(key) ?? [])]) change.names.add(name);
  }
  return change;
}

/** Characters that end a CLIPS token, plus the module separator. */
const TOKEN_SPLIT = /[\s()"&|~;<]+|::/;
/** Words per document key, with the text they were taken from. */
const tokenCache = new Map<string, { text: string; tokens: Set<string> }>();

/**
 * The words of a file's text, cached until it changes. A file without a
 * changed name among its words can't be affected by it.
 *
 * @param key - The document's key.
 * @param text - Its text.
 * @returns The set of words.
 */
export function tokensOf(key: string, text: string): Set<string> {
  const cached = tokenCache.get(key);
  if (cached?.text === text) return cached.tokens;
  const tokens = new Set(text.split(TOKEN_SPLIT));
  tokenCache.set(key, { text, tokens });
  return tokens;
}

/**
 * Drops a document's cached words.
 *
 * @param key - The document's key.
 */
export function forgetTokens(key: string): void {
  tokenCache.delete(key);
}
