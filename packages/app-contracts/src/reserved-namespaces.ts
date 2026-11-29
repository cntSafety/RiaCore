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
 * Reserved namespace names (importer plug-in plan WP10, proposal §3).
 *
 * RiaCore keeps internal namespaces in the workspace database beside the
 * user's: the staging namespace of an import run, the retired generation of a
 * publication, and the scratch namespace of a Git update. They carry a name
 * from one reserved prefix, which hides them: namespace listings, pickers,
 * trees, search, views, checks, diff, merge, auto-save and snapshot export
 * skip reserved names, and no user-facing entry point can create one.
 *
 * Every reserved namespace also carries a reserved role (never `imported` or
 * `authored`), so readers that select namespaces by role skip it as well. The
 * name is the authoritative test: it also works for instance rows, which carry
 * the namespace name but not the role.
 */

/** The prefix of every reserved namespace name. */
export const RESERVED_NAMESPACE_PREFIX = '~ria.';

/** What a reserved namespace is used for. */
export type ReservedNamespaceKind = 'staging' | 'retired' | 'update';

/**
 * The role of a reserved namespace of each kind. A Git update keeps its
 * historical role, so cleanup of databases written before WP10 still finds
 * its leftovers by role.
 */
export const RESERVED_NAMESPACE_ROLES: Readonly<Record<ReservedNamespaceKind, string>> = {
  staging: 'import_staging',
  retired: 'import_retired',
  update: 'supervised_update_temp',
};

const RESERVED_KINDS: readonly ReservedNamespaceKind[] = ['staging', 'retired', 'update'];

/** Identifiers in a reserved name: letters, digits, `-` and `_`, at most 120. */
const RESERVED_ID = /^[A-Za-z0-9_-]{1,120}$/;

/** True for a namespace name that carries the reserved prefix. */
export function isReservedNamespaceName(name: unknown): boolean {
  return typeof name === 'string' && name.startsWith(RESERVED_NAMESPACE_PREFIX);
}

/** True for a role that only reserved namespaces carry. */
export function isReservedNamespaceRole(role: unknown): boolean {
  return typeof role === 'string'
    && (Object.values(RESERVED_NAMESPACE_ROLES) as string[]).includes(role);
}

/** The reserved name `~ria.<kind>.<id>`. */
export function reservedNamespaceName(kind: ReservedNamespaceKind, id: string): string {
  if (!RESERVED_KINDS.includes(kind)) throw new Error(`Unknown reserved namespace kind '${String(kind)}'`);
  if (!RESERVED_ID.test(id)) {
    throw new Error(`Invalid reserved namespace identifier '${id}': use letters, digits, '-' and '_' (at most 120)`);
  }
  return `${RESERVED_NAMESPACE_PREFIX}${kind}.${id}`;
}

/** Kind and identifier of a reserved name; null for any other name. */
export function parseReservedNamespaceName(name: unknown): { kind: ReservedNamespaceKind; id: string } | null {
  if (!isReservedNamespaceName(name)) return null;
  const rest = (name as string).slice(RESERVED_NAMESPACE_PREFIX.length);
  const dot = rest.indexOf('.');
  if (dot < 0) return null;
  const kind = rest.slice(0, dot) as ReservedNamespaceKind;
  const id = rest.slice(dot + 1);
  if (!RESERVED_KINDS.includes(kind) || !RESERVED_ID.test(id)) return null;
  return { kind, id };
}

/**
 * True for a source ID whose namespace part is reserved. Source IDs are
 * `<sourceType>::<namespace>`, so the scratch source of a Git update is
 * recognized by its namespace.
 */
export function isReservedSourceId(sourceId: unknown): boolean {
  if (typeof sourceId !== 'string') return false;
  const sep = sourceId.indexOf('::');
  return sep >= 0 && isReservedNamespaceName(sourceId.slice(sep + 2));
}

/** The message every refusal of a reserved name uses. */
export function reservedNamespaceMessage(name: string): string {
  return `Namespace '${name}' uses the prefix '${RESERVED_NAMESPACE_PREFIX}', which is reserved for RiaCore's internal namespaces`;
}

/** Throws when `name` is reserved. */
export function assertUserNamespaceName(name: string): void {
  if (isReservedNamespaceName(name)) throw new Error(reservedNamespaceMessage(name));
}

/**
 * Payload keys that name a namespace: any key containing `namespace`
 * (`namespace`, `targetNamespace`, `namespaces`, …) and the `…Ns` short
 * forms (`leftNs`, `rightNs`, `targetNs`, `ns`).
 */
const NAMESPACE_KEY = /namespace|^ns$|Ns$/i;

/**
 * The first reserved namespace name a channel payload addresses, or null.
 * Looks at string and string-array values under namespace keys, at any depth
 * up to `maxDepth`. Used by the dispatcher, so no renderer or CLI request can
 * read or write a reserved namespace by name.
 */
export function findReservedNamespaceInPayload(payload: unknown, maxDepth = 6): string | null {
  const seen = new Set<unknown>();
  const visit = (value: unknown, depth: number, namespaceKey: boolean): string | null => {
    if (typeof value === 'string') return namespaceKey && isReservedNamespaceName(value) ? value : null;
    if (depth > maxDepth || value === null || typeof value !== 'object' || seen.has(value)) return null;
    seen.add(value);
    if (Array.isArray(value)) {
      for (const item of value) {
        const found = visit(item, depth + 1, namespaceKey);
        if (found) return found;
      }
      return null;
    }
    for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
      const found = visit(item, depth + 1, NAMESPACE_KEY.test(key));
      if (found) return found;
    }
    return null;
  };
  return visit(payload, 0, false);
}
