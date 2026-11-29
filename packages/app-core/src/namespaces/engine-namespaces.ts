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
 * RiaCore namespaces on RiaGraph engine namespaces
 * (docs/knowledge/persistence/native-namespaces.md).
 *
 * A RiaCore namespace is a `RIA_UNIV_Namespace` row, identified by its name.
 * Its content (concept instances, relationship records, intra-namespace edges
 * and category links) lives in a RiaGraph engine namespace whose generated
 * identifier the row stores in `engine_namespace`. The RiaCore name never
 * reaches the engine catalog: RiaGraph compares namespace names
 * case-insensitively, reserves `GLOBAL` and cannot rename a namespace, while
 * RiaCore names are case-sensitive and publication renames generations.
 *
 * Every other module resolves names through this one. Resolution runs on the
 * caller's runner, so it sees the caller's transaction or exclusive scope, and
 * nothing is cached between calls: the directory table is small, and a cache
 * that outlived a rollback or a publication would point at the wrong content.
 *
 * Engine namespace identifiers match {@link ENGINE_NAMESPACE_PATTERN}, a plain
 * Cypher identifier, so they are interpolated into statements without quoting.
 * Every interpolation goes through {@link engineNamespaceIdentifier}, which
 * refuses anything else; arbitrary strings are never spliced into Cypher.
 */

import { randomBytes } from 'node:crypto';
import { isReservedNamespaceName, RESERVED_NAMESPACE_ROLES } from '@riacore/app-contracts';

/** Anything that runs a statement: the DB module, a transaction, an exclusive scope. */
export interface NamespaceQueryRunner {
  runQuery(statement: string, params?: Record<string, unknown>): Promise<Record<string, unknown>[]>;
}

/** The form of every engine namespace identifier RiaCore creates. */
export const ENGINE_NAMESPACE_PATTERN = /^ns_[0-9a-f]{16}$/;

/** Node tables whose rows are members of their RiaCore namespace's engine namespace. */
export const NAMESPACE_MEMBER_NODE_TABLES = [
  'RIA_UNIV_ConceptInstance',
  'RIA_UNIV_RelationshipInstance',
  'RIA_UNIV_CategoryLink',
  'RIA_UNIV_RelCategoryLink',
] as const;

/** Relationship tables whose edges are members of their RiaCore namespace's engine namespace. */
export const NAMESPACE_MEMBER_REL_TABLES = ['RIA_UNIV_INSTANCE_REL'] as const;

/** A namespace name that does not resolve: there is no `RIA_UNIV_Namespace` row for it. */
export class NamespaceNotFoundError extends Error {
  readonly code = 'NAMESPACE_NOT_FOUND';
  constructor(readonly namespace: string) {
    super(`Namespace '${namespace}' not found`);
    this.name = 'NamespaceNotFoundError';
  }
}

/** A new, random engine namespace identifier. Never derived from a name, never reused. */
export function generateEngineNamespaceId(): string {
  return `ns_${randomBytes(8).toString('hex')}`;
}

/** True for a value that is an engine namespace identifier RiaCore could have created. */
export function isEngineNamespaceId(value: unknown): value is string {
  return typeof value === 'string' && ENGINE_NAMESPACE_PATTERN.test(value);
}

/**
 * `id`, checked to be an engine namespace identifier, for interpolation into a
 * statement. Throws for anything else, so no other text can reach Cypher.
 */
export function engineNamespaceIdentifier(id: string): string {
  if (!isEngineNamespaceId(id)) {
    throw new Error(`Invalid engine namespace identifier '${String(id)}'`);
  }
  return id;
}

/**
 * An inline or clause namespace selector for `ids`: `IN ns_a, ns_b`. With no
 * ids it is `IN GLOBAL`, which matches no namespace content (content never
 * lives in GLOBAL), so a statement over an empty set of namespaces stays valid
 * and returns nothing.
 */
export function namespaceSelector(ids: readonly string[]): string {
  const unique = [...new Set(ids)];
  if (unique.length === 0) return 'IN GLOBAL';
  return `IN ${unique.map(engineNamespaceIdentifier).join(', ')}`;
}

/** The selector for one engine namespace: `IN ns_…`. */
export function inNamespace(id: string): string {
  return `IN ${engineNamespaceIdentifier(id)}`;
}

/** The engine namespace of RiaCore namespace `name`, or null when there is no such namespace. */
export async function findEngineNamespace(runner: NamespaceQueryRunner, name: string): Promise<string | null> {
  const rows = await runner.runQuery(
    `MATCH (ns:RIA_UNIV_Namespace {name: $name}) RETURN ns.engine_namespace AS engine_namespace`,
    { name },
  );
  const value = rows[0]?.engine_namespace;
  if (value === undefined || value === null || value === '') return null;
  return engineNamespaceIdentifier(String(value));
}

/** The engine namespace of RiaCore namespace `name`; throws {@link NamespaceNotFoundError} when absent. */
export async function requireEngineNamespace(runner: NamespaceQueryRunner, name: string): Promise<string> {
  const id = await findEngineNamespace(runner, name);
  if (id === null) throw new NamespaceNotFoundError(name);
  return id;
}

/** One RiaCore namespace as the directory knows it. */
export interface NamespaceDirectoryEntry {
  name: string;
  engineNamespace: string;
  role: string;
  /** Reserved name, or the Git update's scratch role (see `userNamespaceNode`). */
  reserved: boolean;
}

/** Every RiaCore namespace with its engine namespace, read in one statement. */
export interface NamespaceDirectory {
  readonly entries: readonly NamespaceDirectoryEntry[];
  /** The RiaCore name of an engine namespace (for example a `namespace(x)` result); undefined for GLOBAL/null or unknown. */
  nameOf(engineNamespace: unknown): string | undefined;
  /** The engine namespace of a RiaCore name; undefined when there is no such namespace. */
  engineOf(name: string): string | undefined;
  /** Engine namespaces of the names that exist, in input order; unknown names are skipped. */
  engineNamespacesOf(names: Iterable<string>): string[];
  /** Engine namespaces of every user (non-reserved) namespace. */
  userEngineNamespaces(): string[];
  /** Engine namespaces of every namespace, reserved ones included. */
  allEngineNamespaces(): string[];
}

/** True for a namespace hidden from users: reserved name or the Git update's scratch role. */
export function isHiddenNamespace(name: string, role: string | null | undefined): boolean {
  return isReservedNamespaceName(name) || role === RESERVED_NAMESPACE_ROLES.update;
}

/** Read the whole directory through `runner`. */
export async function loadNamespaceDirectory(runner: NamespaceQueryRunner): Promise<NamespaceDirectory> {
  const rows = await runner.runQuery(
    `MATCH (ns:RIA_UNIV_Namespace)
     RETURN ns.name AS name, ns.engine_namespace AS engine_namespace, ns.namespace_role AS role
     ORDER BY ns.name`,
  );
  const entries: NamespaceDirectoryEntry[] = [];
  for (const row of rows) {
    const engineNamespace = row.engine_namespace;
    if (!isEngineNamespaceId(engineNamespace)) continue; // invariant I1 violation; reported by verifyNamespaceInvariants
    const name = String(row.name ?? '');
    const role = row.role === null || row.role === undefined ? '' : String(row.role);
    entries.push({ name, engineNamespace, role, reserved: isHiddenNamespace(name, role) });
  }
  return createNamespaceDirectory(entries);
}

/** Scope search before ranking and pagination, using the canvas connection for the exact analysis. */
export async function loadSearchNamespaceDirectory(
  runner: NamespaceQueryRunner, analysisNamespace?: string, namespace?: string,
): Promise<NamespaceDirectory> {
  const directory = await loadNamespaceDirectory(runner);
  let entries = directory.entries.filter(entry => !entry.reserved);
  if (analysisNamespace !== undefined) {
    const inputs = await runner.runQuery(
      `MATCH (i:RIA_UNIV_Namespace {namespace_role: 'imported'})-[:RIA_UNIV_NamespaceConnection]->(a:RIA_UNIV_Namespace {name: $analysisNamespace, namespace_role: 'authored'})
       RETURN i.name AS name`, { analysisNamespace },
    );
    const connected = new Set(inputs.map(input => String(input.name)));
    entries = entries.filter(entry => (entry.role === 'authored' && entry.name === analysisNamespace) || connected.has(entry.name));
  }
  if (namespace !== undefined) entries = entries.filter(entry => entry.name === namespace);
  return createNamespaceDirectory(entries);
}

/** A directory over `entries` (exported for tests and for callers that already hold the rows). */
export function createNamespaceDirectory(entries: readonly NamespaceDirectoryEntry[]): NamespaceDirectory {
  const byName = new Map(entries.map((e) => [e.name, e]));
  const byEngine = new Map<string, NamespaceDirectoryEntry>();
  for (const entry of entries) {
    // During a rename two rows briefly share an engine namespace (I2); prefer
    // the user-visible one so a mid-rename read never reports a reserved name.
    const existing = byEngine.get(entry.engineNamespace);
    if (!existing || (existing.reserved && !entry.reserved)) byEngine.set(entry.engineNamespace, entry);
  }
  return {
    entries,
    nameOf(engineNamespace) {
      return typeof engineNamespace === 'string' ? byEngine.get(engineNamespace)?.name : undefined;
    },
    engineOf(name) {
      return byName.get(name)?.engineNamespace;
    },
    engineNamespacesOf(names) {
      const out: string[] = [];
      for (const name of names) {
        const id = byName.get(name)?.engineNamespace;
        if (id !== undefined) out.push(id);
      }
      return out;
    },
    userEngineNamespaces() {
      return entries.filter((e) => !e.reserved).map((e) => e.engineNamespace);
    },
    allEngineNamespaces() {
      return entries.map((e) => e.engineNamespace);
    },
  };
}

/** Every named engine namespace in the catalog (GLOBAL excluded). */
export async function listEngineNamespaces(runner: NamespaceQueryRunner): Promise<string[]> {
  const rows = await runner.runQuery(`CALL show_namespaces() RETURN name, is_global`);
  return rows.filter((r) => r.is_global !== true).map((r) => String(r.name));
}

/** Create engine namespace `id` (which must not exist). */
export async function createEngineNamespace(runner: NamespaceQueryRunner, id: string): Promise<void> {
  await runner.runQuery(`CREATE NAMESPACE ${engineNamespaceIdentifier(id)}`);
}

/**
 * Drop engine namespace `id` when it exists. RiaGraph refuses while any node
 * or relationship still belongs to it, so this never deletes content.
 */
export async function dropEngineNamespaceIfExists(runner: NamespaceQueryRunner, id: string): Promise<void> {
  await runner.runQuery(`DROP NAMESPACE IF EXISTS ${engineNamespaceIdentifier(id)}`);
}

/**
 * Delete every member row of engine namespace `id`: concept instances (with
 * every incident edge, cross-namespace ones included), relationship records
 * and category links. The inline selector keeps the statement's base scope
 * unrestricted, which is what lets `DETACH DELETE` remove incident edges that
 * belong to GLOBAL or another namespace.
 */
export async function deleteEngineNamespaceContent(runner: NamespaceQueryRunner, id: string): Promise<void> {
  const sel = inNamespace(id);
  await runner.runQuery(`MATCH (:RIA_UNIV_ConceptInstance)-[r:RIA_UNIV_INSTANCE_REL ${sel}]->(:RIA_UNIV_ConceptInstance) DELETE r`);
  for (const table of NAMESPACE_MEMBER_NODE_TABLES) {
    await runner.runQuery(`MATCH (x:${table} ${sel}) DETACH DELETE x`);
  }
}

/**
 * Violations of the identity invariants I1–I4 of the concept, as messages; an
 * empty list means the directory and the engine catalog agree. Used by tests,
 * diagnostics and after the layout upgrade.
 */
export async function verifyNamespaceInvariants(runner: NamespaceQueryRunner): Promise<string[]> {
  const problems: string[] = [];
  const rows = await runner.runQuery(
    `MATCH (ns:RIA_UNIV_Namespace) RETURN ns.name AS name, ns.engine_namespace AS engine_namespace ORDER BY ns.name`,
  );
  const catalog = new Set(await listEngineNamespaces(runner));
  const referenced = new Map<string, string[]>();
  for (const row of rows) {
    const name = String(row.name ?? '');
    const id = row.engine_namespace;
    if (!isEngineNamespaceId(id)) {
      problems.push(`I1: namespace '${name}' has no valid engine namespace (${JSON.stringify(id ?? null)})`);
      continue;
    }
    if (!catalog.has(id)) problems.push(`I1: namespace '${name}' points to missing engine namespace ${id}`);
    referenced.set(id, [...(referenced.get(id) ?? []), name]);
  }
  for (const [id, names] of referenced) {
    if (names.length > 1) problems.push(`I2: engine namespace ${id} is shared by ${names.map((n) => `'${n}'`).join(', ')}`);
  }
  for (const id of catalog) {
    if (!referenced.has(id)) problems.push(`I3: engine namespace ${id} is referenced by no namespace`);
  }
  for (const table of NAMESPACE_MEMBER_NODE_TABLES) {
    const r = await runner.runQuery(`MATCH (x:${table} IN GLOBAL) RETURN count(x) AS n`);
    const n = Number(r[0]?.n ?? 0);
    if (n > 0) problems.push(`I4: ${n} ${table} row(s) in GLOBAL`);
  }
  for (const table of NAMESPACE_MEMBER_REL_TABLES) {
    const r = await runner.runQuery(`MATCH ()-[x:${table} IN GLOBAL]->() RETURN count(x) AS n`);
    const n = Number(r[0]?.n ?? 0);
    if (n > 0) problems.push(`I4: ${n} ${table} edge(s) in GLOBAL`);
  }
  return problems;
}

/**
 * Drop engine namespaces no `RIA_UNIV_Namespace` row references (invariant I3),
 * when they are empty. Returns the identifiers dropped and those kept because
 * they still hold content (which needs a repair decision, not a silent delete).
 */
export async function reconcileOrphanEngineNamespaces(
  runner: NamespaceQueryRunner,
): Promise<{ dropped: string[]; nonEmpty: string[] }> {
  const rows = await runner.runQuery(`MATCH (ns:RIA_UNIV_Namespace) RETURN ns.engine_namespace AS engine_namespace`);
  const referenced = new Set(rows.map((r) => String(r.engine_namespace ?? '')));
  const dropped: string[] = [];
  const nonEmpty: string[] = [];
  for (const id of await listEngineNamespaces(runner)) {
    if (referenced.has(id) || !isEngineNamespaceId(id)) continue;
    try {
      await dropEngineNamespaceIfExists(runner, id);
      dropped.push(id);
    } catch {
      nonEmpty.push(id);
    }
  }
  return { dropped, nonEmpty };
}

/** The metadata of a new `RIA_UNIV_Namespace` row. */
export interface NamespaceRecordInput {
  name: string;
  metamodel: string;
  role: string;
  owningApplication: string;
  contentHash?: string;
  /** Reuse this engine namespace instead of creating one (rename: re-point, never move). */
  engineNamespace?: string;
}

/**
 * Create RiaCore namespace `input.name`: a new engine namespace (unless one is
 * given) and the `RIA_UNIV_Namespace` row that points to it. Run both in the
 * caller's transaction when there is one. Returns the engine namespace.
 */
export async function createNamespaceRecord(runner: NamespaceQueryRunner, input: NamespaceRecordInput): Promise<string> {
  const engineNamespace = input.engineNamespace ?? generateEngineNamespaceId();
  engineNamespaceIdentifier(engineNamespace);
  if (input.engineNamespace === undefined) await createEngineNamespace(runner, engineNamespace);
  await runner.runQuery(
    `CREATE (:RIA_UNIV_Namespace {name: $name, metamodel: $metamodel, namespace_role: $role,
       namespace_owning_application: $app, content_hash: $hash, engine_namespace: $engine})`,
    {
      name: input.name,
      metamodel: input.metamodel,
      role: input.role,
      app: input.owningApplication,
      hash: input.contentHash ?? '',
      engine: engineNamespace,
    },
  );
  return engineNamespace;
}
