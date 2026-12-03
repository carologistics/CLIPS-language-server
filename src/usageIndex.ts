/**
 * @file Usage counts per document for hover ("used in 3 rules", "2 reads"),
 * built in one walk and cached per tree, so hover sums lookups instead of
 * walking the workspace.
 */

import type { SyntaxNode, Tree } from 'tree-sitter';
import { functionNameKey, nameKey } from './symbolTable.js';

/** Usage of one name in one document. */
export interface UsageIndex {
  /** Template or fact name -> ids of the rules with a fact head of it (pattern, assert, query). */
  rulesByFact: Map<string, Set<number>>;
  /** Template or fact name -> ids of the deffacts with a fact of it. */
  deffactsByFact: Map<string, Set<number>>;
  /** Fact name -> number of assert/deffacts sites of the ordered fact. */
  orderedSites: Map<string, number>;
  /** Unqualified function name -> its call heads (filtered per request, see hover.ts). */
  calls: Map<string, SyntaxNode[]>;
  /** Global `?*name*` -> reads and `bind`s, its defglobal excluded. */
  globals: Map<string, { reads: number; rebinds: number }>;
  /** Class -> ids of the rules with an object pattern `(is-a ... class ...)`. */
  rulesByClass: Map<string, Set<number>>;
  /** Class -> ids of the defmethods with a parameter restricted to it. */
  methodsByClass: Map<string, Set<number>>;
}

/** Nodes whose first `name` child is a fact or template name. */
export const FACT_HEAD_TYPES = [
  'template_pattern_CE',
  'ordered_pattern_CE',
  'template_RHS_pattern',
  'ordered_RHS_pattern',
  'fact_set_member_template'
];
/** Fact heads that can be in a deffacts. */
const RHS_FACT_TYPES = new Set(['template_RHS_pattern', 'ordered_RHS_pattern']);
/** Method parameter restrictions, which can name classes. */
const RESTRICTION_TYPES = new Set(['parameter_restriction', 'wildcard_parameter_restriction']);
/** Every node type the index reads, for its single walk. */
const WALKED_TYPES = [
  ...FACT_HEAD_TYPES,
  'function_name',
  'global_variable',
  'object_pattern_CE',
  'parameter_restriction',
  'wildcard_parameter_restriction'
];

/** Index per tree. A re-parse makes a new tree, so entries never go stale. */
const cache = new WeakMap<Tree, UsageIndex>();

/**
 * The usage index of a document, built on first use.
 *
 * @param root - The document's root node.
 * @returns The index.
 */
export function usageIndex(root: SyntaxNode): UsageIndex {
  const tree = root.tree;
  const cached = cache.get(tree);
  if (cached) return cached;
  const index = build(root);
  cache.set(tree, index);
  return index;
}

/**
 * Id of the closest enclosing node of a type.
 *
 * @param node - The node to start from (not itself).
 * @param type - The node type.
 * @returns The id or `null` if there is none.
 */
function enclosing(node: SyntaxNode, type: string): number | null {
  for (let a = node.parent; a; a = a.parent) if (a.type === type) return a.id;
  return null;
}

/**
 * Adds an id to the set at a key, creating the set.
 *
 * @param map - The map.
 * @param key - The key.
 * @param id - The id.
 */
function addTo<K>(map: Map<K, Set<number>>, key: K, id: number): void {
  let set = map.get(key);
  if (!set) map.set(key, (set = new Set()));
  set.add(id);
}

/**
 * Builds a document's index in one walk.
 *
 * @param root - The document's root node.
 * @returns The index.
 */
function build(root: SyntaxNode): UsageIndex {
  const index: UsageIndex = {
    rulesByFact: new Map(),
    deffactsByFact: new Map(),
    orderedSites: new Map(),
    calls: new Map(),
    globals: new Map(),
    rulesByClass: new Map(),
    methodsByClass: new Map()
  };

  // One walk, in which only matching nodes become JS objects.
  for (const node of root.descendantsOfType(WALKED_TYPES)) {
    switch (node.type) {
      case 'function_name': {
        const key = functionNameKey(node);
        let list = index.calls.get(key);
        if (!list) index.calls.set(key, (list = []));
        list.push(node);
        break;
      }
      case 'global_variable': {
        // its defglobal is neither a read nor a rebind
        if (node.parent?.type === 'global_assignment') break;
        let usage = index.globals.get(node.text);
        if (!usage) index.globals.set(node.text, (usage = { reads: 0, rebinds: 0 }));
        const variable = node.parent;
        const call = variable?.parent;
        if (call?.type === 'function_call') {
          const kids = call.namedChildren;
          if (kids[0]?.type === 'function_name' && kids[0].text === 'bind' && kids[1]?.id === variable?.id) {
            usage.rebinds++;
            break;
          }
        }
        usage.reads++;
        break;
      }
      case 'object_pattern_CE': {
        const rule = enclosing(node, 'defrule_construct');
        if (rule === null) break;
        for (const attr of node.descendantsOfType('attribute_constraint')) {
          if (!/^\(\s*is-a\b/.test(attr.text)) continue;
          for (const sym of attr.descendantsOfType('symbol')) addTo(index.rulesByClass, sym.text, rule);
        }
        break;
      }
      default: {
        if (RESTRICTION_TYPES.has(node.type)) {
          const method = enclosing(node, 'defmethod_construct');
          if (method === null) break;
          for (const n of node.descendantsOfType('name')) addTo(index.methodsByClass, nameKey(n), method);
          break;
        }
        // a fact head
        const head = node.children.find((c) => c.type === 'name');
        if (!head) break;
        const name = nameKey(head);
        const rule = enclosing(node, 'defrule_construct');
        if (rule !== null) addTo(index.rulesByFact, name, rule);
        if (RHS_FACT_TYPES.has(node.type)) {
          const deffacts = enclosing(node, 'deffacts_construct');
          if (deffacts !== null) addTo(index.deffactsByFact, name, deffacts);
        }
        if (node.type === 'ordered_RHS_pattern') index.orderedSites.set(name, (index.orderedSites.get(name) ?? 0) + 1);
      }
    }
  }
  return index;
}
