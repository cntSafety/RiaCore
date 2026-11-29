/*
 * Copyright (c) Samir Sarkic and Simon Roth
 *
 * This file is part of RiaCore.
 *
 * RiaCore is free software: you can redistribute it and/or modify
 * it under the terms of the GNU General Public License as published by
 * the Free Software Foundation, either version 3 of the License, or
 * (at your option) any later version.
 *
 * This program is distributed in the hope that it will be useful,
 * but WITHOUT ANY WARRANTY; without even the implied warranty of
 * MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.  See the
 * GNU General Public License for more details.
 *
 * You should have received a copy of the GNU General Public License
 * along with this program.  If not, see <https://www.gnu.org/licenses/>.
 *
 */
/**
 * Rewrites the namespace scoping of a model check query to native RiaGraph
 * namespaces (RIA-GAP-174, docs/knowledge/persistence/native-namespaces.md#shipped-and-user-authored-cypher).
 *
 * Content rows have no `namespace` property any more; their namespace is the
 * RiaGraph engine namespace they are members of, and a RiaCore name maps to
 * that engine namespace through `RIA_UNIV_Namespace.engine_namespace`. A check
 * author keeps writing the RiaCore form with the predefined `$namespace`
 * parameter, and the check runner translates it before it runs:
 *
 *   v.namespace = $namespace          → namespace(v) = $engineNamespace
 *   $namespace <> v.namespace         → namespace(v) <> $engineNamespace
 *   (v:Label {namespace: $namespace}) → (v:Label IN <engine namespace>)
 *   (v:Label {namespace: $namespace, concept: 'x'})
 *                                     → (v:Label {concept: 'x'} IN <engine namespace>)
 *
 * `$engineNamespace` is the physical name of the checked namespace, bound by
 * the runner. A pattern selector cannot take a parameter, so the map form
 * inlines the engine namespace identifier, which is generated and validated
 * (`ns_<16 hex>`); for a namespace that does not exist it selects `IN GLOBAL`,
 * which holds no content and so matches nothing, as the comparison with `''`
 * does.
 *
 * The parser is deliberately small: string literals, quoted identifiers and
 * comments are blanked first (their text is never rewritten), then the forms
 * above are matched by position. Any other use of `v.namespace` on a variable
 * that is not bound to a table which still has a `namespace` column cannot be
 * translated and is refused with {@link CheckNamespaceRewriteError} before the
 * query runs, instead of failing in the engine with a missing-property error.
 * Queries already written with `namespace(v)` pass through unchanged.
 */

import { engineNamespaceIdentifier } from '../namespaces/engine-namespaces.js';
import { CANONICAL_NODE_TABLES, CANONICAL_REL_TABLES } from '../db/schema.js';

/** String literals, quoted identifiers and comments. */
const LITERALS_AND_COMMENTS = /'(?:[^'\\]|\\.)*'|"(?:[^"\\]|\\.)*"|`(?:[^`]|``)*`|\/\/[^\n]*|\/\*[\s\S]*?\*\//g;

const IDENT = '[A-Za-z_][A-Za-z0-9_]*';
/** `(v:Label` or `[r:Label` (also `:A:B`, and `|` alternatives for rels). */
const BOUND_LABEL = new RegExp(`([(\\[])\\s*(${IDENT})\\s*:\\s*(${IDENT}(?:\\s*[:|]\\s*${IDENT})*)`, 'g');
/** `v.namespace <op> $namespace`. */
const PROPERTY_FIRST = new RegExp(`\\b(${IDENT})\\s*\\.\\s*namespace\\b\\s*(=|<>)\\s*\\$namespace\\b`, 'g');
/** `$namespace <op> v.namespace`. */
const PARAMETER_FIRST = new RegExp(`\\$namespace\\b\\s*(=|<>)\\s*(${IDENT})\\s*\\.\\s*namespace\\b`, 'g');
/** A node pattern with a property map: `(v:Label {…})`, `(:Label {…})`, `({…})`. */
const NODE_PATTERN_MAP = new RegExp(`\\(\\s*(?:${IDENT})?\\s*(?::\\s*${IDENT}\\s*)*(\\{[^{}()]*\\})\\s*\\)`, 'g');
/** The `namespace: $namespace` entry of a property map. */
const MAP_ENTRY = /(^|,)\s*namespace\s*:\s*\$namespace\b\s*(?=,|$)/;
/** Any remaining `v.namespace` access. */
const PROPERTY_ACCESS = new RegExp(`\\b(${IDENT})\\s*\\.\\s*namespace\\b`, 'gi');
/** A `namespace: $namespace` entry left in a pattern that is not a node pattern. */
const LEFTOVER_MAP_ENTRY = /[{,]\s*namespace\s*:\s*\$namespace\b/i;

/** Tables that still carry a `namespace` column; their variables keep `v.namespace`. */
const TABLES_WITH_NAMESPACE_COLUMN: ReadonlySet<string> = new Set(
  [...CANONICAL_NODE_TABLES, ...CANONICAL_REL_TABLES]
    .filter((table) => (table.columns ?? []).some((column) => column.name.toLowerCase() === 'namespace'))
    .map((table) => table.name.toLowerCase()),
);

export class CheckNamespaceRewriteError extends Error {
  readonly code = 'CHECK_NAMESPACE_REWRITE';
  constructor(readonly fragment: string) {
    super(
      `The check uses "${fragment}", which cannot be translated to native namespaces. ` +
        'Scope a check to its namespace with "v.namespace = $namespace", ' +
        '"(v:Label {namespace: $namespace})" or "namespace(v) = $engineNamespace".',
    );
    this.name = 'CheckNamespaceRewriteError';
  }
}

export interface CheckNamespaceRewrite {
  /** The query to run. */
  query: string;
  /** True when the query text was changed. */
  rewritten: boolean;
}

interface Edit {
  start: number;
  end: number;
  text: string;
}

function blank(query: string): string {
  return query.replace(LITERALS_AND_COMMENTS, (match) => match.replace(/[^\n]/g, ' '));
}

function applyEdits(query: string, edits: Edit[]): string {
  let result = query;
  for (const edit of [...edits].sort((a, b) => b.start - a.start)) {
    result = result.slice(0, edit.start) + edit.text + result.slice(edit.end);
  }
  return result;
}

function overlaps(edits: Edit[], start: number, end: number): boolean {
  return edits.some((edit) => start < edit.end && edit.start < end);
}

/** Labels bound to each variable in `code` (blanked text), lowercased. */
function boundLabels(code: string): Map<string, Set<string>> {
  const labels = new Map<string, Set<string>>();
  for (const match of code.matchAll(BOUND_LABEL)) {
    const variable = match[2].toLowerCase();
    const set = labels.get(variable) ?? new Set<string>();
    for (const label of match[3].split(/[:|]/)) set.add(label.trim().toLowerCase());
    labels.set(variable, set);
  }
  return labels;
}

/** True when `variable` is only bound to tables that still have a `namespace` column. */
function keepsNamespaceColumn(labels: Map<string, Set<string>>, variable: string): boolean {
  const bound = labels.get(variable.toLowerCase());
  if (bound === undefined || bound.size === 0) return false;
  return [...bound].every((label) => TABLES_WITH_NAMESPACE_COLUMN.has(label));
}

/**
 * Translates `$namespace` scoping in `query` to the engine namespace
 * `engineNamespace` (null when the checked namespace does not exist).
 * Throws {@link CheckNamespaceRewriteError} for a `v.namespace` use it cannot
 * translate.
 */
export function rewriteCheckNamespaceScope(query: string, engineNamespace: string | null): CheckNamespaceRewrite {
  const selector = engineNamespace === null ? 'IN GLOBAL' : `IN ${engineNamespaceIdentifier(engineNamespace)}`;
  const code = blank(query);
  const labels = boundLabels(code);
  const edits: Edit[] = [];

  const comparison = (match: RegExpMatchArray, variable: string, operator: string): void => {
    if (keepsNamespaceColumn(labels, variable)) return;
    const start = match.index ?? 0;
    edits.push({ start, end: start + match[0].length, text: `namespace(${variable}) ${operator} $engineNamespace` });
  };
  for (const match of code.matchAll(PROPERTY_FIRST)) comparison(match, match[1], match[2]);
  for (const match of code.matchAll(PARAMETER_FIRST)) {
    const start = match.index ?? 0;
    if (overlaps(edits, start, start + match[0].length)) continue;
    comparison(match, match[2], match[1]);
  }

  for (const match of code.matchAll(NODE_PATTERN_MAP)) {
    const map = match[1];
    const mapStart = (match.index ?? 0) + match[0].indexOf(map);
    const body = map.slice(1, -1);
    const entry = body.match(MAP_ENTRY);
    if (entry === null) continue;
    const variable = match[0].match(new RegExp(`^\\(\\s*(${IDENT})`))?.[1];
    if (variable !== undefined && keepsNamespaceColumn(labels, variable)) continue;
    // Remove the entry with one separating comma: its leading one, or for the
    // first entry the one that follows it.
    const removeStart = entry.index ?? 0;
    let removeEnd = removeStart + entry[0].length;
    if (entry[1] === '') removeEnd += body.slice(removeEnd).match(/^\s*,/)?.[0].length ?? 0;
    const originalBody = query.slice(mapStart + 1, mapStart + map.length - 1);
    const remaining = (originalBody.slice(0, removeStart) + originalBody.slice(removeEnd)).trim();
    const text = remaining === '' ? selector : `{${remaining}} ${selector}`;
    edits.push({ start: mapStart, end: mapStart + map.length, text });
  }

  const rewritten = applyEdits(query, edits);

  // Refuse what could not be translated, before the engine reports a missing property.
  const rest = blank(rewritten);
  const restLabels = boundLabels(rest);
  for (const match of rest.matchAll(PROPERTY_ACCESS)) {
    if (!keepsNamespaceColumn(restLabels, match[1])) throw new CheckNamespaceRewriteError(rewritten.slice(match.index ?? 0, (match.index ?? 0) + match[0].length));
  }
  const leftover = rest.match(LEFTOVER_MAP_ENTRY);
  if (leftover !== null) {
    throw new CheckNamespaceRewriteError(rewritten.slice(leftover.index ?? 0, (leftover.index ?? 0) + leftover[0].length).replace(/^[{,]\s*/, ''));
  }

  return { query: rewritten, rewritten: edits.length > 0 };
}
