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
 * In-place upgrade of an attribute-layout database to native namespaces
 * (docs/knowledge/persistence/native-namespaces.md, "Database layout and
 * upgrade").
 *
 * A database recorded as exactly `SCHEMA_VERSION` keeps namespace membership in
 * a `namespace` STRING column on the content tables. The upgrade, in ONE
 * transaction:
 *
 *   1. adds `engine_namespace` to `RIA_UNIV_Namespace`;
 *   2. creates a row for every namespace name that content uses but no row
 *      names (reported), so no content is left without a namespace;
 *   3. per namespace: creates an engine namespace, sets the pointer and moves
 *      its content into it (`SET x IN ns_…`), intra-namespace edges included;
 *   4. drops the `namespace` columns and restricts every other canonical table
 *      to GLOBAL;
 *   5. checks invariants I1–I4 and records `DB_LAYOUT_VERSION`.
 *
 * Any failure rolls everything back (verified against RiaGraph eb7c57c: column
 * changes, namespace DDL and memberships all revert), and the caller falls
 * back to the existing mismatch handling (rebuild from ria-data).
 */

import { parseReservedNamespaceName, RESERVED_NAMESPACE_ROLES } from '@riacore/app-contracts';
import {
  CANONICAL_NODE_TABLES,
  CANONICAL_REL_TABLES,
  DB_LAYOUT_VERSION,
  DB_SCHEMA_VERSION_NODE_ID,
  DB_SCHEMA_VERSION_TABLE,
  SCHEMA_VERSION,
} from './schema.js';
import {
  createEngineNamespace,
  generateEngineNamespaceId,
  engineNamespaceIdentifier,
  NAMESPACE_MEMBER_NODE_TABLES,
  type NamespaceQueryRunner,
  verifyNamespaceInvariants,
} from '../namespaces/engine-namespaces.js';

/** The legacy layout's namespace-carrying column on every member node table. */
const LEGACY_COLUMN = 'namespace';

export interface NamespaceLayoutUpgradeResult {
  /** Namespaces moved into engine namespaces. */
  namespaces: number;
  /** Names content used without a `RIA_UNIV_Namespace` row; a row was created for each. */
  createdRows: string[];
  /** Category links with no namespace value whose element no longer exists; deleted. */
  droppedLinks: number;
}

async function columnsOf(runner: NamespaceQueryRunner, table: string): Promise<Set<string>> {
  const rows = await runner.runQuery(`CALL table_info('${table}') RETURN name`);
  return new Set(rows.map((r) => String(r.name)));
}

/**
 * True when the database uses the attribute layout this module upgrades: the
 * version record is exactly `SCHEMA_VERSION` and the concept table still has
 * its `namespace` column.
 */
export async function needsNamespaceLayoutUpgrade(runner: NamespaceQueryRunner, recordedVersion: string | undefined): Promise<boolean> {
  if (recordedVersion !== SCHEMA_VERSION) return false;
  return (await columnsOf(runner, 'RIA_UNIV_ConceptInstance')).has(LEGACY_COLUMN);
}

function roleFor(name: string): string {
  const reserved = parseReservedNamespaceName(name);
  if (reserved) return RESERVED_NAMESPACE_ROLES[reserved.kind];
  return 'imported';
}

/**
 * Run the upgrade on `runner`, which must be a connection with no transaction
 * open. Throws (after rolling back) when any step or the final invariant check
 * fails.
 */
export async function upgradeNamespaceLayout(runner: NamespaceQueryRunner): Promise<NamespaceLayoutUpgradeResult> {
  await runner.runQuery('BEGIN TRANSACTION');
  try {
    const result = await upgradeInTransaction(runner);
    await runner.runQuery('COMMIT');
    return result;
  } catch (error) {
    try { await runner.runQuery('ROLLBACK'); } catch { /* the upgrade's own error is the one to report */ }
    throw error;
  }
}

async function upgradeInTransaction(runner: NamespaceQueryRunner): Promise<NamespaceLayoutUpgradeResult> {
  if (!(await columnsOf(runner, 'RIA_UNIV_Namespace')).has('engine_namespace')) {
    await runner.runQuery('ALTER TABLE RIA_UNIV_Namespace ADD engine_namespace STRING');
  }

  const memberTables: string[] = [];
  for (const table of NAMESPACE_MEMBER_NODE_TABLES) {
    if ((await columnsOf(runner, table)).has(LEGACY_COLUMN)) memberTables.push(table);
  }

  // Every name in use: the namespace rows plus whatever content carries.
  const rowNames = new Set(
    (await runner.runQuery('MATCH (ns:RIA_UNIV_Namespace) RETURN ns.name AS name')).map((r) => String(r.name)),
  );
  const contentNames = new Map<string, string>(); // name -> a metamodel seen on its content
  for (const table of memberTables) {
    const metamodelColumn = table === 'RIA_UNIV_CategoryLink' || table === 'RIA_UNIV_RelCategoryLink' ? 'category_metamodel' : 'metamodel';
    const rows = await runner.runQuery(
      `MATCH (x:${table}) WHERE x.${LEGACY_COLUMN} IS NOT NULL AND x.${LEGACY_COLUMN} <> ''
       RETURN x.${LEGACY_COLUMN} AS name, min(x.${metamodelColumn}) AS metamodel`,
    );
    for (const row of rows) {
      const name = String(row.name);
      if (!contentNames.has(name)) contentNames.set(name, String(row.metamodel ?? ''));
    }
  }

  const createdRows: string[] = [];
  for (const [name, metamodel] of contentNames) {
    if (rowNames.has(name)) continue;
    await runner.runQuery(
      `CREATE (:RIA_UNIV_Namespace {name: $name, metamodel: $metamodel, namespace_role: $role,
         namespace_owning_application: '', content_hash: ''})`,
      { name, metamodel, role: roleFor(name) },
    );
    rowNames.add(name);
    createdRows.push(name);
  }

  const engineIds: string[] = [];
  for (const name of [...rowNames].sort()) {
    const id = generateEngineNamespaceId();
    engineIds.push(id);
    await createEngineNamespace(runner, id);
    await runner.runQuery(`MATCH (ns:RIA_UNIV_Namespace {name: $name}) SET ns.engine_namespace = $id`, { name, id });
    const target = engineNamespaceIdentifier(id);
    // Edges first, while their endpoints still carry the legacy column.
    if (memberTables.includes('RIA_UNIV_ConceptInstance')) {
      await runner.runQuery(
        `MATCH (a:RIA_UNIV_ConceptInstance)-[r:RIA_UNIV_INSTANCE_REL]->(:RIA_UNIV_ConceptInstance)
         WHERE a.${LEGACY_COLUMN} = $name SET r IN ${target}`,
        { name },
      );
    }
    for (const table of memberTables) {
      await runner.runQuery(`MATCH (x:${table}) WHERE x.${LEGACY_COLUMN} = $name SET x IN ${target}`, { name });
    }
  }

  // The attribute layout allowed category links without a namespace value;
  // they belonged to the namespace of the element they point to. Move them
  // there, and drop the ones whose element is gone (load could not serialize
  // them either: "Orphaned category identity").
  let droppedLinks = 0;
  for (const [table, element, key] of [
    ['RIA_UNIV_CategoryLink', 'RIA_UNIV_ConceptInstance', 'node_id'],
    ['RIA_UNIV_RelCategoryLink', 'RIA_UNIV_RelationshipInstance', 'edge_id'],
  ] as const) {
    if (!memberTables.includes(table)) continue;
    for (const id of engineIds) {
      await runner.runQuery(
        `MATCH (l:${table} IN GLOBAL), (x:${element} IN ${engineNamespaceIdentifier(id)}) WHERE l.${key} = x.${key}
         SET l IN ${engineNamespaceIdentifier(id)}`,
      );
    }
    const left = await runner.runQuery(`MATCH (l:${table} IN GLOBAL) DELETE l RETURN count(*) AS n`);
    droppedLinks += Number(left[0]?.n ?? 0);
  }

  for (const table of memberTables) {
    await runner.runQuery(`ALTER TABLE ${table} DROP ${LEGACY_COLUMN}`);
  }
  for (const table of [...CANONICAL_NODE_TABLES, ...CANONICAL_REL_TABLES]) {
    if (table.namespacePlacement === 'member') continue;
    await runner.runQuery(`ALTER TABLE ${table.name} SET NAMESPACES GLOBAL`);
  }

  const problems = await verifyNamespaceInvariants(runner);
  if (problems.length > 0) {
    throw new Error(`Namespace layout upgrade left an inconsistent database: ${problems.join('; ')}`);
  }

  await runner.runQuery(
    `MATCH (sv:${DB_SCHEMA_VERSION_TABLE}) WHERE sv.id = $id SET sv.schema_version = $version, sv.updated_at = $now`,
    { id: DB_SCHEMA_VERSION_NODE_ID, version: DB_LAYOUT_VERSION, now: new Date().toISOString() },
  );
  return { namespaces: rowNames.size, createdRows, droppedLinks };
}

