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
 * Namespace scoping for safety queries
 * (docs/knowledge/persistence/native-namespaces.md).
 *
 * Safety content (malfunctions, risk ratings, notes, tags, requirements,
 * review items, …) is a member of its analysis namespace's engine namespace;
 * the imported elements it points at are members of theirs. Queries scope to
 * one namespace with an inline selector and read a found element's RiaCore
 * namespace name from its `RIA_UNIV_Namespace` row. Both helpers here keep
 * the statements free of interpolated names: selectors come from
 * `namespaceSelector`, variables are checked identifiers.
 */

import { findEngineNamespace, namespaceSelector, type NamespaceQueryRunner } from '../namespaces/engine-namespaces.js';

const CYPHER_VARIABLE = /^[A-Za-z_][A-Za-z0-9_]*$/;

function variable(name: string): string {
  if (!CYPHER_VARIABLE.test(name)) throw new Error(`Invalid Cypher variable '${name}'`);
  return name;
}

/**
 * The inline selector for the content of RiaCore namespace `name`, resolved
 * through `runner` (the caller's DB module or transaction). A namespace that
 * does not exist selects `IN GLOBAL`, which holds no content, so the query
 * finds nothing — as a filter on a name no row carried did before.
 */
export async function namespaceScope(runner: NamespaceQueryRunner, name: string): Promise<string> {
  const engine = await findEngineNamespace(runner, name);
  return namespaceSelector(engine === null ? [] : [engine]);
}

/**
 * The selector of an optional analysis filter: empty (every namespace) when
 * `name` is undefined, otherwise {@link namespaceScope}.
 */
export async function optionalNamespaceScope(runner: NamespaceQueryRunner, name: string | undefined): Promise<string> {
  return name === undefined ? '' : namespaceScope(runner, name);
}

/**
 * An `OPTIONAL MATCH` clause binding `row` to the `RIA_UNIV_Namespace` row of
 * content variable `element`, so `row.name` is the RiaCore namespace of the
 * found element (null when `element` is null). Place it after the clauses
 * that bind `element`, before `RETURN`/`WITH`.
 */
export function namespaceRowOf(element: string, row: string): string {
  return `OPTIONAL MATCH (${variable(row)}:RIA_UNIV_Namespace) WHERE ${row}.engine_namespace = namespace(${variable(element)})`;
}
