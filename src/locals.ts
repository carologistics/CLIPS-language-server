/**
 * @file Local variables: binding sites (from `locals.scm`, plus the forms it
 * misses), references, and which variables are visible at a position.
 */

import Parser, { type SyntaxNode, type Tree } from 'tree-sitter';
import { CLIPS_LANGUAGE, LOCALS_QUERY_SOURCE } from './language.js';

/** The compiled `locals.scm` query. */
const localsQuery = new Parser.Query(CLIPS_LANGUAGE, LOCALS_QUERY_SOURCE);

/** The `@local.scope` nodes of `locals.scm`. */
const SCOPE_TYPES = new Set([
  'defrule_body',
  'deffunction_construct',
  'defmethod_construct',
  'defmessage_handler_construct'
]);

/**
 * The nearest enclosing scope.
 *
 * @param node - Any node.
 * @returns The rule body, function, method or handler, or `null`.
 */
function findEnclosingScope(node: SyntaxNode): SyntaxNode | null {
  let current: SyntaxNode | null = node;
  while (current) {
    if (SCOPE_TYPES.has(current.type)) return current;
    current = current.parent;
  }
  return null;
}

/**
 * Strips `?` or `$?`; the symbol inside `?x:slot` has none.
 *
 * @param text - A variable's text.
 * @returns The bare name.
 */
function normalizeVarName(text: string): string {
  if (text.startsWith('$?')) return text.slice(2);
  if (text.startsWith('?')) return text.slice(1);
  return text;
}

/**
 * The bindings a variable occurrence refers to, by the CLIPS binding rules.
 * The innermost loop or query variable wins. In a rule, the first pattern
 * occurrence binds and later ones test it. In a body, the parameters and
 * every `bind` of the name count. `?x` and `$?x` are the same variable.
 *
 * @param node - A variable node, or the symbol inside `?x:slot`.
 * @returns The binding nodes in document order.
 */
export function findLocalDefinitions(node: SyntaxNode): SyntaxNode[] {
  const scope = findEnclosingScope(node);
  if (!scope) return [];
  // Read counts and unused-variable checks ask this for every occurrence of
  // a name, once per binding: resolve each scope in one pass and keep it.
  const { byAt } = resolvedScope(scope);
  const found = byAt.get(node.startIndex) ?? (node.parent ? byAt.get(node.parent.startIndex) : undefined);
  return found ? [...found] : computeLocalDefinitions(node);
}

/** A scope's variable occurrences and what each resolves to. */
interface ResolvedScope {
  /** Bindings by the occurrence's start offset (the symbol's for `?x:slot`). */
  byAt: Map<number, SyntaxNode[]>;
  /** The `?x` and `$?x` occurrences in document order, with bare names. */
  variables: { node: SyntaxNode; key: string }[];
  /** The symbols inside `?x:slot`, which read `?x`. */
  slotReads: { node: SyntaxNode; key: string }[];
}

/** Resolved scopes per tree and scope id. An edit makes a new tree. */
const resolutionCache = new WeakMap<Tree, Map<number, ResolvedScope>>();

/**
 * {@link resolveScope}, cached.
 *
 * @param scope - A rule body, function, method or handler.
 * @returns The resolved scope.
 */
function resolvedScope(scope: SyntaxNode): ResolvedScope {
  let byScope = resolutionCache.get(scope.tree);
  if (!byScope) resolutionCache.set(scope.tree, (byScope = new Map()));
  let resolved = byScope.get(scope.id);
  if (!resolved) byScope.set(scope.id, (resolved = resolveScope(scope)));
  return resolved;
}

/**
 * The bindings of every variable occurrence in a scope, by the rules of
 * {@link findLocalDefinitions}, in one walk.
 *
 * @param scope - A rule body, function, method or handler.
 * @returns The resolved scope.
 */
function resolveScope(scope: SyntaxNode): ResolvedScope {
  const occurrences: { node: SyntaxNode; key: string; at: number }[] = [];
  for (const v of scope.descendantsOfType(['single_field_variable', 'multifield_variable'])) {
    const key = normalizeVarName(v.text);
    if (key) occurrences.push({ node: v, key, at: v.startIndex });
  }
  for (const special of scope.descendantsOfType('special_variable')) {
    const symbol = special.children.find((c) => c.type === 'symbol');
    if (symbol) occurrences.push({ node: symbol, key: normalizeVarName(symbol.text), at: symbol.startIndex });
  }

  // Loop and query variables, innermost body first.
  const frames = occurrences
    .filter((o) => o.node.type !== 'symbol' && (bindingKind(o.node) === 'loop' || bindingKind(o.node) === 'query'))
    .map((o) => ({ binding: o.node, key: o.key, body: bindingBody(o.node) }))
    .filter((f): f is { binding: SyntaxNode; key: string; body: SyntaxNode } => f.body !== null)
    .sort((a, b) => a.body.endIndex - a.body.startIndex - (b.body.endIndex - b.body.startIndex));

  const result = new Map<number, SyntaxNode[]>();
  const lhsAt = new Map<number, SyntaxNode[]>();
  let finalEnv = new Map<string, SyntaxNode[]>();
  if (scope.type === 'defrule_body') {
    const positions = new Map(occurrences.map((o) => [o.at, o]));
    /** Visits a node with the bindings so far and returns the bindings after it. */
    const walk = (n: SyntaxNode, env: Map<string, SyntaxNode[]>): Map<string, SyntaxNode[]> => {
      if (n.type === 'single_field_variable' || n.type === 'multifield_variable' || (n.type === 'symbol' && n.parent?.type === 'special_variable')) {
        const o = positions.get(n.startIndex);
        if (!o) return env;
        const kind = n.type === 'symbol' ? null : bindingKind(n);
        if (!env.has(o.key) && (kind === 'pattern' || kind === 'fact-address')) {
          env = new Map(env);
          env.set(o.key, [n]);
        }
        lhsAt.set(o.at, env.get(o.key) ?? []);
        return env;
      }
      if (n.type === 'not_CE' || n.type === 'exists_CE' || n.type === 'forall_CE') {
        let inner = env;
        for (const c of n.namedChildren) inner = walk(c, inner);
        return env;
      }
      if (n.type === 'or_CE') {
        const branches = n.namedChildren.filter((c) => c.type === 'conditional_element').map((b) => walk(b, env));
        const merged = new Map(env);
        const names = new Set(branches.flatMap((b) => [...b.keys()]));
        for (const name of names) {
          if (env.has(name)) continue;
          if (branches.every((b) => b.has(name))) merged.set(name, branches.flatMap((b) => b.get(name)!));
        }
        return merged;
      }
      for (const c of n.namedChildren) env = walk(c, env);
      return env;
    };
    for (const ce of scope.namedChildren) if (ce.type === 'conditional_element') finalEnv = walk(ce, finalEnv);
  } else {
    for (const o of occurrences) {
      if (o.node.type !== 'symbol' && bindingKind(o.node) === 'parameter') finalEnv.set(o.key, [...(finalEnv.get(o.key) ?? []), o.node]);
    }
  }
  const binds = new Map<string, SyntaxNode[]>();
  for (const o of occurrences) {
    if (o.node.type !== 'symbol' && bindingKind(o.node) === 'bind') binds.set(o.key, [...(binds.get(o.key) ?? []), o.node]);
  }

  for (const o of occurrences) {
    const frame = frames.find((f) => f.key === o.key && contains(f.body, o.node));
    let bindings: SyntaxNode[];
    if (frame) bindings = [frame.binding];
    else if (lhsAt.has(o.at)) bindings = lhsAt.get(o.at)!;
    else bindings = [...(finalEnv.get(o.key) ?? []), ...(binds.get(o.key) ?? [])];
    if (bindings.length === 0) {
      const loopVariable = implicitIndexLoopVariable(o.node, scope);
      if (loopVariable) bindings = [loopVariable];
    }
    const seen = new Set<number>();
    result.set(o.at, bindings.filter((b) => !seen.has(b.id) && seen.add(b.id)).sort((a, b) => a.startIndex - b.startIndex));
  }
  const variables = occurrences.filter((o) => o.node.type !== 'symbol').map(({ node, key }) => ({ node, key }));
  const slotReads = occurrences.filter((o) => o.node.type === 'symbol').map(({ node, key }) => ({ node, key }));
  return { byAt: result, variables, slotReads };
}

/**
 * {@link findLocalDefinitions} without the cache.
 *
 * @param node - A variable node or the symbol inside `?x:slot`.
 * @returns The binding nodes in document order.
 */
function computeLocalDefinitions(node: SyntaxNode): SyntaxNode[] {
  const scope = findEnclosingScope(node);
  if (!scope) return [];
  const key = normalizeVarName(node.text);
  if (!key) return [];

  const frame = innermostFrameBinding(scope, node, key);
  if (frame) return [frame];

  const variables = scope.descendantsOfType(['single_field_variable', 'multifield_variable']);
  let results: SyntaxNode[] = [];
  let inLhs = false;
  if (scope.type === 'defrule_body') {
    const lhs = lhsBindingsAt(scope, node, key);
    inLhs = lhs.inLhs;
    results = lhs.bindings;
  } else {
    results = variables.filter((v) => bindingKind(v) === 'parameter' && normalizeVarName(v.text) === key);
  }
  if (!inLhs) {
    for (const v of variables) if (bindingKind(v) === 'bind' && normalizeVarName(v.text) === key) results.push(v);
  }
  if (results.length === 0) {
    const loopVariable = implicitIndexLoopVariable(node, scope);
    if (loopVariable) results.push(loopVariable);
  }
  const seen = new Set<number>();
  return results.filter((n) => !seen.has(n.id) && seen.add(n.id)).sort((a, b) => a.startIndex - b.startIndex);
}

/**
 * The innermost loop or query variable named `key` whose body contains the node.
 *
 * @param scope - The enclosing construct.
 * @param node - The occurrence.
 * @param key - The bare name.
 * @returns The binding or `null`.
 */
function innermostFrameBinding(scope: SyntaxNode, node: SyntaxNode, key: string): SyntaxNode | null {
  let best: SyntaxNode | null = null;
  let bestBody: SyntaxNode | null = null;
  for (const v of scope.descendantsOfType(['single_field_variable', 'multifield_variable'])) {
    const kind = bindingKind(v);
    if ((kind !== 'loop' && kind !== 'query') || normalizeVarName(v.text) !== key) continue;
    const body = bindingBody(v);
    if (!body || !contains(body, node)) continue;
    if (!bestBody || contains(bestBody, body)) {
      best = v;
      bestBody = body;
    }
  }
  return best;
}

/**
 * Walks a rule's conditional elements in order and finds what `key` is
 * bound to at the node (if it is on the left-hand side) or after the
 * whole left-hand side (if it isn't).
 *
 * @param body - The `defrule_body`.
 * @param node - The occurrence.
 * @param key - The bare name.
 * @returns The bindings and whether the node is on the left-hand side.
 */
function lhsBindingsAt(body: SyntaxNode, node: SyntaxNode, key: string): { bindings: SyntaxNode[]; inLhs: boolean } {
  let hit: SyntaxNode[] | null = null;
  /** Visits a node with the bindings so far and returns the bindings after it. */
  const walk = (n: SyntaxNode, env: SyntaxNode[] | null): SyntaxNode[] | null => {
    if (n.type === 'single_field_variable' || n.type === 'multifield_variable') {
      if (normalizeVarName(n.text) === key) {
        const kind = bindingKind(n);
        if (!env && (kind === 'pattern' || kind === 'fact-address')) env = [n];
        if (hit === null && contains(n, node)) hit = env ?? [];
      }
      return env;
    }
    if (hit === null && n.id === node.id) hit = env ?? [];
    if (n.type === 'not_CE' || n.type === 'exists_CE' || n.type === 'forall_CE') {
      let inner = env;
      for (const c of n.namedChildren) inner = walk(c, inner);
      return env;
    }
    if (n.type === 'or_CE') {
      const branches = n.namedChildren.filter((c) => c.type === 'conditional_element').map((b) => walk(b, env));
      if (env) return env;
      return branches.every((b) => b !== null) ? (branches as SyntaxNode[][]).flat() : null;
    }
    for (const c of n.namedChildren) env = walk(c, env);
    return env;
  };
  let env: SyntaxNode[] | null = null;
  let inLhs = false;
  for (const ce of body.namedChildren) {
    if (ce.type !== 'conditional_element') continue;
    if (contains(ce, node)) inLhs = true;
    env = walk(ce, env);
  }
  if (inLhs) return { bindings: hit ?? [], inLhs };
  return { bindings: env ?? [], inLhs };
}

/**
 * `progn$` and `foreach` also bind `?<var>-index` inside the loop
 * (`loop-for-count` doesn't).
 *
 * @param node - A variable such as `?c-index`.
 * @param scope - Its enclosing scope.
 * @returns The `?c` of the innermost enclosing loop, or `null`.
 */
export function implicitIndexLoopVariable(node: SyntaxNode, scope: SyntaxNode): SyntaxNode | null {
  const key = normalizeVarName(node.text);
  if (!key.endsWith('-index')) return null;
  const loopName = key.slice(0, -'-index'.length);

  let best: SyntaxNode | null = null;
  for (const v of scope.descendantsOfType(['single_field_variable', 'multifield_variable'])) {
    if (normalizeVarName(v.text) !== loopName) continue;
    if (bindingKind(v) !== 'loop' || v.parent?.type === 'loop_for_count_binding') continue;
    const body = bindingBody(v);
    if (body && contains(body, node) && (!best || v.startIndex > best.startIndex)) best = v;
  }
  return best;
}

/**
 * The reads of a variable: occurrences of the name in scope that aren't
 * its binding sites and that resolve to one of them by
 * {@link findLocalDefinitions}. A second loop or query variable with the
 * same name or a binding in another `not` has its own reads.
 *
 * @param node - A variable node.
 * @returns The reads in document order, for `?x:slot` its symbol.
 */
export function findLocalReferences(node: SyntaxNode): SyntaxNode[] {
  const scope = findEnclosingScope(node);
  if (!scope) return [];

  const key = normalizeVarName(node.text);
  const definitions = findLocalDefinitions(node);
  const definitionIds = new Set(definitions.map((n) => n.id));
  const { byAt, variables, slotReads } = resolvedScope(scope);
  return [...variables, ...slotReads]
    .filter((v) => {
      if (v.key !== key || definitionIds.has(v.node.id)) return false;
      const defs = byAt.get(v.node.startIndex) ?? [];
      // Another binding site, e.g. a later (bind ?x ...), is no read.
      return !defs.some((d) => d.id === v.node.id) && defs.some((d) => definitionIds.has(d.id));
    })
    .map((v) => v.node)
    .sort((a, b) => a.startIndex - b.startIndex);
}

/**
 * Reads per binding in a scope, in one pass: for each binding node id,
 * how many other occurrences resolve to it ({@link findLocalReferences}
 * for all bindings at once).
 *
 * @param scope - A rule body, function, method or handler.
 * @returns Read counts by binding node id. Bindings without reads are missing.
 */
export function scopeReadCounts(scope: SyntaxNode): Map<number, number> {
  const { byAt, variables, slotReads } = resolvedScope(scope);
  const counts = new Map<number, number>();
  for (const { node } of [...variables, ...slotReads]) {
    const defs = byAt.get(node.startIndex) ?? [];
    if (defs.some((d) => d.id === node.id)) continue; // a binding itself
    for (const d of defs) counts.set(d.id, (counts.get(d.id) ?? 0) + 1);
  }
  return counts;
}

/**
 * All `locals.scm` binding sites in a scope, by bare name.
 *
 * @param scope - A rule body, function, method or handler.
 * @returns Binding nodes per name, in document order.
 */
export function scopeBindingSites(scope: SyntaxNode): Map<string, SyntaxNode[]> {
  const byName = new Map<string, SyntaxNode[]>();
  const seen = new Set<string>();
  for (const { name, node } of localsQuery.captures(scope)) {
    if (name !== 'local.definition.var') continue;
    const rangeKey = `${node.startIndex}-${node.endIndex}`;
    if (seen.has(rangeKey)) continue;
    seen.add(rangeKey);
    const key = normalizeVarName(node.text);
    const list = byName.get(key);
    if (list) list.push(node);
    else byName.set(key, [node]);
  }
  return byName;
}

/**
 * Strips `?` or `$?` from a variable's text.
 *
 * @param text - The variable's text.
 * @returns The bare name.
 */
export function bareVarName(text: string): string {
  return normalizeVarName(text);
}

// Binding sites and visibility (shared by diagnostics and completion)

/**
 * How an occurrence binds a variable:
 * - `pattern`: a term in an LHS pattern
 * - `fact-address`: `?f <- (pattern)`
 * - `parameter`: of a function, method or handler
 * - `bind`: `(bind ?x ...)`
 * - `loop`: `progn$`, `foreach` or `loop-for-count`
 * - `query`: a fact or instance set member
 */
export type BindingKind = 'pattern' | 'fact-address' | 'parameter' | 'bind' | 'loop' | 'query';

/** Node types whose variable is a parameter. */
const PARAMETER_PARENTS = new Set([
  'regular_parameter',
  'parameter',
  'wildcard_parameter',
  'parameter_restriction',
  'wildcard_parameter_restriction'
]);

/**
 * Classifies a variable occurrence, including the forms `locals.scm` misses.
 *
 * @param v - A variable node.
 * @returns The binding kind, or `null` for a read.
 */
export function bindingKind(v: SyntaxNode): BindingKind | null {
  const p = v.parent;
  if (!p) return null;
  if (p.type === 'term') return 'pattern';
  if (p.type === 'assigned_pattern_CE') return 'fact-address';
  if (PARAMETER_PARENTS.has(p.type)) return 'parameter';
  if (p.type === 'progn_dollar_binding' || p.type === 'loop_for_count_binding') return 'loop';
  if (p.type === 'fact_set_member_template' || p.type === 'instance_set_member_template') return 'query';
  if (p.type === 'variable' && p.parent?.type === 'function_call') {
    const kids = p.parent.namedChildren;
    if (kids[0]?.type === 'function_name' && kids[1]?.id === p.id) {
      if (kids[0].text === 'bind') return 'bind';
      if (kids[0].text === 'foreach') return 'loop';
    }
  }
  return null;
}

/**
 * The expression a loop or query variable is limited to.
 *
 * @param binding - A `loop` or `query` binding.
 * @returns The loop or query expression, or `null` for other kinds.
 */
export function bindingBody(binding: SyntaxNode): SyntaxNode | null {
  const p = binding.parent;
  if (!p) return null;
  switch (p.type) {
    case 'progn_dollar_binding':
    case 'loop_for_count_binding':
      return p.parent;
    case 'fact_set_member_template':
    case 'instance_set_member_template':
      return p.parent?.parent ?? null;
    case 'variable':
      return p.parent; // (foreach ...)
    default:
      return null;
  }
}

/**
 * Whether `inner` is within `outer`.
 *
 * @param outer - The enclosing candidate.
 * @param inner - The node.
 */
function contains(outer: SyntaxNode, inner: SyntaxNode): boolean {
  return outer.startIndex <= inner.startIndex && inner.endIndex <= outer.endIndex;
}

/**
 * Whether a CE binds `name` through a pattern term or `?f <-`.
 *
 * @param ce - A conditional element.
 * @param name - The bare variable name.
 */
function bindsName(ce: SyntaxNode, name: string): boolean {
  for (const v of ce.descendantsOfType(['single_field_variable', 'multifield_variable'])) {
    const kind = bindingKind(v);
    if ((kind === 'pattern' || kind === 'fact-address') && normalizeVarName(v.text) === name) return true;
  }
  return false;
}

/**
 * Whether an LHS binding is visible at `at`. One inside `not`, `exists` or
 * `forall` is visible only within it; one in an `or` branch is visible
 * after the `or` only if every branch binds it.
 *
 * @param binding - The binding occurrence.
 * @param name - Its bare name.
 * @param at - The node where the variable is used.
 */
function lhsBindingVisible(binding: SyntaxNode, name: string, at: SyntaxNode): boolean {
  for (let a = binding.parent; a; a = a.parent) {
    if (a.type === 'defrule_body') break;
    if (contains(a, at)) continue;
    if (a.type === 'not_CE' || a.type === 'exists_CE' || a.type === 'forall_CE') return false;
    if (a.type === 'or_CE') {
      const branches = a.namedChildren.filter((c) => c.type === 'conditional_element');
      if (!branches.every((b) => bindsName(b, name))) return false;
    }
  }
  return true;
}

/** A variable visible at a position. */
export interface VisibleVariable {
  /** Name without `?` or `$?`. */
  name: string;
  /** `implicit` for `?self` and the `-index` of `progn$`/`foreach`. */
  kind: BindingKind | 'implicit';
  /** Holds a multifield value. */
  multifield: boolean;
}

/**
 * Variables visible at `at`, in binding order. Only bindings before `at`
 * count.
 *
 * @param scope - The enclosing construct.
 * @param at - The node at the position.
 * @returns One entry per name.
 */
export function visibleVariables(scope: SyntaxNode, at: SyntaxNode): VisibleVariable[] {
  const result = new Map<string, VisibleVariable>();
  /** Adds a variable unless a nearer one has the name. */
  const add = (name: string, kind: VisibleVariable['kind'], multifield: boolean) => {
    if (!result.has(name)) result.set(name, { name, kind, multifield });
  };

  for (let a: SyntaxNode | null = at; a; a = a.parent) {
    if (a.type === 'defmessage_handler_construct') add('self', 'implicit', false);
  }

  for (const v of scope.descendantsOfType(['single_field_variable', 'multifield_variable'])) {
    if (v.startIndex >= at.startIndex) continue;
    const kind = bindingKind(v);
    if (!kind) continue;
    const name = normalizeVarName(v.text);
    if (!name) continue;

    if (kind === 'loop' || kind === 'query') {
      const body = bindingBody(v);
      if (!body || !contains(body, at)) continue;
    } else if (kind === 'bind') {
      // In (bind ?y (+ 1 ?|)) the value is evaluated before ?y is set.
      const call = v.parent?.parent;
      if (call && contains(call, at)) continue;
    } else if (kind === 'pattern' || kind === 'fact-address') {
      if (!lhsBindingVisible(v, name, at)) continue;
    }

    add(name, kind, v.type === 'multifield_variable');
    if (kind === 'loop' && v.parent?.type !== 'loop_for_count_binding') add(`${name}-index`, 'implicit', false);
  }
  return [...result.values()];
}

/**
 * Whether a new variable is declared here, so existing names aren't offered.
 *
 * @param v - A variable node.
 */
export function isDeclarationPosition(v: SyntaxNode): boolean {
  const kind = bindingKind(v);
  return kind === 'parameter' || kind === 'loop' || kind === 'query' || kind === 'fact-address';
}
