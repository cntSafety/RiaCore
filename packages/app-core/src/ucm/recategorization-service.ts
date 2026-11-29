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
/** Rule-only generation changes. A preview is an opaque, single-use approval capability. */
import { randomUUID } from 'node:crypto';
import * as fs from 'node:fs';
import type { BeginSessionParams, ImportStats, ImpactReport } from '@riacore/app-contracts';
import type { IDbModule } from '../db/db-module.js';
import type { ImportLogger } from '../infra/logger.js';
import { createInstanceRelEdges } from '../persistor/persistor-helpers.js';
import { replaceNamespace, sourceIdFor } from '../importers/import-write-service.js';
import { beginStagingSession, publishGeneration, type PublicationHooks, type PublicationResult, type StagingSession } from '../importers/publication.js';
import { createImportCrossNsImpactService } from '../importers/import-crossns-impact-service.js';
import { categoryLinkPolicyModeOrWarn } from './link-policy.js';
import { canonicalJson } from '../importers/schema-identity.js';
import { currentWorkspaceRevision, workspaceRevisionTracker, type WorkspaceRevision } from '../workspace/workspace-revision.js';
import { categorizeNamespace, relationshipCategoryCounts } from './categorizer.js';
import { parseCategorizationRuleSnapshot, schemaFromRuleSnapshot, type CategorizationRuleSnapshot } from './rule-snapshot-format.js';
import { applyUcmOverlay, parseUcmRuleOverlay, ruleDigest } from './rules.js';
import { workspaceOverlayPath } from './workspace-rules.js';
import { findEngineNamespace, inNamespace, requireEngineNamespace } from '../namespaces/engine-namespaces.js';

const CHUNK = 1000;
type Row = Record<string, unknown>;
export interface CategorizationPreview {
  readonly id: string;
  readonly namespace: string;
  readonly revision: WorkspaceRevision;
  readonly generationId: string;
  readonly previousRuleDigest: string;
  readonly effectiveRuleDigest: string;
  readonly warnings: readonly string[];
  readonly categoriesBefore: readonly Row[];
  readonly categoriesAfter: readonly Row[];
  readonly authoredImpact: ImpactReport;
  readonly authoredCategoryChanges: readonly { stablePath: string; before: string[]; after: string[]; affectedEdges: number }[];
}
interface Capture { snapshot: CategorizationRuleSnapshot; source: Row; namespace: Row; digest: string }
interface Pending { preview: CategorizationPreview; session: StagingSession; params: BeginSessionParams; capture: Capture; overlayBytes: string | null; stats: ImportStats }

function overlayBytes(root: string, id: string): string | null {
  const file = workspaceOverlayPath(root, id);
  try {
    if (fs.statSync(file).size > 2 * 1024 * 1024) throw new Error('Workspace categorization overlay exceeds 2 MiB.');
    return fs.readFileSync(file, 'utf8');
  } catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null; throw error; }
}
async function capture(db: IDbModule, namespace: string): Promise<Capture> {
  const snapshots = await db.runQuery('MATCH (s:RIA_UNIV_CategorizationSnapshot) WHERE s.namespace=$namespace RETURN s.snapshot AS snapshot', { namespace });
  if (snapshots.length !== 1) throw new Error('Rule-only categorization requires one published rule snapshot.');
  const snapshot = parseCategorizationRuleSnapshot(JSON.parse(String(snapshots[0].snapshot)));
  const sources = await db.runQuery('MATCH (s:RIA_SRC_Source) WHERE s.target_namespace=$namespace RETURN s.source_id AS source_id, s.name AS name, s.source_type AS source_type, s.target_metamodel AS target_metamodel, s.importer_version AS importer_version, s.config AS config, s.config_data AS config_data', { namespace });
  const namespaces = await db.runQuery('MATCH (n:RIA_UNIV_Namespace) WHERE n.name=$namespace RETURN n.metamodel AS metamodel, n.namespace_role AS role, n.namespace_owning_application AS owner', { namespace });
  if (sources.length !== 1 || namespaces.length !== 1 || namespaces[0].role !== 'imported') throw new Error('Rule-only categorization requires one imported namespace and its source binding.');
  if (sources[0].source_id !== sourceIdFor(String(sources[0].source_type), namespace) || sources[0].target_metamodel !== namespaces[0].metamodel || sources[0].importer_version !== snapshot.importerVersion) throw new Error('Imported source binding does not match its published namespace.');
  const config = JSON.parse(String(sources[0].config ?? '{}'));
  const published = config.lastPublished;
  if (!published || published.importerId !== snapshot.importerId || published.version !== snapshot.importerVersion || published.schemaId !== snapshot.schemaId || published.metamodelVersion !== snapshot.metamodelVersion || published.generationId !== snapshot.generationId) throw new Error('Published rule snapshot does not match the source generation binding.');
  return { snapshot, source: sources[0], namespace: namespaces[0], digest: ruleDigest({ snapshot, source: sources[0], namespace: namespaces[0] }) };
}

/**
 * Clone in bounded write batches; numeric IDs are freshly allocated by the engine and mapped
 * from the CREATE results. One read per table and no property-equality joins (both scale
 * quadratically on large generations, see categorizeNamespace). Both generations must exist:
 * content is read from `from`'s engine namespace and written into `to`'s
 * (docs/knowledge/persistence/native-namespaces.md).
 */
export async function cloneCategorizationGeneration(db: IDbModule, from: string, to: string, signal?: AbortSignal): Promise<{ concepts: number; relationships: number }> {
  const batches = <T>(rows: T[]): T[][] => Array.from({ length: Math.ceil(rows.length / CHUNK) }, (_, index) => rows.slice(index * CHUNK, (index + 1) * CHUNK));
  const fromSel = inNamespace(await requireEngineNamespace(db, from));
  const toEngine = await requireEngineNamespace(db, to);
  const toSel = inNamespace(toEngine);
  const nodeIds = new Map<string, unknown>();
  const sourceNodes = await db.runQuery(`MATCH (c:RIA_UNIV_ConceptInstance ${fromSel}) RETURN c.node_id AS node_id, c.concept AS concept, c.metamodel AS metamodel, c.attributes AS attributes`);
  for (const rows of batches(sourceNodes)) {
    signal?.throwIfAborted();
    const created = await db.runQuery(`UNWIND $rows AS row CREATE (c:RIA_UNIV_ConceptInstance {concept:row.concept, metamodel:row.metamodel, attributes:row.attributes} ${toSel}) RETURN row.node_id AS old_id, c.node_id AS node_id`, { rows });
    if (created.length !== rows.length) throw new Error('Generation clone did not create every concept.');
    for (const row of created) nodeIds.set(String(row.old_id), row.node_id);
  }
  const edgeIds = new Map<string, { edgeId: unknown; relationship: unknown }>();
  const sourceEdges = (await db.runQuery(`MATCH (r:RIA_UNIV_RelationshipInstance ${fromSel}) RETURN r.edge_id AS edge_id, r.relationship AS relationship, r.metamodel AS metamodel, r.attributes AS attributes, r.source_node_id AS source_node_id, r.target_node_id AS target_node_id`))
    // Instance relationships are intra-namespace; as before, one with a missing endpoint is not copied.
    .filter(row => nodeIds.has(String(row.source_node_id)) && nodeIds.has(String(row.target_node_id)))
    .map(row => ({ ...row, source: nodeIds.get(String(row.source_node_id)), target: nodeIds.get(String(row.target_node_id)) }));
  for (const rows of batches(sourceEdges)) {
    signal?.throwIfAborted();
    const created = await db.runQuery(`UNWIND $rows AS row CREATE (r:RIA_UNIV_RelationshipInstance {relationship:row.relationship, metamodel:row.metamodel, attributes:row.attributes, source_node_id:row.source, target_node_id:row.target} ${toSel}) RETURN row.edge_id AS old_id, r.edge_id AS edge_id, r.source_node_id AS source_node_id, r.target_node_id AS target_node_id, r.relationship AS relationship, r.metamodel AS metamodel`, { rows });
    if (created.length !== rows.length) throw new Error('Generation clone did not create every relationship.');
    for (const row of created) edgeIds.set(String(row.old_id), { edgeId: row.edge_id, relationship: row.relationship });
    await createInstanceRelEdges(created.map(row => ({ edge_id: Number(row.edge_id), source_node_id: Number(row.source_node_id), target_node_id: Number(row.target_node_id), relationship: String(row.relationship), metamodel: String(row.metamodel) })), db, toEngine);
  }
  // Categories owned by other metamodels survive the rule-only generation change. They are
  // members of the source generation's engine namespace and belong to its elements by ID.
  const common = 'l.stable_path AS stable_path, l.category_metamodel AS category_metamodel, l.category AS category, l.normalized_attributes AS normalized_attributes';
  const owned = "l.category_metamodel<>'RIA_UCM'";
  const nodeLinks = (await db.runQuery(`MATCH (l:RIA_UNIV_CategoryLink ${fromSel}) WHERE ${owned} RETURN l.node_id AS node_id, ${common}`))
    .filter(row => nodeIds.has(String(row.node_id))).map(row => ({ ...row, node_id: nodeIds.get(String(row.node_id)) }));
  for (const rows of batches(nodeLinks)) {
    signal?.throwIfAborted();
    await db.runQuery(`UNWIND $rows AS row CREATE (:RIA_UNIV_CategoryLink {stable_path:row.stable_path, node_id:row.node_id, category_metamodel:row.category_metamodel, category:row.category, normalized_attributes:row.normalized_attributes} ${toSel})`, { rows });
  }
  const relationshipLinks = (await db.runQuery(`MATCH (l:RIA_UNIV_RelCategoryLink ${fromSel}) WHERE ${owned} RETURN l.edge_id AS edge_id, l.relationship AS relationship, l.source_stable_path AS source_stable_path, l.target_stable_path AS target_stable_path, ${common}`))
    .filter(row => edgeIds.has(String(row.edge_id))).map(row => {
      const edge = edgeIds.get(String(row.edge_id))!;
      // Legacy rows may lack the relationship selector; it comes from the linked instance.
      return { ...row, edge_id: edge.edgeId, relationship: row.relationship ?? edge.relationship };
    });
  for (const rows of batches(relationshipLinks)) {
    signal?.throwIfAborted();
    await db.runQuery(`UNWIND $rows AS row CREATE (:RIA_UNIV_RelCategoryLink {stable_path:row.stable_path, edge_id:row.edge_id, relationship:row.relationship, source_stable_path:row.source_stable_path, target_stable_path:row.target_stable_path, category_metamodel:row.category_metamodel, category:row.category, normalized_attributes:row.normalized_attributes} ${toSel})`, { rows });
  }
  return { concepts: sourceNodes.length, relationships: sourceEdges.length };
}

async function categoryCounts(db: IDbModule, namespace: string, snapshot: CategorizationRuleSnapshot): Promise<Row[]> {
  const engine = await findEngineNamespace(db, namespace);
  const nodes = engine === null ? [] : await db.runQuery(`MATCH (l:RIA_UNIV_CategoryLink ${inNamespace(engine)}) WHERE l.category_metamodel='RIA_UCM' RETURN l.category AS category, count(l) AS count ORDER BY category`);
  // UCM relationship categories are stored per relationship signature in the snapshot (RIA-GAP-138).
  const relationships = [...relationshipCategoryCounts(snapshot)].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).map(([category, count]) => ({ category, count }));
  return [...nodes.map(row => ({ kind: 'element', ...row })), ...relationships.map(row => ({ kind: 'relationship', ...row }))];
}

export function createRecategorizationService(db: IDbModule, options: { workingDir: string; logger: ImportLogger; persist?: boolean; publicationHooks?: PublicationHooks }) {
  const pending = new Map<string, Pending>();
  const discard = async (entry: Pick<Pending, 'session'> & { preview: Pick<CategorizationPreview, 'revision'> }) => {
    // A handle reopened for a different workspace must never receive old preview cleanup.
    if (currentWorkspaceRevision(db).epoch !== entry.preview.revision.epoch) return;
    await replaceNamespace(db, entry.session.namespace);
    await db.runQuery("MATCH (r:RIA_SRC_ImportRun) WHERE r.run_id=$runId AND r.status='running' SET r.status='cancelled', r.completed_at=$at", { runId: entry.session.runId, at: new Date().toISOString() });
  };
  return {
    async preview(namespace: string, signal?: AbortSignal): Promise<CategorizationPreview> {
      signal?.throwIfAborted();
      const revision = currentWorkspaceRevision(db);
      const captured = await capture(db, namespace);
      const previous = captured.snapshot;
      const bytes = overlayBytes(options.workingDir, previous.importerId);
      const overlay = bytes === null ? null : parseUcmRuleOverlay(bytes);
      const effective = overlay ? applyUcmOverlay(previous.importerRules, overlay, previous.importerId, previous.metamodelVersion) : { rules: previous.importerRules, warnings: [] };
      const config = JSON.parse(String(captured.source.config ?? '{}'));
      const params: BeginSessionParams = {
        namespace, metamodel: String(captured.namespace.metamodel), sourceName: String(captured.source.name), sourceType: String(captured.source.source_type),
        configPath: String(config.configPath ?? ''), configDigest: String(config.configDigest ?? ''), metamodelDigest: String(config.metamodelDigest ?? ''),
        triggeredBy: 'gui', importerVersion: previous.importerVersion, schemaId: previous.schemaId,
        namespaceRole: 'imported', namespaceOwningApplication: String(captured.namespace.owner ?? ''), preserveStoredConfigData: true,
      };
      const session = await beginStagingSession(db, params);
      let entry: Pending | null = null;
      try {
        const counts = await cloneCategorizationGeneration(db, namespace, session.namespace, signal);
        const snapshot = await categorizeNamespace(db, session.namespace, schemaFromRuleSnapshot(previous), effective.rules, {
          ...previous, generationId: session.generationId, importerRules: previous.importerRules, overlay,
          overlayDigest: overlay ? ruleDigest(overlay) : null,
        }, { signal });
        const impact = createImportCrossNsImpactService(db);
        const boundary = await impact.snapshotBoundary(namespace);
        const authoredImpact = await impact.classifyImpact(boundary, session.namespace, session.runId, { mode: categoryLinkPolicyModeOrWarn(options.workingDir) });
        const authoredCategoryChanges: { stablePath: string; before: string[]; after: string[]; affectedEdges: number }[] = [];
        for (const node of boundary.boundaryNodes) {
          const categories = async (owner: string) => {
            const engine = await findEngineNamespace(db, owner);
            if (engine === null) return [];
            return (await db.runQuery(`MATCH (l:RIA_UNIV_CategoryLink ${inNamespace(engine)}) WHERE l.stable_path=$path AND l.category_metamodel='RIA_UCM' RETURN l.category AS category ORDER BY category`, { path: node.stablePath })).map(row => String(row.category));
          };
          const before = await categories(namespace), after = await categories(session.namespace);
          if (canonicalJson(before) !== canonicalJson(after)) authoredCategoryChanges.push({ stablePath: node.stablePath, before, after, affectedEdges: node.affectedEdges.length });
        }
        const preview: CategorizationPreview = {
          id: randomUUID(), namespace, revision, generationId: session.generationId,
          previousRuleDigest: previous.effectiveRuleDigest, effectiveRuleDigest: snapshot.effectiveRuleDigest,
          warnings: effective.warnings, categoriesBefore: await categoryCounts(db, namespace, previous), categoriesAfter: await categoryCounts(db, session.namespace, snapshot), authoredImpact, authoredCategoryChanges,
        };
        entry = { preview, session, params, capture: captured, overlayBytes: bytes, stats: { conceptsCreated: counts.concepts, relationshipsCreated: counts.relationships, errors: 0, filesProcessed: 0, durationMs: 0, provenance: { ...config.lastPublished, generationId: session.generationId } } };
        if (!workspaceRevisionTracker(db).isCurrent(revision) || (await capture(db, namespace)).digest !== captured.digest || overlayBytes(options.workingDir, previous.importerId) !== bytes) throw new Error('Workspace or categorization overlay changed during preview; create a new preview.');
        pending.set(preview.id, entry);
        // Callers cannot change the pending capture by modifying the returned report.
        return JSON.parse(canonicalJson(preview)) as CategorizationPreview;
      } catch (error) {
        await discard(entry ?? { session, preview: { revision } });
        throw error;
      }
    },
    async apply(previewId: string): Promise<PublicationResult> {
      const entry = pending.get(previewId);
      if (!entry) throw new Error('Unknown or already consumed categorization preview.');
      pending.delete(previewId);
      try {
        return await publishGeneration(db, {
          workingDir: options.workingDir, operationId: entry.session.runId, session: entry.session, sessionParams: entry.params,
          stats: entry.stats, logger: options.logger, persist: options.persist,
          hooks: options.publicationHooks,
          categorizationOnly: { sourceId: String(entry.capture.source.source_id) },
          validate: async scope => {
            if (!workspaceRevisionTracker(db).isCurrent(entry.preview.revision) || (await capture(scope, entry.preview.namespace)).digest !== entry.capture.digest || overlayBytes(options.workingDir, entry.capture.snapshot.importerId) !== entry.overlayBytes) throw new Error('Categorization approval is stale; create and approve a new preview.');
          },
        });
      } catch (error) { await discard(entry); throw error; }
    },
    async discard(previewId: string): Promise<void> { const entry = pending.get(previewId); if (entry) { pending.delete(previewId); await discard(entry); } },
    async dispose(): Promise<void> { for (const entry of pending.values()) await discard(entry); pending.clear(); },
  };
}
