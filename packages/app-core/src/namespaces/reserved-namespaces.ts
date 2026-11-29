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
 * Reserved namespaces in core queries (importer plug-in plan WP10).
 *
 * The names and predicates live in `@riacore/app-contracts`, shared with the
 * renderer. This module adds the Cypher fragments with which core queries
 * exclude reserved names from name columns, and the row filter of snapshot
 * export. The fragments inline the constant prefix (it contains no quote), so
 * they compose with any statement and need no parameter.
 *
 * Namespace content has no namespace name column (native namespaces,
 * docs/knowledge/persistence/native-namespaces.md): a query over all user
 * namespaces' content selects `namespaceSelector(directory.userEngineNamespaces())`
 * from `engine-namespaces.ts` instead of filtering on a name.
 */

import {
  RESERVED_NAMESPACE_PREFIX,
  RESERVED_NAMESPACE_ROLES,
  isReservedNamespaceName,
  isReservedSourceId,
} from '@riacore/app-contracts';

export {
  RESERVED_NAMESPACE_PREFIX,
  RESERVED_NAMESPACE_ROLES,
  isReservedNamespaceName,
  isReservedSourceId,
};

/**
 * A Cypher condition that is true when the namespace name `expr` (a name
 * column, for example `ns.name` or `s.target_namespace`) is not reserved.
 * Parenthesized, so it combines with `AND`/`OR` without precedence surprises.
 */
export function notReservedNamespace(expr: string): string {
  return `NOT (${expr} STARTS WITH '${RESERVED_NAMESPACE_PREFIX}')`;
}

/**
 * A condition on a `RIA_UNIV_Namespace` variable that keeps user namespaces
 * only: the name is not reserved, and the role is not the Git update's
 * scratch role (which namespaces written before WP10 carry under their
 * former `<namespace>__upd_<suffix>` names).
 */
export function userNamespaceNode(variable: string): string {
  return `(${notReservedNamespace(`${variable}.name`)} AND (${variable}.namespace_role IS NULL OR ${variable}.namespace_role <> '${RESERVED_NAMESPACE_ROLES.update}'))`;
}

/** Keys whose string value names a namespace in an exported row. */
const NAMESPACE_COLUMN = /namespace$/i;
/** Keys whose value is a node or table name: namespace rows and rel endpoints. */
const NAME_COLUMN = /^(name|src_name|dst_name)$/;
/** Keys whose value is a source ID (`<sourceType>::<namespace>`). */
const SOURCE_ID_COLUMN = /source_id$/;

/**
 * True when an exported row belongs to a reserved namespace: a namespace
 * column, a name column (namespace rows and endpoints of namespace edges) or
 * a source ID names one. Metamodel, view and other names never carry the
 * prefix, because creation refuses it for namespaces and views alike.
 */
export function isReservedRow(row: Record<string, unknown>): boolean {
  for (const [key, value] of Object.entries(row)) {
    if (typeof value !== 'string') continue;
    if ((NAMESPACE_COLUMN.test(key) || NAME_COLUMN.test(key)) && isReservedNamespaceName(value)) return true;
    if (SOURCE_ID_COLUMN.test(key) && isReservedSourceId(value)) return true;
  }
  return false;
}
