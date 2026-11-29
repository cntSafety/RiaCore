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
 * Staged import runs and their publication (importer plug-in plan WP12,
 * proposal §3 "Run lifecycle with a staging namespace").
 *
 * A run streams its batches into a reserved staging namespace
 * (`~ria.staging.<id>`); the published namespace is not touched while the
 * importer runs, so a failed or cancelled run leaves the previous import
 * intact. A completed run is published by swapping generations under the DB
 * module's exclusive scope, recorded phase by phase in the publication
 * journal:
 *
 *   1. rename the published namespace to `~ria.retired.<id>`;
 *   2. rename the staging namespace to the target name;
 *   3. apply authored boundary repairs, namespace connections, categorization
 *      edges and view sources to the new generation;
 *   4. record the commit decision; then write the source record, complete the
 *      run and apply a deferred metamodel rewrite (from the journal, so a
 *      recovery can repeat it);
 *   5. persist the snapshot;
 *   6. delete the retired generation and close the journal entry.
 *
 * Phases 1–5 hold the exclusive scope (and the workspace's store chain, so no
 * store can wait on the lock the publication holds). Phase 6 deletes a
 * reserved, invisible generation and runs after the scope is released; see
 * the WP12 evidence for the measured lock hold time.
 *
 * A generation's content lives in its own RiaGraph engine namespace, and a
 * rename only re-points a name to it (docs/knowledge/persistence/native-namespaces.md):
 * no content row is rewritten by phases 1 and 2.
 *
 * Every phase can be repeated: a rename by namespace name converges when it
 * is run again after a partial run, and the deletion of a reserved namespace
 * is idempotent. A phase starts only after the previous one completed, so
 * while phase 2 runs the target name points at the staging generation.
 * Recovery (`recoverPublication`) before the commit decision points that name
 * back at the staging name, renames the retired generation back and drops the
 * staging namespace; after it, it completes the database phases.
 */

import { randomBytes } from 'node:crypto';
import type {
  BeginSessionParams,
  CrossNsSnapshot,
  ImpactReport,
  ImportSession,
  ImportStats,
  StoreResult,
} from '@riacore/app-contracts';
import { reservedNamespaceName, RESERVED_NAMESPACE_ROLES } from '@riacore/app-contracts';
import type { IDbModule } from '../db/db-module.js';
import { scopedDbModule } from '../db/exclusive-scope.js';
import type { ImportLogger } from '../infra/logger.js';
import { runInStoreChain, storeInChain } from '../persistor/persistor-store.js';
import { MANIFEST_ORIGIN_KEY, readSnapshotOrigin } from '../persistor/snapshot-origin.js';
import { computeUniverseFileHash } from '../persistor/hash-computer.js';
import { renameNamespaceCategorization } from '../persistor/category-links.js';
import { createNullLoggerFactory } from '../infra/logger.js';
import * as path from 'node:path';
import { advanceWorkspaceRevision } from '../workspace/workspace-revision.js';
import { classifyRiaData, evaluateSyncStates } from '../workspace/sync-evaluation.js';
import {
  collectUnreferencedSchemas,
  createImportWriteService,
  createOrReplaceNamespace,
  replaceNamespace,
  sourceIdFor,
  updateSourceConfigMeta,
  upsertSource,
  type LinkMLSchema,
  type MetamodelIdentityInput,
} from './import-write-service.js';
import { createImportCrossNsImpactService } from './import-crossns-impact-service.js';
import { categoryLinkPolicyModeOrWarn } from '../ucm/link-policy.js';
import { notReservedNamespace } from '../namespaces/reserved-namespaces.js';
import { createNamespaceRecord, engineNamespaceIdentifier, findEngineNamespace, inNamespace } from '../namespaces/engine-namespaces.js';
import {
  clearPublicationJournal,
  PUBLICATION_JOURNAL_ENCODING,
  readPublicationJournal,
  writePublicationJournal,
  type PublicationJournalEntry,
  type PublicationPhase,
} from './publication-journal.js';

/** The snapshot-origin key that ties a journal entry to the database it was written for. */
function markerKey(operationId: string): string {
  return `publication:${operationId}`;
}

/**
 * The marker row (in `RIA_UNIV_SnapshotOrigin`, which is never serialized)
 * that ties a journal entry to this database. A database rebuilt from the
 * snapshot after a crash has no marker, so a stale entry is not rolled back
 * against content that never saw the swap.
 */
async function writeMarker(db: IDbModule, entry: PublicationJournalEntry): Promise<void> {
  await db.runQuery(
    `CREATE (:RIA_UNIV_SnapshotOrigin {key: $key, hash: $hash})`,
    { key: markerKey(entry.operationId), hash: entry.staging },
  );
}

async function hasMarker(db: IDbModule, entry: PublicationJournalEntry): Promise<boolean> {
  const rows = await db.runQuery(
    `MATCH (o:RIA_UNIV_SnapshotOrigin) WHERE o.key = $key AND o.hash = $hash RETURN count(o) AS cnt`,
    { key: markerKey(entry.operationId), hash: entry.staging },
  );
  return Number(rows[0]?.cnt ?? 0) > 0;
}

async function removeMarker(db: IDbModule, entry: PublicationJournalEntry): Promise<void> {
  await db.runQuery(`MATCH (o:RIA_UNIV_SnapshotOrigin) WHERE o.key = $key DELETE o`, { key: markerKey(entry.operationId) });
}

function e(s: string): string {
  return s.replace(/\\/g, '\\\\').replace(/'/g, "\\'");
}

/** A short identifier for a staging/retired pair. */
export function newGenerationId(): string {
  return randomBytes(6).toString('hex');
}

// ---------------------------------------------------------------------------
// Staging session
// ---------------------------------------------------------------------------

/** A run writing into a staging namespace on behalf of `targetNamespace`. */
export interface StagingSession extends ImportSession {
  /** The user namespace the run publishes to. */
  targetNamespace: string;
  /** The generation identifier of the staging (and later retired) name. */
  generationId: string;
}

/**
 * Begin a run into a new staging namespace. The source record and the
 * published namespace are not touched; the run is recorded (status
 * `running`) for the target's source, linked to it when it exists.
 */
export async function beginStagingSession(
  db: IDbModule,
  params: BeginSessionParams,
): Promise<StagingSession> {
  if (!params.namespace?.trim()) throw new Error('beginStagingSession: namespace must be non-empty');
  if (!params.metamodel?.trim()) throw new Error('beginStagingSession: metamodel must be non-empty');
  const mmRows = await db.runQuery(
    `MATCH (m:RIA_META_Metamodel) WHERE m.name = $name RETURN count(m) AS cnt`,
    { name: params.metamodel },
  );
  if (Number(mmRows[0]?.cnt ?? 0) === 0) {
    throw new Error(`Metamodel '${params.metamodel}' not found. Register it before beginning a session.`);
  }
  const generationId = newGenerationId();
  const staging = reservedNamespaceName('staging', generationId);
  await createOrReplaceNamespace(db, {
    namespace: staging,
    metamodel: params.metamodel,
    namespaceRole: 'import_staging',
    namespaceOwningApplication: params.namespaceOwningApplication,
    replaceExisting: true,
  });

  const sourceId = sourceIdFor(params.sourceType, params.namespace);
  const stored = await db.runQuery(
    `MATCH (s:RIA_SRC_Source) WHERE s.source_id = $sourceId RETURN s.config_data AS cd`,
    { sourceId },
  );
  const sourceExists = stored.length > 0;
  // The run's configuration as it will be stored after publication: the
  // stored one when the caller preserves it, otherwise the run's own.
  const configSnapshot = params.preserveStoredConfigData && sourceExists
    ? String(stored[0].cd ?? '')
    : params.configData ? JSON.stringify(params.configData) : String(stored[0]?.cd ?? '');

  const runId = crypto.randomUUID();
  const startedAt = new Date().toISOString();
  await db.runQuery(
    `CREATE (:RIA_SRC_ImportRun {
      run_id: $runId, source_id: $sourceId, status: 'running', started_at: $startedAt,
      completed_at: '', stats: '', triggered_by: $triggeredBy${params.schemaId ? ', schema_id: $schemaId' : ''}
      ${configSnapshot ? ', config_snapshot: $configSnapshot' : ''}
    })`,
    {
      runId, sourceId, startedAt, triggeredBy: params.triggeredBy,
      ...(params.schemaId ? { schemaId: params.schemaId } : {}),
      ...(configSnapshot ? { configSnapshot } : {}),
    },
  );
  if (sourceExists) await linkRunToSource(db, runId, sourceId);

  return {
    sessionId: runId,
    runId,
    sourceId,
    namespace: staging,
    metamodel: params.metamodel,
    startedAt,
    triggeredBy: params.triggeredBy,
    targetNamespace: params.namespace,
    generationId,
  };
}

async function linkRunToSource(db: IDbModule, runId: string, sourceId: string): Promise<void> {
  const linked = await db.runQuery(
    `MATCH (r:RIA_SRC_ImportRun)-[:RIA_SRC_RUN_FOR]->(s:RIA_SRC_Source)
     WHERE r.run_id = $runId AND s.source_id = $sourceId RETURN count(*) AS cnt`,
    { runId, sourceId },
  );
  if (Number(linked[0]?.cnt ?? 0) > 0) return;
  await db.runQuery(
    `MATCH (r:RIA_SRC_ImportRun), (s:RIA_SRC_Source)
     WHERE r.run_id = '${e(runId)}' AND s.source_id = '${e(sourceId)}'
     CREATE (r)-[:RIA_SRC_RUN_FOR]->(s)`,
  );
}

async function markRunFailed(db: IDbModule, runId: string, error: string): Promise<void> {
  await db.runQuery(
    `MATCH (r:RIA_SRC_ImportRun) WHERE r.run_id = $runId
     SET r.status = 'failed', r.completed_at = $at, r.stats = $stats`,
    { runId, at: new Date().toISOString(), stats: JSON.stringify({ error }) },
  );
}

/**
 * End a failed or cancelled staged run: drop the staging namespace and record
 * the failure. The published namespace and its source record keep their
 * content; the source's configuration is marked dirty, as before WP12.
 */
export async function discardStagingRun(db: IDbModule, session: StagingSession, error: string): Promise<void> {
  try {
    await replaceNamespace(db, session.namespace);
  } finally {
    await markRunFailed(db, session.runId, error);
    await updateSourceConfigMeta(db, session.sourceId, { configDirty: true });
    try { await db.checkpoint(); } catch { /* best-effort, as abortSession */ }
  }
}

/** Concept and relationship rows a namespace holds (none for a namespace that does not exist). */
export async function namespaceRowCounts(db: IDbModule, namespace: string): Promise<{ concepts: number; relationships: number }> {
  const engine = await findEngineNamespace(db, namespace);
  if (engine === null) return { concepts: 0, relationships: 0 };
  const sel = inNamespace(engine);
  const [c, r] = await Promise.all([
    db.runQuery(`MATCH (ci:RIA_UNIV_ConceptInstance ${sel}) RETURN count(ci) AS n`),
    db.runQuery(`MATCH (ri:RIA_UNIV_RelationshipInstance ${sel}) RETURN count(ri) AS n`),
  ]);
  return { concepts: Number(c[0]?.n ?? 0), relationships: Number(r[0]?.n ?? 0) };
}

// ---------------------------------------------------------------------------
// Rename of a generation
// ---------------------------------------------------------------------------

/** Steps of a rename, reported to failure-injection hooks. */
export type RenameStep = 'node' | 'edges' | 'concepts' | 'relationships' | 'cross-namespace' | 'remove';

/** Namespace-level edges a rename carries over: [statement building, label]. */
const NAMESPACE_EDGES: ReadonlyArray<{ rel: string; dir: 'out' | 'in'; other: string }> = [
  { rel: 'RIA_META_DEFINEDBY', dir: 'out', other: 'RIA_META_Metamodel' },
  { rel: 'RIA_META_CATEGORIZEDBY', dir: 'out', other: 'RIA_META_Metamodel' },
  { rel: 'RIA_UNIV_NamespaceConnection', dir: 'out', other: 'RIA_UNIV_Namespace' },
  { rel: 'RIA_UNIV_NamespaceConnection', dir: 'in', other: 'RIA_UNIV_Namespace' },
  { rel: 'RIA_UNIV_VIEW_SOURCE', dir: 'in', other: 'RIA_UNIV_View' },
  { rel: 'RIA_UNIV_NSR_SOURCE', dir: 'in', other: 'RIA_UNIV_NamespaceRelation' },
  { rel: 'RIA_UNIV_NSR_TARGET', dir: 'in', other: 'RIA_UNIV_NamespaceRelation' },
  { rel: 'RIA_SRC_TARGETS_NS', dir: 'in', other: 'RIA_SRC_Source' },
];

/** Copy namespace-level edges of `from` onto `to` that `to` lacks. */
export async function copyNamespaceEdges(
  db: IDbModule,
  from: string,
  to: string,
  only?: ReadonlyArray<string>,
): Promise<void> {
  for (const { rel, dir, other } of NAMESPACE_EDGES) {
    if (only && !only.includes(rel)) continue;
    const pattern = dir === 'out'
      ? { match: `(f:RIA_UNIV_Namespace {name: $from})-[:${rel}]->(x:${other})`, exists: `(t)-[:${rel}]->(x)`, create: `(t)-[:${rel}]->(x)` }
      : { match: `(x:${other})-[:${rel}]->(f:RIA_UNIV_Namespace {name: $from})`, exists: `(x)-[:${rel}]->(t)`, create: `(x)-[:${rel}]->(t)` };
    await db.runQuery(
      `MATCH ${pattern.match}, (t:RIA_UNIV_Namespace {name: $to})
       WHERE NOT EXISTS { MATCH ${pattern.exists} }
       CREATE ${pattern.create}`,
      { from, to },
    );
  }
}

/**
 * Rename one generation from `from` to `to`. Content is not touched: it lives
 * in the generation's engine namespace, and the rename re-points the name to
 * it (docs/knowledge/persistence/native-namespaces.md, decision D4). The
 * `RIA_UNIV_Namespace` row is recreated under `to` with `from`'s engine
 * namespace, its metadata edges are copied, and the name is rewritten where
 * records carry names (cross-namespace records, namespace relations, the
 * categorization snapshot).
 *
 * Idempotent and convergent: a rename interrupted at any step completes when
 * it is run again, and a rename whose `from` is gone only finishes the name
 * rewrites. While it runs, both rows briefly point at one engine namespace
 * (invariant I2); a `to` row that points at a DIFFERENT engine namespace while
 * `from` still exists would merge two generations and is refused.
 */
export async function renameGeneration(
  db: IDbModule,
  from: string,
  to: string,
  node: { role: string; owningApplication?: string },
  onStep?: (step: RenameStep) => Promise<void> | void,
): Promise<void> {
  const fromRows = await db.runQuery(
    `MATCH (n:RIA_UNIV_Namespace) WHERE n.name = $from
     RETURN n.metamodel AS mm, n.namespace_owning_application AS app, n.content_hash AS hash,
            n.engine_namespace AS engine`,
    { from },
  );
  const toRows = await db.runQuery(
    `MATCH (n:RIA_UNIV_Namespace) WHERE n.name = $to RETURN n.engine_namespace AS engine`,
    { to },
  );
  if (fromRows.length > 0 && toRows.length === 0) {
    await createNamespaceRecord(db, {
      name: to,
      metamodel: String(fromRows[0].mm ?? ''),
      role: node.role,
      owningApplication: node.owningApplication ?? String(fromRows[0].app ?? ''),
      contentHash: String(fromRows[0].hash ?? ''),
      engineNamespace: engineNamespaceIdentifier(String(fromRows[0].engine ?? '')),
    });
  } else if (toRows.length > 0) {
    if (fromRows.length > 0 && String(toRows[0].engine ?? '') !== String(fromRows[0].engine ?? '')) {
      throw new Error(
        `Cannot rename namespace '${from}' to '${to}': '${to}' already holds a different generation`,
      );
    }
    await db.runQuery(
      `MATCH (n:RIA_UNIV_Namespace) WHERE n.name = $to
       SET n.namespace_role = $role${node.owningApplication !== undefined ? ', n.namespace_owning_application = $app' : ''}`,
      { to, role: node.role, ...(node.owningApplication !== undefined ? { app: node.owningApplication } : {}) },
    );
  }
  await onStep?.('node');
  if (fromRows.length > 0) await copyNamespaceEdges(db, from, to);
  await onStep?.('edges');
  // Concepts and relationship records follow the engine namespace; the steps
  // stay so failure-injection points keep their order.
  await onStep?.('concepts');
  await onStep?.('relationships');
  await renameNamespaceCategorization(db, from, to);
  for (const [label, column] of [
    ['RIA_UNIV_CrossNSRelationshipInstance', 'source_namespace'],
    ['RIA_UNIV_CrossNSRelationshipInstance', 'target_namespace'],
    ['RIA_UNIV_NamespaceRelation', 'source_namespace'],
    ['RIA_UNIV_NamespaceRelation', 'target_namespace'],
  ] as const) {
    await db.runQuery(`MATCH (x:${label}) WHERE x.${column} = $from SET x.${column} = $to`, { from, to });
  }
  for (const column of ['source_namespace', 'target_namespace'] as const) {
    await db.runQuery(
      `MATCH ()-[r:RIA_UNIV_CROSSNS_INSTANCE_REL]->() WHERE r.${column} = $from SET r.${column} = $to`,
      { from, to },
    );
  }
  await onStep?.('cross-namespace');
  await db.runQuery(`MATCH (n:RIA_UNIV_Namespace) WHERE n.name = $from DETACH DELETE n`, { from });
  await onStep?.('remove');
}

// ---------------------------------------------------------------------------
// Publication
// ---------------------------------------------------------------------------

/** Failure-injection points for tests: thrown errors abort the publication there. */
export interface PublicationHooks {
  /** After the journal recorded `phase` as complete. */
  afterPhase?(phase: PublicationPhase): Promise<void> | void;
  /** Inside the rename of phase 1 or 2, after `step`. */
  duringRename?(phase: 1 | 2, step: RenameStep): Promise<void> | void;
  /** Instead of persisting the snapshot in phase 5 (for example to simulate a full disk). */
  persist?(): Promise<void>;
}

export interface PublicationRequest {
  workingDir: string;
  operationId: string;
  session: StagingSession;
  /** The session parameters of the run, with the target namespace. */
  sessionParams: BeginSessionParams;
  stats: ImportStats;
  /** A metamodel rewrite the staging run deferred. */
  registration?: { schema: LinkMLSchema; name: string; identity: MetamodelIdentityInput };
  /** Persist the snapshot in phase 5 (default true). */
  persist?: boolean;
  logger: ImportLogger;
  hooks?: PublicationHooks;
  /** Revalidate an exact approved preview inside the exclusive scope, before any swap or journal. */
  validate?(scope: IDbModule): Promise<void>;
  /** Preserve source configuration for a rule-only generation change; durable across recovery. */
  categorizationOnly?: { sourceId: string };
  /**
   * Database work that belongs to the committed publication, run after the
   * commit decision and its metadata and before phase 5, with the
   * publication's database scope (it must use only that handle), so what it
   * writes is in the persisted snapshot. A failure is logged; the publication
   * stands.
   */
  beforePersist?(scope: IDbModule): Promise<void>;
}

export interface PublicationTimings {
  /** Wall time the exclusive DB scope was held (phases 1–5 and the commit metadata). */
  lockHeldMs: number;
  /** Wall time per phase, keyed `phase1` … `phase6`, plus `metadata` and `boundarySnapshot`. */
  phaseMs: Record<string, number>;
}

export interface PublicationResult {
  crossNsSnapshot: CrossNsSnapshot | null;
  impactReport: ImpactReport | null;
  reconnected: number;
  timings: PublicationTimings;
  /** Phase 5: null when persisted (or not requested), else why it failed. */
  persistError: string | null;
  /** Phase 6: null when the retired generation is gone, else why its deletion failed. */
  retireError: string | null;
  /** The phase-5 snapshot store, when it ran (not with `persist: false` or a persist hook). */
  stored: StoreResult | null;
}

/** The publication is not committed; the previous import is intact. */
export class PublicationRolledBackError extends Error {
  constructor(message: string, readonly cause?: unknown) {
    super(message);
    this.name = 'PublicationRolledBackError';
  }
}

async function namespaceIdentity(db: IDbModule, name: string): Promise<{ role: string; app: string } | null> {
  const rows = await db.runQuery(
    `MATCH (n:RIA_UNIV_Namespace) WHERE n.name = $name RETURN n.namespace_role AS role, n.namespace_owning_application AS app`,
    { name },
  );
  return rows.length ? { role: String(rows[0].role ?? ''), app: String(rows[0].app ?? '') } : null;
}

/** Write the source record, complete the run and apply a deferred metamodel rewrite. Idempotent. */
async function applyPublishedMetadata(db: IDbModule, entry: PublicationJournalEntry): Promise<void> {
  const { session, stats, registration } = entry.metadata;
  const categorizationOnly = entry.metadata.categorizationOnly;
  if (registration) {
    await createImportWriteService(db).registerMetamodelFromSchema(registration.schema, registration.name, registration.identity);
  }
  const sourceId = categorizationOnly?.sourceId ?? await upsertSource(db, session, session.configData);
  if (categorizationOnly) {
    const sources = await db.runQuery('MATCH (s:RIA_SRC_Source) WHERE s.source_id=$sourceId RETURN s.source_id AS sourceId', { sourceId });
    if (sources.length !== 1 || !stats.provenance) throw new Error('Rule-only publication is missing its source or generation provenance.');
  }
  // The source targets the published node (upsertSource only checks that it
  // targets some namespace, which may still be the retired one).
  await db.runQuery(
    `MATCH (s:RIA_SRC_Source), (n:RIA_UNIV_Namespace)
     WHERE s.source_id = $sourceId AND n.name = $target AND NOT EXISTS { MATCH (s)-[:RIA_SRC_TARGETS_NS]->(n) }
     CREATE (s)-[:RIA_SRC_TARGETS_NS]->(n)`,
    { sourceId, target: entry.target },
  );
  const completedAt = new Date().toISOString();
  await db.runQuery(
    `MATCH (r:RIA_SRC_ImportRun) WHERE r.run_id = $runId
     SET r.status = 'completed', r.completed_at = $at, r.stats = $stats`,
    { runId: entry.runId, at: completedAt, stats: JSON.stringify(stats) },
  );
  await linkRunToSource(db, entry.runId, sourceId);
  // The published provenance changes only here, after the commit decision
  // (plan WP17): a failed attempt keeps the previous one.
  await updateSourceConfigMeta(db, sourceId, categorizationOnly
    ? { lastPublished: stats.provenance! }
    : { configDirty: false, lastAppliedAt: completedAt, ...(stats.provenance ? { lastPublished: stats.provenance } : {}) });
}

/** Undo an uncommitted swap (journal phase 0–3). */
async function rollBack(db: IDbModule, entry: PublicationJournalEntry): Promise<void> {
  // The target name points at the staging generation once phase 1 completed,
  // or from the start when nothing was published.
  if (entry.phase >= 1 || !entry.hadPublished) {
    await renameGeneration(db, entry.target, entry.staging, { role: RESERVED_NAMESPACE_ROLES.staging });
  }
  if (entry.hadPublished) {
    await renameGeneration(db, entry.retired, entry.target, {
      role: entry.publishedRole, owningApplication: entry.publishedOwningApplication,
    });
  }
  await replaceNamespace(db, entry.staging);
  await markRunFailed(db, entry.runId, 'publication rolled back');
}

/**
 * Detach the retired generation from everything that is not its own, right
 * after the commit decision and still inside the exclusive scope: authored
 * links into it (the repaired ones point at the new generation; orphans are
 * in the impact report), its namespace relations and every namespace-level
 * edge. What is left is reachable only by its reserved name, so phase 6 can
 * delete it outside the scope without any reader seeing an intermediate
 * state. Idempotent.
 */
async function detachRetired(db: IDbModule, retired: string): Promise<void> {
  const p = { n: retired };
  // The retired generation's content is in its engine namespace; the
  // cross-namespace edges are global and are selected by their endpoint in
  // it. The engine deletes directed relationships only.
  const engine = await findEngineNamespace(db, retired);
  if (engine !== null) {
    const sel = inNamespace(engine);
    await db.runQuery(
      `MATCH (:RIA_UNIV_ConceptInstance ${sel})-[r:RIA_UNIV_CROSSNS_INSTANCE_REL]->(:RIA_UNIV_ConceptInstance) DELETE r`,
    );
    await db.runQuery(
      `MATCH (:RIA_UNIV_ConceptInstance)-[r:RIA_UNIV_CROSSNS_INSTANCE_REL]->(:RIA_UNIV_ConceptInstance ${sel}) DELETE r`,
    );
  }
  await db.runQuery(
    `MATCH (x:RIA_UNIV_CrossNSRelationshipInstance) WHERE x.source_namespace = $n OR x.target_namespace = $n DELETE x`, p,
  );
  await db.runQuery(
    `MATCH (nr:RIA_UNIV_NamespaceRelation) WHERE nr.source_namespace = $n OR nr.target_namespace = $n DETACH DELETE nr`, p,
  );
  await db.runQuery(`MATCH (n:RIA_UNIV_Namespace {name: $n})-[r]->() DELETE r`, p);
  await db.runQuery(`MATCH ()-[r]->(n:RIA_UNIV_Namespace {name: $n}) DELETE r`, p);
}

/** Delete the retired generation (phase 6) and release its schema records. */
async function deleteRetired(db: IDbModule, entry: PublicationJournalEntry): Promise<void> {
  await replaceNamespace(db, entry.retired);
  await collectUnreferencedSchemas(db);
}

async function timed<T>(phaseMs: Record<string, number>, key: string, fn: () => Promise<T>): Promise<T> {
  const start = performance.now();
  try {
    return await fn();
  } finally {
    phaseMs[key] = Math.round(performance.now() - start);
  }
}

/**
 * Publish a completed staging run. Throws {@link PublicationRolledBackError}
 * when it fails before the commit decision (the previous import is intact).
 * After the commit decision it returns; a failed snapshot persist or retired
 * deletion is reported in the result and finished by the next recovery.
 */
export async function publishGeneration(db: IDbModule, req: PublicationRequest): Promise<PublicationResult> {
  if (!db.runExclusive) throw new PublicationRolledBackError('The database module offers no exclusive scope');
  return runInPublicationChain(req.workingDir, () => publishOwned(db, req));
}

// ---------------------------------------------------------------------------
// Publication ownership
// ---------------------------------------------------------------------------

/**
 * One publication owner per workspace and process. The journal is a single
 * file per workspace, so reading it (recovery), writing it (phases 0–5) and
 * removing it (phase 6) belong to one operation at a time: a second
 * publication, or a recovery, waits until the previous one has finished
 * phase 6. Before, a publication of another namespace read the journal of
 * one still in progress, queued for the DB lock, and then "recovered" it from
 * the stale phase, rolling back a generation that had been committed
 * meanwhile. Phase 6 stays outside the exclusive DB scope (readers and
 * stores are not held); only the next publication waits for it. Lock order:
 * publication owner, then store chain, then DB lock. Other processes are
 * kept out by the engine's database file lock.
 */
const publicationChains = new Map<string, Promise<unknown>>();

function runInPublicationChain<T>(workingDir: string, fn: () => Promise<T>): Promise<T> {
  const key = path.resolve(workingDir);
  const prior = publicationChains.get(key) ?? Promise.resolve();
  const run = prior.then(fn);
  const settled = run.then(() => undefined, () => undefined);
  publicationChains.set(key, settled);
  void settled.then(() => {
    if (publicationChains.get(key) === settled) publicationChains.delete(key);
  });
  return run;
}

async function publishOwned(db: IDbModule, req: PublicationRequest): Promise<PublicationResult> {
  // A publication left open by an earlier failure is finished first.
  await recoverOwned(db, req.workingDir, req.logger);

  const target = req.session.targetNamespace;
  const phaseMs: Record<string, number> = {};
  const result: PublicationResult = {
    crossNsSnapshot: null, impactReport: null, reconnected: 0,
    timings: { lockHeldMs: 0, phaseMs }, persistError: null, retireError: null, stored: null,
  };
  const state: { entry: PublicationJournalEntry | null } = { entry: null };
  const journal = async (phase: PublicationPhase): Promise<void> => {
    state.entry = { ...state.entry!, phase, updatedAt: new Date().toISOString() };
    writePublicationJournal(req.workingDir, state.entry);
    await req.hooks?.afterPhase?.(phase);
  };

  let committed = false;
  await runInStoreChain(req.workingDir, () => db.runExclusive!(async (scope) => {
    const lockStart = performance.now();
    const sdb = scopedDbModule(db, scope);
    try {
      if (req.categorizationOnly && (req.registration || !req.stats.provenance || req.stats.provenance.generationId !== req.session.generationId)) throw new Error('Rule-only publication must preserve its schema and provide exact generation provenance.');
      await req.validate?.(sdb);
      const published = await namespaceIdentity(sdb, target);
      const now = new Date().toISOString();
      const entry: PublicationJournalEntry = {
        encoding: PUBLICATION_JOURNAL_ENCODING,
        operationId: req.operationId,
        runId: req.session.runId,
        target,
        staging: req.session.namespace,
        retired: reservedNamespaceName('retired', req.session.generationId),
        hadPublished: published !== null,
        publishedRole: published?.role ?? '',
        publishedOwningApplication: published?.app ?? '',
        targetRole: req.sessionParams.namespaceRole,
        targetOwningApplication: req.sessionParams.namespaceOwningApplication,
        metadata: { session: req.sessionParams, stats: req.stats, ...(req.registration ? { registration: req.registration } : {}), ...(req.categorizationOnly ? { categorizationOnly: req.categorizationOnly } : {}) },
        phase: 0,
        startedAt: now,
        updatedAt: now,
      };
      state.entry = entry;
      const impact = createImportCrossNsImpactService(sdb);
      try {
        writePublicationJournal(req.workingDir, entry);
        await writeMarker(sdb, entry);
        await req.hooks?.afterPhase?.(0);
        // The authored links into the published generation, captured before it
        // is renamed; they are repaired onto the new generation in phase 3.
        result.crossNsSnapshot = await timed(phaseMs, 'boundarySnapshot', async () => {
          try { return await impact.snapshotBoundary(target); } catch (err) {
            req.logger.error(`Boundary snapshot failed for namespace '${target}': ${String(err)}`);
            return null;
          }
        });

        await timed(phaseMs, 'phase1', async () => {
          if (entry.hadPublished) {
            await renameGeneration(sdb, target, entry.retired, { role: RESERVED_NAMESPACE_ROLES.retired },
              (step) => req.hooks?.duringRename?.(1, step));
          }
        });
        await journal(1);
        await timed(phaseMs, 'phase2', () => renameGeneration(sdb, entry.staging, target, {
          role: entry.targetRole, owningApplication: entry.targetOwningApplication,
        }, (step) => req.hooks?.duringRename?.(2, step)));
        await journal(2);
        await timed(phaseMs, 'phase3', async () => {
          if (entry.hadPublished) {
            await copyNamespaceEdges(sdb, entry.retired, target, [
              'RIA_META_CATEGORIZEDBY', 'RIA_UNIV_NamespaceConnection', 'RIA_UNIV_VIEW_SOURCE', 'RIA_SRC_TARGETS_NS',
            ]);
          }
          if (result.crossNsSnapshot && result.crossNsSnapshot.boundaryNodes.length > 0) {
            try {
              const mode = categoryLinkPolicyModeOrWarn(req.workingDir, message => req.logger.error(`Category link policy: ${message}`));
              result.impactReport = await impact.classifyImpact(result.crossNsSnapshot, target, req.session.runId, { mode });
              result.reconnected = await impact.reconnectEdges(result.crossNsSnapshot, result.impactReport, target);
            } catch (err) {
              // Fail-safe, as before WP12: a completed import is not failed by
              // a boundary step; the orphaned links stay reported.
              req.logger.error(`Boundary repair failed for namespace '${target}': ${String(err)}`);
            }
          } else if (result.crossNsSnapshot) {
            result.impactReport = await impact.classifyImpact(result.crossNsSnapshot, target, req.session.runId, {
              mode: categoryLinkPolicyModeOrWarn(req.workingDir),
            }).catch(() => null);
          }
        });
        await journal(3);
        // Phase 4: the commit decision. Recording it is the last step that
        // can still roll back: if the journal cannot be written, the swap is
        // undone here.
        state.entry = { ...state.entry!, phase: 4, updatedAt: new Date().toISOString() };
        writePublicationJournal(req.workingDir, state.entry);
      } catch (err) {
        // Before the commit decision: roll back in this scope.
        try {
          await rollBack(sdb, state.entry ?? entry);
          await removeMarker(sdb, entry);
          clearPublicationJournal(req.workingDir);
        } catch (rollbackErr) {
          req.logger.error(`Publication rollback failed; recovery at the next open repeats it: ${String(rollbackErr)}`);
        }
        throw new PublicationRolledBackError(`Publication of '${target}' failed and was rolled back: ${errorText(err)}`, err);
      }

      // Committed. From here on the publication completes.
      committed = true;
      advanceWorkspaceRevision(db, 'publication');
      try {
        await req.hooks?.afterPhase?.(4);
        await timed(phaseMs, 'metadata', async () => {
          try {
            await applyPublishedMetadata(sdb, state.entry!);
            if (state.entry!.hadPublished) await detachRetired(sdb, state.entry!.retired);
          } finally {
            // The publication is committed either way: its post-commit work
            // runs even when the metadata step failed (the next recovery or
            // store then persists it), and its own failure only logs.
            if (req.beforePersist) {
              try {
                await req.beforePersist(sdb);
              } catch (err) {
                req.logger.error(`Publication of '${target}': a post-commit step failed: ${errorText(err)}`);
              }
            }
          }
        });
        await timed(phaseMs, 'phase5', async () => {
          if (req.persist === false) return;
          if (req.hooks?.persist) await req.hooks.persist();
          else result.stored = await storeInChain({ workingDir: req.workingDir, namespaces: await publicationStoreScope(sdb, target) }, sdb, req.logger);
          await journal(5);
        });
      } catch (err) {
        // Committed: the journal stays at phase 4 and the next recovery (or
        // store) finishes what failed here.
        result.persistError = errorText(err);
        req.logger.error(`Publication of '${target}' is committed, but completing it failed: ${result.persistError}`);
      }
      await scope.checkpoint();
    } finally {
      result.timings.lockHeldMs = Math.round(performance.now() - lockStart);
    }
  }));

  // Phase 6, outside the exclusive scope: the retired generation is reserved
  // and invisible, so deleting it statement by statement exposes nothing.
  if (committed && state.entry) {
    const done = state.entry;
    await timed(phaseMs, 'phase6', async () => {
      try {
        await deleteRetired(db, done);
        if (result.persistError === null) {
          await removeMarker(db, done);
          // Only this operation's own entry is closed.
          if (readPublicationJournal(req.workingDir)?.operationId === done.operationId) clearPublicationJournal(req.workingDir);
        }
      } catch (err) {
        result.retireError = errorText(err);
        req.logger.error(`Publication of '${target}': the retired generation could not be deleted: ${result.retireError}`);
      }
    });
    try { await db.checkpoint(); } catch { /* best-effort */ }
  }
  return result;
}

/** The manifest AND actual snapshot carriers must still be the synchronized files. */
async function snapshotUnchangedSinceSync(db: IDbModule, workingDir: string): Promise<boolean> {
  try {
    const origin = await readSnapshotOrigin(db);
    const snapshot = await classifyRiaData(workingDir);
    if (snapshot.kind === 'absent_empty') return !origin[MANIFEST_ORIGIN_KEY];
    if (snapshot.kind !== 'readable') return false;
    if (origin[MANIFEST_ORIGIN_KEY] !== computeUniverseFileHash(snapshot.bytes)) return false;
    // A missing namespace hash is not evidence that its files are unchanged.
    if (snapshot.manifest.namespaces.some(ns => !snapshot.manifest.namespace_hashes?.[ns.name])) return false;
    const evaluation = await evaluateSyncStates(workingDir, snapshot.manifest, snapshot.bytes, db);
    return !evaluation.epochSuspended && evaluation.entries.every(entry => entry.domain.kind === 'manifest'
      || (entry.hashes.f !== null && entry.hashes.m === entry.hashes.f));
  } catch {
    // An unreadable/incomplete snapshot is a synchronization decision, never permission to overwrite.
    return false;
  }
}

/**
 * What phase 5 stores: the published namespace and every namespace the
 * database marks unsaved (`content_hash = ''`), which includes the sources of
 * the cross-namespace links phase 3 reconnected. Every other namespace is
 * unchanged since its last store, so exporting and re-verifying it (a full
 * store) only made a publication's cost grow with the workspace. The scoped
 * store still rewrites the shared layers (meta, sourcemaster, cross-namespace,
 * universe) and refreshes the hashes of link sources outside the scope.
 * Supervised-update scratch namespaces are never snapshot content, as for
 * the auto-save coordinator.
 */
async function publicationStoreScope(db: IDbModule, target: string): Promise<string[]> {
  const rows = await db.runQuery(
    `MATCH (ns:RIA_UNIV_Namespace)
     WHERE ns.content_hash = '' AND ns.namespace_role <> $tempRole
       AND ${notReservedNamespace('ns.name')}
     RETURN ns.name AS name`,
    { tempRole: RESERVED_NAMESPACE_ROLES.update },
  );
  return [...new Set([target, ...rows.map(row => String(row.name ?? '')).filter(name => name !== '')])].sort();
}

function silentLogger(): ImportLogger {
  return createNullLoggerFactory().workspace('');
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

// ---------------------------------------------------------------------------
// Recovery
// ---------------------------------------------------------------------------

export interface RecoveryOutcome {
  action: 'none' | 'rolled-back' | 'completed' | 'stale';
  entry?: PublicationJournalEntry;
  /** For a completed publication that had not persisted its snapshot: whether recovery wrote it. */
  persisted?: boolean;
  /** Stale staging and retired namespaces no journal entry refers to, dropped. */
  discarded: string[];
  /** Import runs still recorded as running at open, recorded as failed (plan WP13). */
  interruptedRuns?: number;
}

/**
 * Finish or undo an interrupted publication. With `discardStale` (at
 * workspace open, when no run can be in progress) it then drops every other
 * staging and retired namespace: those of runs interrupted while staging.
 * Run at workspace open before readiness, and before every publication.
 *
 * After the commit decision recovery completes the database phases but does
 * not write the snapshot: at open that is left to the workspace's
 * synchronization, which compares the database with files that may have
 * changed while the application was closed. The published namespace is dirty
 * in the database, so the next store persists it.
 */
export function recoverPublication(
  db: IDbModule,
  workingDir: string,
  logger?: ImportLogger,
  options: { discardStale?: boolean } = {},
): Promise<RecoveryOutcome> {
  return runInPublicationChain(workingDir, () => recoverOwned(db, workingDir, logger, options));
}

/** {@link recoverPublication} for a caller that owns the workspace's publication. */
async function recoverOwned(
  db: IDbModule,
  workingDir: string,
  logger?: ImportLogger,
  options: { discardStale?: boolean } = {},
): Promise<RecoveryOutcome> {
  const entry = readPublicationJournal(workingDir);
  const outcome: RecoveryOutcome = { action: 'none', discarded: [] };
  if (entry) {
    const run = async (sdb: IDbModule): Promise<void> => {
      if (entry.phase < 4) {
        if (!(await hasMarker(sdb, entry))) {
          // Written for another database (this one was rebuilt from the
          // snapshot, or the crash came before the marker): nothing here saw
          // the swap. A leftover staging namespace is dropped as stale.
          outcome.action = 'stale';
          return;
        }
        await rollBack(sdb, entry);
        outcome.action = 'rolled-back';
      } else {
        // With the marker, this database saw the commit and may lack the
        // metadata and the detach. Without it, either the phase-5 store
        // replaced the origin record (both were done before it) or the
        // database was rebuilt from a snapshot: only the retired generation
        // may be left.
        if (await hasMarker(sdb, entry)) {
          await applyPublishedMetadata(sdb, entry);
          if (entry.hadPublished) await detachRetired(sdb, entry.retired);
          persistNeeded = entry.phase < 5;
        }
        outcome.action = 'completed';
      }
    };
    let persistNeeded = false;
    if (db.runExclusive) await db.runExclusive((scope) => run(scopedDbModule(db, scope)));
    else await run(db);
    if (persistNeeded) {
      // Phase 5. A workspace open discards database content the snapshot
      // does not hold, so the committed generation is persisted here, before
      // the open's synchronization runs, but only when ria-data is still the
      // snapshot this database was synchronized from: files changed while the
      // application was closed are never overwritten (the synchronization
      // then decides, as for any other unsaved database content).
      await runInStoreChain(workingDir, async () => {
        if (await snapshotUnchangedSinceSync(db, workingDir)) {
          await storeInChain({ workingDir }, db, logger ?? silentLogger());
          outcome.persisted = true;
        } else {
          outcome.persisted = false;
          logger?.warn?.(`Publication of '${entry.target}': ria-data changed since the last synchronization; the recovered publication is not written over it`);
        }
      });
    }
    if (entry.phase >= 4) await deleteRetired(db, entry);
    await removeMarker(db, entry);
    clearPublicationJournal(workingDir);
    advanceWorkspaceRevision(db, `publication-recovery:${outcome.action}`);
    outcome.entry = entry;
    logger?.warn?.(`Publication of '${entry.target}' (operation ${entry.operationId}) was interrupted after phase ${entry.phase}; recovery ${
      outcome.action === 'rolled-back' ? 'restored the previous import'
        : outcome.action === 'completed' ? 'completed it'
          : 'found it was written for another database and discarded the journal entry'}`);
  }
  if (!options.discardStale) return outcome;
  const stale = await db.runQuery(
    `MATCH (n:RIA_UNIV_Namespace)
     WHERE n.name STARTS WITH $staging OR n.name STARTS WITH $retired
     RETURN n.name AS name ORDER BY name`,
    { staging: reservedNamespaceName('staging', 'x').slice(0, -1), retired: reservedNamespaceName('retired', 'x').slice(0, -1) },
  );
  for (const row of stale) {
    const name = String(row.name ?? '');
    if (!name) continue;
    await replaceNamespace(db, name);
    outcome.discarded.push(name);
  }
  // At a database open no run of this database is in progress: the engine's
  // file lock keeps other processes out, and a run of this process ended
  // with the previous handle. A run still recorded as running was
  // interrupted, for example one awaiting confirmation (plan WP13) when the
  // workspace closed; it is recorded as failed.
  const interrupted = await db.runQuery(`MATCH (r:RIA_SRC_ImportRun) WHERE r.status = 'running' RETURN r.run_id AS id`);
  for (const row of interrupted) {
    await markRunFailed(db, String(row.id ?? ''), 'interrupted: the workspace closed before the run was published');
  }
  if (interrupted.length > 0) outcome.interruptedRuns = interrupted.length;
  if (outcome.discarded.length > 0 || interrupted.length > 0) {
    advanceWorkspaceRevision(db, 'publication-recovery:discard');
    logger?.warn?.(`Discarded ${outcome.discarded.length} interrupted staging or retired generation(s)${outcome.discarded.length ? `: ${outcome.discarded.join(', ')}` : ''}; ${interrupted.length} interrupted import run(s) recorded as failed`);
  }
  return outcome;
}
