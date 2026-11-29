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
 * Persistor internal helpers — shared utility functions used by store, load, and repair.
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import { randomBytes } from 'node:crypto';
import type { IDbModule, DbTransaction } from '../db/db-module.js';
import type { ImportLogger } from '../infra/logger.js';
import { parseTable } from './serializer.js';
import { CANONICAL_REL_TABLES, CANONICAL_NODE_TABLES, getCanonicalNodeTable } from '../db/schema.js';
import { getTableByName, getTablesByLayer, type TableDef } from './table-registry.js';
import { serializeTable, serializeRecord } from './serializer.js';
import { sortCrossNsRelationshipInstances, sortCrossNsInstanceRelEdges } from './persistor-sort.js';
import type { LoadProgressEvent, OnLoadProgress, NodeKeyAttrMap, EdgeKeyAttrMap } from './persistor-types.js';
import { LOAD_BATCH_SIZE } from './persistor-types.js';
import { isReservedRow } from '../namespaces/reserved-namespaces.js';
import { deleteNamespaceCategorization } from './category-links.js';
import { dropEngineNamespaceIfExists, findEngineNamespace, inNamespace } from '../namespaces/engine-namespaces.js';

// ── Internal helpers ───────────────────────────────────────────────────────────

/**
 * Write `content` to `filePath` atomically: write to `${filePath}.tmp-<rand>`,
 * fsync, then rename over the target. rename() is atomic on a single volume, so
 * a concurrent/subsequent reader sees either the complete old or complete new
 * content — never partial/empty/intermingled. On any failure the
 * temp file is removed and the original target is left untouched, then the error
 * is rethrown.
 */
export function writeFileAtomic(filePath: string, content: string): void {
  const tmpPath = `${filePath}.tmp-${randomBytes(8).toString('hex')}`;
  let fd: number | undefined;
  try {
    // Write the full content and fsync so the bytes are durable on disk before
    // the rename makes them visible at the target path.
    fd = fs.openSync(tmpPath, 'w');
    fs.writeSync(fd, content, null, 'utf-8');
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = undefined;

    // rename() atomically replaces the target on a single volume.
    renameWithRetry(tmpPath, filePath);
  } catch (err) {
    // Leave the original target untouched; clean up the temp file on failure.
    if (fd !== undefined) {
      try { fs.closeSync(fd); } catch { /* already closed / unusable */ }
    }
    try { fs.rmSync(tmpPath, { force: true }); } catch { /* best-effort cleanup */ }
    throw err;
  }
}

/** Errors that indicate a transient Windows file-lock, not a real failure. */
const TRANSIENT_RENAME_CODES = new Set(['EPERM', 'EACCES', 'EBUSY']);

/** True for the sharing-violation codes that `renameWithRetry` retries. */
export function isTransientRenameError(err: unknown): boolean {
  return TRANSIENT_RENAME_CODES.has((err as NodeJS.ErrnoException | undefined)?.code ?? '');
}

/**
 * `fs.renameSync` with a bounded retry for transient sharing violations.
 *
 * On Windows a rename over an existing target fails with EPERM/EACCES/EBUSY
 * whenever another process holds a handle on either path — antivirus and the
 * search indexer both open files opportunistically right after they are
 * written, so a rewrite-heavy loop hits this regularly even though nothing is
 * wrong. POSIX has no such behaviour, so this loop is a no-op there.
 *
 * Directory renames are more exposed than file renames: Windows refuses to
 * rename a directory while any file inside it is open, even with delete
 * sharing, so a scanner reading one carrier blocks the whole move. Callers
 * moving directories pass a larger budget.
 *
 * The retry stays synchronous (busy-wait) to keep `writeFileAtomic` sync, and
 * rethrows the original error once the attempts are exhausted so the caller's
 * cleanup and error contract are unchanged.
 */
export function renameWithRetry(
  from: string,
  to: string,
  opts: { attempts?: number; stepMs?: number; maxDelayMs?: number } = {},
): void {
  const { attempts = 10, stepMs = 5, maxDelayMs = Number.POSITIVE_INFINITY } = opts;
  for (let attempt = 1; ; attempt++) {
    try {
      fs.renameSync(from, to);
      return;
    } catch (err) {
      if (attempt >= attempts || !isTransientRenameError(err)) throw err;
      sleepSync(Math.min(attempt * stepMs, maxDelayMs));
    }
  }
}

/** Block the current thread for `ms` milliseconds without an event-loop turn. */
function sleepSync(ms: number): void {
  const until = Date.now() + ms;
  while (Date.now() < until) { /* busy-wait: writeFileAtomic must stay sync */ }
}

/** Escape single quotes for inline Cypher string literals. */
export function e(s: string): string {
  return s.replace(/\\/g, '\\\\').replace(/'/g, "\\'");
}

/**
 * Normalize Kuzu row keys: strip the "alias." prefix that RETURN n.* produces.
 */
export function normalizeRow(row: Record<string, unknown>): Record<string, unknown> {
  const result: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(row)) {
    const dotIdx = key.indexOf('.');
    result[dotIdx >= 0 ? key.slice(dotIdx + 1) : key] = value;
  }
  return result;
}

/**
 * Produce a Cypher-safe literal for a value.
 */
export function sqlVal(value: unknown): string {
  if (value === null || value === undefined) return 'NULL';
  if (typeof value === 'boolean') return value ? 'true' : 'false';
  if (typeof value === 'number') return String(value);
  return `'${e(String(value))}'`;
}

/** Parse the attributes JSON column of a record into a plain object. */
export function parseAttrs(record: Record<string, unknown>): Record<string, unknown> {
  const raw = record.attributes;
  if (typeof raw === 'object' && raw !== null) return raw as Record<string, unknown>;
  try { return JSON.parse(String(raw ?? '{}')) as Record<string, unknown>; }
  catch { return {}; }
}

/**
 * Safely emit a progress event, catching any exception from the callback.
 * Logs a WARN and continues so a misbehaving callback never aborts the load.
 */
export function emitProgress(
  onProgress: OnLoadProgress | undefined,
  event: LoadProgressEvent,
  logger: ImportLogger
): void {
  if (!onProgress) return;
  try {
    onProgress(event);
  } catch (err) {
    logger.warn(`onProgress callback threw: ${String(err)}`);
  }
}

/**
 * Issue batched UNWIND queries for a set of rows, at most LOAD_BATCH_SIZE rows per query.
 * Accepts an optional DbTransaction; falls back to dbModule.runQuery if not provided.
 *
 * The statement is the caller's. One that creates namespace content carries
 * the namespace's inline target inside each created node pattern
 * (`CREATE (:RIA_UNIV_ConceptInstance {…} IN ns_…)`, see
 * docs/knowledge/persistence/native-namespaces.md); one that creates a global
 * record carries none.
 */
export async function batchInsertNodes(
  query: string,
  rows: Record<string, unknown>[],
  dbModule: IDbModule,
  tx?: DbTransaction
): Promise<void> {
  const runner = tx ?? dbModule;
  let i = 0;
  while (i < rows.length) {
    const batch = rows.slice(i, i + LOAD_BATCH_SIZE);
    await runner.runQuery(query, { rows: batch });
    i += LOAD_BATCH_SIZE;
  }
}

/**
 * Rows per edge-creation statement.
 *
 * The row list travels as a `$rows` parameter, not as inlined Cypher text, so
 * the statement itself has a fixed size and batch size no longer trades off
 * against statement length. It only bounds peak memory per statement.
 *
 * Was 200 while the list was inlined: each batch then produced a multi-KB
 * statement that had to be parsed and planned from scratch, which cost about
 * 245us per edge on its own — more than the insert itself (measured at 20k
 * nodes: 331us/edge inlined vs 24us/edge parameterized).
 */
export const EDGE_BATCH_SIZE = 2000;

/**
 * Build the UNWIND edge-creation statement for a relationship table.
 *
 * Two points to the shape, both measured (20k concept instances, 20k edges):
 *
 *  - The rows travel as `$rows`. Inlining them as Cypher text made every batch
 *    a fresh statement to parse and plan: 331us/edge, independent of data size.
 *
 *  - Each endpoint gets its OWN `MATCH` with the key inside the node pattern,
 *    which RiaGraph resolves as a primary-key lookup: 24us/edge, flat from 2k
 *    to 70k concept instances. The comma-joined alternative
 *    (`MATCH (src:T), (tgt:T) WHERE src.node_id = ... AND tgt.node_id = ...`)
 *    is planned as a join whose cost grows with namespace size — 27us/edge at
 *    2k instances but 95us/edge at 20k — which is what made loading a large
 *    namespace from ria-data take minutes.
 *
 * The two-MATCH shape relies on RiaGraph's planner. The retired `ladybug`
 * engine evaluated the second MATCH once against the first UNWIND row and wired
 * every edge in the batch to that row's target (50 distinct pairs produced 50
 * edges sharing one target).
 */
function buildEdgeCreateQuery(relTable: string, extraCols: readonly string[] = [], engineNamespace?: string): string {
  const relTableDef = CANONICAL_REL_TABLES.find(t => t.name === relTable);
  if (!relTableDef) throw new Error(`Canonical relationship table not found: ${relTable}`);
  const cols = relTableDef.columns ?? [];
  const known = new Set(['edge_instance_id', 'relationship', 'metamodel', ...extraCols]);
  const propParts = cols
    .map(col => `${col.name}: ${known.has(col.name) ? `item.${col.name}` : 'null'}`)
    .join(', ');
  // A member edge is created in its namespace (inline target after the
  // property map); a global edge (cross-namespace) gets no selector and lands
  // in GLOBAL. The endpoint MATCHes stay unrestricted: node_id is a global key.
  const target = relTableDef.namespacePlacement === 'member'
    ? ` ${inNamespace(requireMemberNamespace(relTable, engineNamespace))}`
    : '';
  return `UNWIND $rows AS item
     MATCH (src:RIA_UNIV_ConceptInstance {node_id: item.src})
     MATCH (tgt:RIA_UNIV_ConceptInstance {node_id: item.tgt})
     CREATE (src)-[:${relTable} { ${propParts} }${target}]->(tgt)`;
}

/** The engine namespace a member-table write needs; a missing one is a programming error. */
function requireMemberNamespace(table: string, engineNamespace: string | undefined): string {
  if (engineNamespace === undefined || engineNamespace === '') {
    throw new Error(`${table} rows are namespace members: the write needs the namespace's engine namespace`);
  }
  return engineNamespace;
}

/** A relationship instance after insertion, ready to be wired as a graph edge. */
export interface InsertedRelationshipInstance {
  source_node_id: number;
  target_node_id: number;
  edge_id: number;
  relationship: string;
  metamodel: string;
}

/**
 * Insert `RIA_UNIV_RelationshipInstance` rows into engine namespace
 * `engineNamespace` (the owning RiaCore namespace's; see
 * docs/knowledge/persistence/native-namespaces.md) and return them with the
 * `edge_id` the engine assigned, ready for {@link createInstanceRelEdges}.
 * Membership is the namespace: a `namespace` field on a row is ignored.
 *
 * `edge_id` is a SERIAL, so it only exists after the CREATE. This returns it
 * from the same statement rather than reading it back afterwards. The previous
 * approach re-queried
 *   `MATCH (ri:RIA_UNIV_RelationshipInstance)
 *    WHERE ri.namespace = ... AND ri.relationship = ...`
 * once per relationship file. Neither column is the table's key (`edge_id`
 * is), so each of those was a full scan of a table that grows as the load
 * proceeds — quadratic in the number of relationship files.
 *
 * It also dropped edges. The scan's results were keyed by
 * `source_node_id:target_node_id` in a first-wins map, so two relationship
 * instances between the SAME pair of nodes — legitimate when a metamodel
 * allows parallel edges of one relationship type, or when a source genuinely
 * repeats a pair — collapsed to one entry and every instance after the first
 * silently got no `RIA_UNIV_INSTANCE_REL` edge. Returning the ids from the
 * CREATE gives one row per created instance, so parallel edges survive.
 */
export async function insertRelationshipInstances(
  relRows: Record<string, unknown>[],
  runner: IDbModule | DbTransaction,
  engineNamespace: string,
  batchSize = LOAD_BATCH_SIZE,
): Promise<InsertedRelationshipInstance[]> {
  const query = `UNWIND $rows AS row
CREATE (ri:RIA_UNIV_RelationshipInstance {
  relationship:     row.relationship,
  metamodel:        row.metamodel,
  source_node_id:   row.source_node_id,
  target_node_id:   row.target_node_id,
  attributes:       row.attributes
} ${inNamespace(requireMemberNamespace('RIA_UNIV_RelationshipInstance', engineNamespace))})
RETURN ri.edge_id AS edge_id,
       ri.source_node_id AS source_node_id,
       ri.target_node_id AS target_node_id,
       ri.relationship AS relationship,
       ri.metamodel AS metamodel`;

  const inserted: InsertedRelationshipInstance[] = [];
  for (let i = 0; i < relRows.length; i += batchSize) {
    const returned = await runner.runQuery(query, { rows: relRows.slice(i, i + batchSize) });
    for (const row of returned) {
      inserted.push({
        source_node_id: Number(row.source_node_id),
        target_node_id: Number(row.target_node_id),
        edge_id: Number(row.edge_id),
        relationship: String(row.relationship ?? ''),
        metamodel: String(row.metamodel ?? ''),
      });
    }
  }
  return inserted;
}

/**
 * Create `RIA_UNIV_INSTANCE_REL` graph edges for a batch of resolved
 * relationship rows.  Derives the edge column list from `CANONICAL_REL_TABLES`
 * rather than hard-coding it, so schema changes propagate automatically.
 *
 * The edges are members of `engineNamespace`, the engine namespace of the
 * RiaCore namespace that owns both endpoints (instance edges are
 * intra-namespace; docs/knowledge/persistence/native-namespaces.md).
 *
 * Uses batched UNWIND queries (EDGE_BATCH_SIZE rows per query); see
 * {@link buildEdgeCreateQuery} for why the statement has the shape it has.
 */
export async function createInstanceRelEdges(
  relRows: Array<{
    source_node_id: number;
    target_node_id: number;
    edge_id: number;
    relationship: string;
    metamodel: string;
  }>,
  runner: IDbModule | DbTransaction,
  engineNamespace: string,
  batchSize = EDGE_BATCH_SIZE,
): Promise<void> {
  const query = buildEdgeCreateQuery('RIA_UNIV_INSTANCE_REL', [], engineNamespace);

  for (let i = 0; i < relRows.length; i += batchSize) {
    const rows = relRows.slice(i, i + batchSize).map(r => ({
      src: r.source_node_id,
      tgt: r.target_node_id,
      edge_instance_id: r.edge_id,
      relationship: r.relationship,
      metamodel: r.metamodel,
    }));
    await runner.runQuery(query, { rows });
  }
}

/**
 * Create `RIA_UNIV_CROSSNS_INSTANCE_REL` graph edges for a batch of resolved
 * cross-namespace rows.  Derives the edge column list from `CANONICAL_REL_TABLES`.
 * The edges are global (no selector): their endpoints keep their own
 * memberships, and the edge keeps the endpoint namespace names.
 */
export async function createCrossNsInstanceRelEdges(
  crossNsRows: Array<{
    source_node_id: number;
    target_node_id: number;
    edge_id: number;
    relationship: string;
    metamodel: string;
    source_namespace: string;
    target_namespace: string;
  }>,
  runner: IDbModule | DbTransaction,
  batchSize = EDGE_BATCH_SIZE,
): Promise<void> {
  const query = buildEdgeCreateQuery(
    'RIA_UNIV_CROSSNS_INSTANCE_REL',
    ['source_namespace', 'target_namespace'],
  );

  for (let i = 0; i < crossNsRows.length; i += batchSize) {
    const rows = crossNsRows.slice(i, i + batchSize).map(r => ({
      src: r.source_node_id,
      tgt: r.target_node_id,
      edge_instance_id: r.edge_id,
      relationship: r.relationship,
      metamodel: r.metamodel,
      source_namespace: r.source_namespace,
      target_namespace: r.target_namespace,
    }));
    await runner.runQuery(query, { rows });
  }
}

export function normalizeNodeInsertRow(row: Record<string, unknown>, table: TableDef): Record<string, unknown> {
  const normalized: Record<string, unknown> = {};
  for (const column of table.columns) {
    let value = row[column];
    if (value === undefined) value = null;
    if (value !== null && table.jsonColumns.includes(column) && typeof value === 'object') {
      value = JSON.stringify(value);
    }
    normalized[column] = value;
  }
  return normalized;
}

/**
 * The UNWIND insert statement for `table`. A namespace member table (concept
 * instances, relationship records, category links) needs the engine namespace
 * its rows belong to, written as an inline target; a global table takes none,
 * and its rows land in GLOBAL.
 */
export function buildNodeInsertQuery(table: TableDef, engineNamespace?: string): string {
  const setParts = table.columns.map((c) => `${c}: row.${c}`).join(', ');
  const member = getCanonicalNodeTable(table.name)?.namespacePlacement === 'member';
  if (!member && engineNamespace !== undefined) {
    throw new Error(`${table.name} is a global table: its rows cannot be written into a namespace`);
  }
  const target = member ? ` ${inNamespace(requireMemberNamespace(table.name, engineNamespace))}` : '';
  return `UNWIND $rows AS row CREATE (:${table.name} { ${setParts} }${target})`;
}

export interface EdgeImportSpec {
  file: string;
  rel: string;
  srcTable: string;
  srcPk: string;
  dstTable: string;
  dstPk: string;
}

export function buildEdgeImportSpec(relName: string, file: string): EdgeImportSpec {
  const canonicalRel = CANONICAL_REL_TABLES.find((rel) => rel.name === relName);
  if (!canonicalRel) {
    throw new Error(`Canonical relationship table not found: ${relName}`);
  }

  const registryRel = getTableByName(relName);
  if (!registryRel || registryRel.type !== 'rel' || !registryRel.srcPk || !registryRel.dstPk) {
    throw new Error(`Table registry relationship metadata incomplete: ${relName}`);
  }

  return {
    file,
    rel: relName,
    srcTable: canonicalRel.fromTable,
    srcPk: registryRel.srcPk,
    dstTable: canonicalRel.toTable,
    dstPk: registryRel.dstPk,
  };
}

export async function loadSharedNodeTable(
  table: TableDef,
  filePath: string,
  dbModule: IDbModule,
  tx?: DbTransaction,
): Promise<number> {
  if (!fs.existsSync(filePath)) return 0;
  const rows = parseTable(fs.readFileSync(filePath, 'utf-8'));
  if (rows.length === 0) return 0;

  const batchRows = rows.map((row) => normalizeNodeInsertRow(row, table));
  await batchInsertNodes(buildNodeInsertQuery(table), batchRows, dbModule, tx);
  return rows.length;
}

/**
 * Pre-load attribute metadata from the DB.
 */
export async function loadAttributeMetadata(
  dbModule: IDbModule,
): Promise<{ nodeKeyAttrs: NodeKeyAttrMap; edgeKeyAttrs: EdgeKeyAttrMap }> {
  const nodeRows = await dbModule.runQuery(
    `MATCH (na:RIA_META_NodeAttribute) WHERE na.is_key = true OR na.is_identity = true
     RETURN na.concept AS concept, na.name AS name, na.is_identity AS is_identity
     ORDER BY na.concept, na.is_identity DESC, na.name`
  );
  const nodeKeyAttrs: NodeKeyAttrMap = new Map();
  for (const row of nodeRows) {
    const concept = String(row.concept ?? '');
    const name = String(row.name ?? '');
    if (!concept || !name) continue;
    const existing = nodeKeyAttrs.get(concept) ?? [];
    existing.push(name);
    nodeKeyAttrs.set(concept, existing);
  }

  const edgeRows = await dbModule.runQuery(
    `MATCH (ea:RIA_META_EdgeAttribute) WHERE ea.is_key = true
     RETURN ea.relationship AS relationship, ea.name AS name ORDER BY ea.relationship, ea.name`
  );
  const edgeKeyAttrs: EdgeKeyAttrMap = new Map();
  for (const row of edgeRows) {
    const rel = String(row.relationship ?? '');
    const name = String(row.name ?? '');
    if (!rel || !name) continue;
    const existing = edgeKeyAttrs.get(rel) ?? [];
    existing.push(name);
    edgeKeyAttrs.set(rel, existing);
  }

  return { nodeKeyAttrs, edgeKeyAttrs };
}

/**
 * Pre-load attribute metadata from exported meta JSON files (for file-path hash computation).
 */
export function loadAttributeMetadataFromFiles(exportDir: string): { nodeKeyAttrs: NodeKeyAttrMap; edgeKeyAttrs: EdgeKeyAttrMap } {
  const nodeKeyAttrs: NodeKeyAttrMap = new Map();
  const edgeKeyAttrs: EdgeKeyAttrMap = new Map();

  const nodeAttrPath = path.join(exportDir, 'meta', 'RIA_META_NodeAttribute.json');
  if (fs.existsSync(nodeAttrPath)) {
    const rows = parseTable(fs.readFileSync(nodeAttrPath, 'utf-8'));
    // Collect identity and key attrs separately so identity attrs sort first,
    // matching the ORDER BY na.concept, na.is_identity DESC, na.name used in loadAttributeMetadata.
    const identityAttrs = new Map<string, string[]>();
    const keyOnlyAttrs  = new Map<string, string[]>();
    for (const row of rows) {
      if (row.is_key !== true && row.is_identity !== true) continue;
      const concept = String(row.concept ?? '');
      const name = String(row.name ?? '');
      if (!concept || !name) continue;
      if (row.is_identity === true) {
        const existing = identityAttrs.get(concept) ?? [];
        existing.push(name);
        identityAttrs.set(concept, existing);
      } else {
        const existing = keyOnlyAttrs.get(concept) ?? [];
        existing.push(name);
        keyOnlyAttrs.set(concept, existing);
      }
    }
    // Merge: identity attrs first (sorted), then key-only attrs (sorted)
    const allConcepts = new Set([...identityAttrs.keys(), ...keyOnlyAttrs.keys()]);
    for (const concept of allConcepts) {
      const identity = (identityAttrs.get(concept) ?? []).sort();
      const keyOnly  = (keyOnlyAttrs.get(concept) ?? []).sort();
      nodeKeyAttrs.set(concept, [...identity, ...keyOnly]);
    }
  }

  const edgeAttrPath = path.join(exportDir, 'meta', 'RIA_META_EdgeAttribute.json');
  if (fs.existsSync(edgeAttrPath)) {
    const rows = parseTable(fs.readFileSync(edgeAttrPath, 'utf-8'));
    for (const row of rows) {
      if (row.is_key !== true) continue;
      const rel = String(row.relationship ?? '');
      const name = String(row.name ?? '');
      if (!rel || !name) continue;
      const existing = edgeKeyAttrs.get(rel) ?? [];
      existing.push(name);
      edgeKeyAttrs.set(rel, existing);
    }
    for (const [k, v] of edgeKeyAttrs) edgeKeyAttrs.set(k, v.sort());
  }

  return { nodeKeyAttrs, edgeKeyAttrs };
}

// ── Registry-driven shared-layer helpers ───────────────────────────────────────

/** Layers whose data is unconditionally cleared and re-imported on every load. */
const SHARED_LAYERS: Array<'meta' | 'sourcemaster' | 'cross_namespace'> = [
  'cross_namespace', 'sourcemaster', 'meta',
];

/**
 * Build the list of Cypher DELETE statements needed to clear all shared layers
 * (meta, sourcemaster, cross_namespace) before re-import.
 *
 * Derived from the canonical schema so that adding a new table to schema.ts +
 * table-registry automatically includes it in the clearing sequence.
 *
 * Deletion order: rel tables first (edges reference nodes), then node tables.
 * Within each group the order is cross_namespace → sourcemaster → meta so that
 * foreign-key-like references are removed before the nodes they point to.
 *
 * "Rel tables first" means every edge touching a node about to be deleted, not
 * only the edges declared in a shared layer. A rel table declared in the
 * `universe` layer can still have an endpoint in a shared-layer node table —
 * RIA_UNIV_VIEW_DEFINEDBY and RIA_UNIV_VIEW_CATEGORIZEDBY both point at
 * RIA_META_Metamodel — and Kuzu refuses a plain DELETE of a node that still has
 * a connected edge. Those edges are therefore derived from the declared
 * endpoints rather than from the layer label, so a new rel table into the meta
 * layer is covered here without a further edit.
 *
 * Excludes RIA_META_SchemaVersion — that node is managed separately and must
 * survive a load cycle.
 */
export function buildSharedLayerClearStatements(
  /**
   * Which shared layers to clear. Defaults to all three, which is what an
   * unplanned load does.
   *
   * A load now clears only the layers its plan names
   * (persistor-shared-layer-sync), so this is a parameter rather than a
   * constant. The order of the selected layers is preserved from
   * `SHARED_LAYERS`, not from the caller's array, because the order is a
   * correctness property (edges before nodes, cross-namespace before
   * sourcemaster before meta) and not a caller's choice.
   */
  layers: ReadonlyArray<'meta' | 'sourcemaster' | 'cross_namespace'> = SHARED_LAYERS,
): string[] {
  const selected = SHARED_LAYERS.filter(l => layers.includes(l));
  const stmts: string[] = [];
  const clearedNodeTables = new Set(
    CANONICAL_NODE_TABLES
      .filter(t => (selected as string[]).includes(t.layer) && t.name !== 'RIA_META_SchemaVersion')
      .map(t => t.name),
  );
  const emittedRels = new Set<string>();
  const clearRel = (name: string): void => {
    if (emittedRels.has(name)) return;
    emittedRels.add(name);
    stmts.push(`MATCH ()-[r:${name}]->() DELETE r`);
  };

  // 1. Rel tables — edges must be deleted before the nodes they connect.
  for (const layer of selected) {
    for (const rel of CANONICAL_REL_TABLES.filter(t => t.layer === layer)) {
      clearRel(rel.name);
    }
  }

  // 1b. Rel tables from any other layer that reference a node table cleared in
  // step 2. Without these the node DELETE fails with "has connected edges in
  // table <rel> in the bwd direction, which cannot be deleted".
  //
  // This is also why a selective clear needs a rewire step afterwards: clearing
  // `meta` alone still destroys RIA_UNIV_VIEW_DEFINEDBY and
  // RIA_UNIV_VIEW_CATEGORIZEDBY, which belong to the universe layer. The load
  // re-creates them (see the universe rewire in persistor-load.ts).
  for (const rel of CANONICAL_REL_TABLES) {
    if (clearedNodeTables.has(rel.fromTable) || clearedNodeTables.has(rel.toTable)) {
      clearRel(rel.name);
    }
  }

  // 2. Node tables — safe to delete after all edges are gone.
  for (const layer of selected) {
    const nodeTables = CANONICAL_NODE_TABLES.filter(
      t => t.layer === layer && t.name !== 'RIA_META_SchemaVersion',
    );
    for (const node of nodeTables) {
      stmts.push(`MATCH (n:${node.name}) DELETE n`);
    }
  }

  return stmts;
}

/**
 * Determine whether a rel table has an endpoint that references
 * `RIA_UNIV_Namespace`. Such edges must be imported *after* the namespace
 * loop because namespace nodes are created inside that loop.
 */
function isNamespaceDependentRel(rel: typeof CANONICAL_REL_TABLES[number]): boolean {
  return rel.fromTable === 'RIA_UNIV_Namespace' || rel.toTable === 'RIA_UNIV_Namespace';
}

/**
 * Build EdgeImportSpec entries for all rel tables in the given layers,
 * split into two groups:
 *
 * - `immediate`: can be imported right after the shared node tables
 * - `deferred`:  must wait until after the namespace loop (they reference
 *                RIA_UNIV_Namespace nodes that don't exist yet)
 *
 * Each spec's `file` is set to `{layerDir}/{relName}.json` so the caller
 * can resolve it relative to the export directory.
 */
export function buildSharedEdgeImportSpecs(
  layers: Array<'meta' | 'sourcemaster'>,
): { immediate: EdgeImportSpec[]; deferred: EdgeImportSpec[] } {
  const immediate: EdgeImportSpec[] = [];
  const deferred: EdgeImportSpec[] = [];

  for (const layer of layers) {
    const relTables = getTablesByLayer(layer).filter(t => t.type === 'rel');
    const layerDir = layer === 'meta' ? 'meta' : 'sourcemaster';

    for (const regEntry of relTables) {
      const canonical = CANONICAL_REL_TABLES.find(r => r.name === regEntry.name);
      if (!canonical) continue;

      const spec = buildEdgeImportSpec(regEntry.name, `${layerDir}/${regEntry.name}.json`);

      if (isNamespaceDependentRel(canonical)) {
        deferred.push(spec);
      } else {
        immediate.push(spec);
      }
    }
  }

  return { immediate, deferred };
}

/**
 * One file written by {@link exportLayer}, carrying the exact bytes that were
 * written to it.
 *
 * `content` is returned rather than left to be read back by the caller on
 * purpose. A caller that needs a hash of a written file (the sourcemaster
 * carrier in the manifest) must hash what the writer *intended* to write: a
 * read-back would record a digest of whatever ended up on disk after the write,
 * so a short, re-encoded or line-ending-mangled write would be recorded as the
 * truth and load's later verification would pass on corrupt data. Returning the
 * written content also spares an extra read of every file on every store, and
 * gives store, load and repair a single byte-for-byte reference.
 */
export interface ExportedLayerFile {
  /** ria-data-relative path, forward slashes. */
  relPath: string;
  /** The exact serialized UTF-8 content written to this path. */
  content: string;
  rowCount: number;
}

/**
 * Export a shared layer (meta, sourcemaster, cross_namespace) to a subdirectory.
 *
 * Returns the total record count across the layer plus, for each file written,
 * its ria-data-relative path and the exact content written — see
 * {@link ExportedLayerFile}.
 */
export async function exportLayer(
  layer: 'meta' | 'sourcemaster' | 'cross_namespace',
  layerDir: string,
  dbModule: IDbModule,
  fileInventory: Record<string, number>,
  exportDir: string,
): Promise<{ totalRecords: number; files: ExportedLayerFile[] }> {
  fs.mkdirSync(layerDir, { recursive: true });
  const tables = getTablesByLayer(layer);
  let totalRecords = 0;
  const files: ExportedLayerFile[] = [];

  for (const table of tables) {
    let rows: Record<string, unknown>[];
    if (table.customQuery) {
      rows = await dbModule.runQuery(table.customQuery);
    } else if (table.type === 'node') {
      const raw = await dbModule.runQuery(`MATCH (n:${table.name}) RETURN n.*`);
      rows = raw.map(normalizeRow);
    } else {
      const srcPk = table.srcPk ?? 'node_id';
      const dstPk = table.dstPk ?? 'node_id';
      rows = await dbModule.runQuery(
        `MATCH (src)-[r:${table.name}]->(dst) RETURN src.${srcPk} AS src_${srcPk}, dst.${dstPk} AS dst_${dstPk}`
      );
    }

    // Reserved namespaces (staging, retired and Git-update generations, plan
    // WP10) are never snapshot content: drop their rows, the edges that name
    // them and the records of their scratch sources.
    rows = rows.filter((row) => !isReservedRow(row));

    // For RIA_UNIV_CrossNSRelationshipInstance, use a stable content-based sort
    // instead of the ephemeral edge_id primary key. This prevents false diffs
    // when the DB assigns new edge_ids after a load/store cycle.
    let content: string;
    if (table.name === 'RIA_UNIV_CrossNSRelationshipInstance') {
      const sorted = sortCrossNsRelationshipInstances(rows);
      const recordLines = sorted.map(record => serializeRecord(record, table.jsonColumns, table.omitColumns));
      content = recordLines.length === 0
        ? "[]\n"
        : "[\n" + recordLines.join(",\n") + "\n]\n";
    } else if (table.name === 'RIA_UNIV_CROSSNS_INSTANCE_REL') {
      // Sort cross-namespace instance rel edges by source → destination →
      // relationship to keep all edges from the same source grouped together.
      // This prevents reordering of occurs_at / has_direct_requirements within
      // a malfunction's block on every store cycle.
      const sorted = sortCrossNsInstanceRelEdges(rows);
      const recordLines = sorted.map(record => serializeRecord(record, table.jsonColumns, table.omitColumns));
      content = recordLines.length === 0
        ? "[]\n"
        : "[\n" + recordLines.join(",\n") + "\n]\n";
    } else if (table.name === 'RIA_UNIV_NamespaceRelation') {
      // Sort NamespaceRelation by content fields instead of ephemeral rel_id.
      // rel_id is a SERIAL that changes after load/store cycles.
      content = serializeTable(rows, 'source_namespace', table.jsonColumns, table.omitColumns);
    } else {
      content = serializeTable(rows, table.primaryKey, table.jsonColumns, table.omitColumns);
    }

    const filePath = path.join(layerDir, `${table.name}.json`);
    fs.writeFileSync(filePath, content, 'utf-8');

    const relPath = path.relative(exportDir, filePath).replace(/\\/g, '/');
    fileInventory[relPath] = rows.length;
    totalRecords += rows.length;
    files.push({ relPath, content, rowCount: rows.length });
  }

  return { totalRecords, files };
}

/**
 * Inline the deleteNamespace logic (adapted from backend/src/services/namespace.ts).
 * Deletes in dependency order without requiring the namespace to exist first.
 * Accepts an optional DbTransaction; falls back to dbModule.runQuery if not provided.
 */
export async function deleteNamespace(name: string, dbModule: IDbModule, tx?: DbTransaction): Promise<void> {
  const runner = tx ?? dbModule;
  await deleteNamespaceCategorization(runner, name);

  // Views sourced on this namespace are cascade-deleted below. Their canvas
  // layout records are keyed ('view:<viewName>', '<ns>#<stable_path>'), which
  // the `element_key = <name>` statement at the end does NOT match — that one
  // only clears namespace *tiles*, whose Element_Key is the bare namespace name
  // (spec-view.md Phase 4.2). Collect the names first: after the cascade the
  // views are gone and there is nothing left to derive the Element_Kind from.
  const cascadedViewRows = await runner.runQuery(
    `MATCH (v:RIA_UNIV_View)-[:RIA_UNIV_VIEW_SOURCE]->(ns:RIA_UNIV_Namespace)
     WHERE ns.name = $name RETURN DISTINCT v.name AS name`,
    { name },
  );
  const cascadedViewNames = cascadedViewRows.map((row) => String(row.name ?? '')).filter((n) => n.length > 0);

  // Content lives in the namespace's engine namespace
  // (docs/knowledge/persistence/native-namespaces.md); a name without a row
  // has no content to delete, only name-keyed records.
  const engineNamespace = await findEngineNamespace(runner, name);
  const sel = engineNamespace === null ? null : inNamespace(engineNamespace);

  const stmts = [
    ...(sel === null ? [] : [
      // INSTANCE_REL edges are members of the namespace that owns them.
      `MATCH (:RIA_UNIV_ConceptInstance)-[r:RIA_UNIV_INSTANCE_REL ${sel}]->(:RIA_UNIV_ConceptInstance) DELETE r`,
      `MATCH (ri:RIA_UNIV_RelationshipInstance ${sel}) DELETE ri`,
      // CROSSNS_INSTANCE_REL edges are global and span two namespaces by definition,
      // so either endpoint being in the deleted namespace is a reason to remove the edge.
      `MATCH (a:RIA_UNIV_ConceptInstance)-[r:RIA_UNIV_CROSSNS_INSTANCE_REL]->(b:RIA_UNIV_ConceptInstance)
       WHERE namespace(a) = '${engineNamespace}' OR namespace(b) = '${engineNamespace}' DELETE r`,
    ]),
    `MATCH (x:RIA_UNIV_CrossNSRelationshipInstance) WHERE x.source_namespace = '${e(name)}' OR x.target_namespace = '${e(name)}' DELETE x`,
    ...(sel === null ? [] : [`MATCH (ci:RIA_UNIV_ConceptInstance ${sel}) DETACH DELETE ci`]),
    `MATCH (nr:RIA_UNIV_NamespaceRelation)-[r:RIA_UNIV_NSR_SOURCE]->()
     WHERE nr.source_namespace = '${e(name)}' OR nr.target_namespace = '${e(name)}' DELETE r`,
    `MATCH (nr:RIA_UNIV_NamespaceRelation)-[r:RIA_UNIV_NSR_TARGET]->()
     WHERE nr.source_namespace = '${e(name)}' OR nr.target_namespace = '${e(name)}' DELETE r`,
    `MATCH (nr:RIA_UNIV_NamespaceRelation)
     WHERE nr.source_namespace = '${e(name)}' OR nr.target_namespace = '${e(name)}' DELETE nr`,
    // A view is derived and does not outlive its sources: deleting a namespace
    // deletes every view that references it as a source, regardless of how many
    // other source namespaces those views have (docs/coreSpecs/RiaViews.md — views
    // do not outlive their sources). Must run BEFORE the namespace DETACH DELETE
    // below, because that statement removes the VIEW_SOURCE edge itself, after
    // which the views referencing this namespace can no longer be found this way.
    // DETACH DELETE on the view node removes its VIEW_DEFINEDBY/CATEGORIZEDBY/
    // SOURCE edges in the same step — a view has no other stored content to clean up.
    `MATCH (v:RIA_UNIV_View)-[:RIA_UNIV_VIEW_SOURCE]->(ns:RIA_UNIV_Namespace)
     WHERE ns.name = '${e(name)}' WITH DISTINCT v DETACH DELETE v`,
    // DETACH DELETE removes the namespace node and ALL directly-attached edges,
    // which includes RIA_UNIV_NamespaceConnection edges to/from this namespace —
    // those are implicitly cleaned up here without a separate statement.
    `MATCH (ns:RIA_UNIV_Namespace) WHERE ns.name = '${e(name)}' DETACH DELETE ns`,
    // Remove the canvas layout record(s) for this namespace. The Layout_Key for
    // an imported namespace tile is ('imported', <name>) and for an analysis tile
    // is ('analysis', <name>). Deleting by element_key covers both roles in one
    // statement so the layout file written by the next universe-scoped auto-save
    // reflects the current (reduced) tile set rather than keeping a stale record.
    `MATCH (l:RIA_UNIV_CanvasLayout) WHERE l.element_key = '${e(name)}' DELETE l`,
    // Companion statement for the views cascade-deleted above: their layout
    // records are keyed by Element_Kind 'view:<viewName>', never by the
    // namespace name, so the statement above cannot reach them and they would
    // otherwise survive as orphans that no resolver ever prunes.
    ...cascadedViewNames.map(
      (viewName) => `MATCH (l:RIA_UNIV_CanvasLayout) WHERE l.element_kind = 'view:${e(viewName)}' DELETE l`,
    ),
  ];

  for (const stmt of stmts) {
    await runner.runQuery(stmt);
  }
  // Restrictive: fails, instead of deleting, if any member row survived.
  if (engineNamespace !== null) await dropEngineNamespaceIfExists(runner, engineNamespace);

  // Only checkpoint when not in a transaction (checkpoint commits implicitly)
  if (!tx) {
    await dbModule.checkpoint();
  }
}
