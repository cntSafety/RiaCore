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
import { invalidSafetyInput, SafetyInputError } from './safety-input-error.js';
import { createHash } from 'crypto';
import { importedRequirementConcepts, type SafetyPayload, type Result, type SafetyRequirementRole } from '@riacore/app-contracts';
import type { IDbModule } from '../db/db-module.js';
import { REVISION_OWNER, dbModuleOwner } from '../db/exclusive-scope.js';
import { createInstanceService, type IInstanceService, type ConceptInstanceData } from '../namespaces/instance-service.js';
import { notReservedNamespace } from '../namespaces/reserved-namespaces.js';
import { loadNamespaceDirectory, loadSearchNamespaceDirectory, namespaceSelector } from '../namespaces/engine-namespaces.js';
import { createImportWriteService } from '../importers/import-write-service.js';
import { composeRiskReductionProfile, requirementRelationships, requirementsForRole } from './requirement-links.js';
import { namespaceRowOf } from './namespace-scope.js';
import {
  categoryLinkPolicyModeFor,
  EndpointPolicyResolver,
  endpointPolicyFromMetadata,
  satisfiesImportedEndpointPolicy,
} from '../ucm/link-policy.js';
import { UCM_METAMODEL } from '../ucm/vocabulary.js';

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

export const SAFETY_METAMODEL = 'SAFETY_ANALYSIS';

const SAFETY_CONCEPTS = [
  'malfunction',
  'risk_rating',
  'requirement',
  'safety_task',
  'safety_note',
  'review_item',
  'tag',
  // SOTIF-only concepts (present only in the SOTIF_ANALYSIS metamodel)
  'functional_insufficiency',
  'triggering_condition',
] as const;

export type SafetyConcept = (typeof SAFETY_CONCEPTS)[number];

// ---------------------------------------------------------------------------
// Domain Types
// ---------------------------------------------------------------------------

export type CreateMalfunctionParams = import('@riacore/app-contracts').CreateMalfunctionParams;

export interface MalfunctionData extends ConceptInstanceData {
  riskRating?: ConceptInstanceData | null;
  occursAtTarget?: { node_id: number; namespace: string; concept: string; name?: string } | null;
  propagationScope?: {
    rootNodeId: number;
    structuralNodeIds: number[];
  } | null;
}

export interface PropagationMalfunctionData extends ConceptInstanceData {
  occursAtTarget?: { node_id: number; namespace: string; concept: string; name?: string } | null;
}

export type CreateTagParams = import('@riacore/app-contracts').CreateTagParams;

export type CreateRiskRatingParams = import('@riacore/app-contracts').CreateRiskRatingParams;

export interface ReviewItemData extends ConceptInstanceData {
  suspect?: boolean;
}

export type DeleteImpactPreview = import('@riacore/app-contracts').DeleteImpactPreview;

// ---------------------------------------------------------------------------
// ISafetyCommands Interface
// ---------------------------------------------------------------------------

export interface ISafetyCommands {
  // --- Malfunction CRUD ---
  createMalfunction(params: CreateMalfunctionParams): Promise<Result<{ node_id: number; policyWarnings?: string[] }>>;
  getMalfunction(nodeId: number): Promise<Result<MalfunctionData>>;
  getMalfunctions(namespace: string): Promise<Result<ConceptInstanceData[]>>;
  updateMalfunction(nodeId: number, updates: Record<string, unknown>): Promise<Result<void>>;
  deleteMalfunction(nodeId: number): Promise<Result<void>>;

  // --- Malfunction occurs_at management ---
  attachOccursAt(failureModeNodeId: number, targetNodeId: number): Promise<Result<{ edge_id: number; policyWarnings?: string[] }>>;
  detachOccursAt(failureModeNodeId: number, targetNodeId: number): Promise<Result<void>>;
  moveOccursAt(failureModeNodeId: number, oldTargetNodeId: number, newTargetNodeId: number): Promise<Result<void>>;

  // --- Malfunction propagation management ---
  addPropagation(sourceFailureModeNodeId: number, targetFailureModeNodeId: number): Promise<Result<{ edge_id: number }>>;
  removePropagation(sourceFailureModeNodeId: number, targetFailureModeNodeId: number): Promise<Result<void>>;
  getPropagations(failureModeNodeId: number): Promise<Result<{ propagatesTo: PropagationMalfunctionData[]; propagatesFrom: PropagationMalfunctionData[] }>>;

  // --- Risk Rating CRUD ---
  createRiskRating(params: CreateRiskRatingParams): Promise<Result<{ node_id: number }>>;
  getRiskRating(failureModeNodeId: number): Promise<Result<ConceptInstanceData | null>>;
  updateRiskRating(nodeId: number, updates: Record<string, unknown>, resetAxes?: boolean): Promise<Result<void>>;
  deleteRiskRating(nodeId: number): Promise<Result<void>>;

  // --- Safety Task CRUD ---
  createSafetyTask(
    namespace: string,
    name: string,
    description: string,
    status: string,
    type: string,
    responsible?: string,
    reference?: string,
  ): Promise<Result<{ node_id: number }>>;
  linkSafetyTaskToFm(failureModeNodeId: number, safetyTaskNodeId: number): Promise<Result<{ edge_id: number }>>;
  unlinkSafetyTaskFromFm(failureModeNodeId: number, safetyTaskNodeId: number): Promise<Result<void>>;
  getSafetyTasks(failureModeNodeId: number): Promise<Result<ConceptInstanceData[]>>;
  getAllSafetyTasks(namespace: string): Promise<Result<ConceptInstanceData[]>>;
  updateSafetyTask(nodeId: number, updates: Record<string, unknown>): Promise<Result<void>>;
  deleteSafetyTask(nodeId: number): Promise<Result<void>>;

  // --- SOTIF: Functional Insufficiency CRUD (shared node, linked 1-to-n to malfunctions) ---
  createFunctionalInsufficiency(
    namespace: string,
    name: string,
    description?: string,
    source?: string,
  ): Promise<Result<{ node_id: number }>>;
  linkFunctionalInsufficiencyToFm(failureModeNodeId: number, functionalInsufficiencyNodeId: number): Promise<Result<{ edge_id: number }>>;
  unlinkFunctionalInsufficiencyFromFm(failureModeNodeId: number, functionalInsufficiencyNodeId: number): Promise<Result<void>>;
  getFunctionalInsufficiencies(failureModeNodeId: number): Promise<Result<ConceptInstanceData[]>>;
  getAllFunctionalInsufficiencies(namespace: string): Promise<Result<ConceptInstanceData[]>>;
  updateFunctionalInsufficiency(nodeId: number, updates: Record<string, unknown>): Promise<Result<void>>;
  deleteFunctionalInsufficiency(nodeId: number): Promise<Result<void>>;

  // --- SOTIF: Triggering Condition CRUD (shared node, linked 1-to-n to malfunctions) ---
  createTriggeringCondition(
    namespace: string,
    name: string,
    description?: string,
    source?: string,
  ): Promise<Result<{ node_id: number }>>;
  linkTriggeringConditionToFm(failureModeNodeId: number, triggeringConditionNodeId: number): Promise<Result<{ edge_id: number }>>;
  unlinkTriggeringConditionFromFm(failureModeNodeId: number, triggeringConditionNodeId: number): Promise<Result<void>>;
  getTriggeringConditions(failureModeNodeId: number): Promise<Result<ConceptInstanceData[]>>;
  getAllTriggeringConditions(namespace: string): Promise<Result<ConceptInstanceData[]>>;
  updateTriggeringCondition(nodeId: number, updates: Record<string, unknown>): Promise<Result<void>>;
  deleteTriggeringCondition(nodeId: number): Promise<Result<void>>;

  // --- Requirement CRUD ---
  createRequirement(
    namespace: string,
    name: string,
    reqId: string,
    reqText: string,
    asil?: string,
    linkedToUrl?: string,
    failureModeNodeId?: number,
    role?: SafetyRequirementRole,
  ): Promise<Result<{ node_id: number }>>;
  getRequirement(nodeId: number): Promise<Result<ConceptInstanceData>>;
  getRequirements(namespace: string): Promise<Result<ConceptInstanceData[]>>;
  linkRiskReductionRequirement(failureModeNodeId: number, requirementNodeId: number, source: 'internal' | 'external'): Promise<Result<{ edge_id: number; policyWarnings?: string[] }>>;
  unlinkRequirementFromFm(failureModeNodeId: number, requirementNodeId: number, role?: SafetyRequirementRole): Promise<Result<void>>;
  updateRequirement(nodeId: number, updates: Record<string, unknown>): Promise<Result<void>>;
  deleteRequirement(nodeId: number): Promise<Result<void>>;

  // --- Safety Note CRUD ---
  createSafetyNote(
    namespace: string,
    noteText: string,
    targetNodeId: number,
  ): Promise<Result<{ node_id: number; policyWarnings?: string[] }>>;
  getNoteParent(noteNodeId: number): Promise<Result<ConceptInstanceData | null>>;
  getSafetyNote(nodeId: number): Promise<Result<ConceptInstanceData>>;
  getSafetyNotes(namespace: string): Promise<Result<ConceptInstanceData[]>>;
  updateSafetyNote(nodeId: number, updates: Record<string, unknown>): Promise<Result<void>>;
  deleteSafetyNote(nodeId: number): Promise<Result<void>>;

  // --- Review Item CRUD ---
  createReviewItem(
    namespace: string,
    reviewerComment: string,
    reviewedElementId: number,
    name?: string,
  ): Promise<Result<{ node_id: number }>>;
  getReviewItem(nodeId: number): Promise<Result<ReviewItemData>>;
  getReviewItems(reviewedElementNodeId: number): Promise<Result<ReviewItemData[]>>;
  getAllReviewItems(namespace: string): Promise<Result<ConceptInstanceData[]>>;
  updateReviewItem(nodeId: number, updates: Record<string, unknown>): Promise<Result<void>>;
  deleteReviewItem(nodeId: number): Promise<Result<void>>;
  isReviewSuspect(reviewItemNodeId: number): Promise<Result<{ suspect: boolean }>>;

  // --- Bulk Review Operations ---
  createBulkReview(
    namespace: string,
    elementNodeIds: number[],
    reviewerComment: string,
    name?: string,
  ): Promise<Result<{ elementNodeId: number; reviewItemNodeId: number }[]>>;
  bulkResolveReviews(
    reviewItemNodeIds: number[],
    authorComment?: string,
  ): Promise<Result<{ resolvedCount: number }>>;

  // --- Tag CRUD ---
  createTag(params: CreateTagParams): Promise<Result<{ node_id: number }>>;
  getTag(nodeId: number): Promise<Result<ConceptInstanceData>>;
  getAllTags(namespace: string): Promise<Result<ConceptInstanceData[]>>;
  updateTag(nodeId: number, updates: Record<string, unknown>): Promise<Result<void>>;
  deleteTag(nodeId: number): Promise<Result<void>>;

  // --- Intra-namespace tag linking ---
  linkTag(elementNodeId: number, tagNodeId: number): Promise<Result<{ edge_id: number }>>;
  unlinkTag(elementNodeId: number, tagNodeId: number): Promise<Result<void>>;
  getTagsForElement(elementNodeId: number): Promise<Result<ConceptInstanceData[]>>;
  getElementsForTag(tagNodeId: number): Promise<Result<ConceptInstanceData[]>>;

  // --- Cross-namespace tag linking ---
  linkTagCrossNs(tagNodeId: number, importedElementNodeId: number): Promise<Result<{ edge_id: number }>>;
  unlinkTagCrossNs(tagNodeId: number, importedElementNodeId: number): Promise<Result<void>>;
  getTagsForImportedElement(importedElementNodeId: number): Promise<Result<ConceptInstanceData[]>>;

  // --- Direct (cross-namespace) requirement linking ---
  linkDirectRequirementToFm(failureModeNodeId: number, requirementNodeId: number, role?: SafetyRequirementRole): Promise<Result<{ edge_id: number; policyWarnings?: string[] }>>;
  unlinkDirectRequirementFromFm(failureModeNodeId: number, requirementNodeId: number, role?: SafetyRequirementRole): Promise<Result<void>>;
  getDirectRequirementsForFm(failureModeNodeId: number, role?: SafetyRequirementRole): Promise<Result<ConceptInstanceData[]>>;
  /**
   * The malfunction picker searches requirement models connected to the given analysis.
   * Unscoped callers discover candidates using the selected role's category policy.
   */
  listImportedRequirementSources(namespace: string): Promise<Result<string[]>>;
  searchRequirementsAcrossNamespaces(query: string, namespace?: string, role?: SafetyRequirementRole, scope?: SafetyPayload<'safety.searchRequirementsAcrossNamespaces'>['scope']): Promise<Result<ConceptInstanceData[]>>;

  // --- Delete with Domain Semantics ---
  previewDeleteImpact(nodeId: number): Promise<Result<DeleteImpactPreview>>;
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/**
 * Compute a deterministic SHA-256 hash of an attributes map.
 * Keys are sorted alphabetically for canonical JSON serialization.
 */
export function computeContentHash(attributes: Record<string, unknown>): string {
  const sorted = Object.keys(attributes)
    .sort()
    .reduce<Record<string, unknown>>((acc, key) => {
      acc[key] = attributes[key];
      return acc;
    }, {});
  const canonical = JSON.stringify(sorted);
  return createHash('sha256').update(canonical).digest('hex');
}

/**
 * Severity weights for RPN computation.
 */
const SEVERITY_WEIGHTS: Record<string, number> = {
  'Safety-Impact': 5,
  'QM-Impact': 1,
};

/**
 * Level numbers for occurrence and detection in RPN computation.
 */
const LEVEL_NUMBERS: Record<string, number> = {
  Level1: 1,
  Level2: 2,
  Level3: 3,
  Level4: 4,
  Level5: 5,
};

/**
 * Compute Risk Priority Number: severity × occurrence × detection.
 */
export function computeRPN(severity: string, occurrence: string, detection: string): number {
  function weight(field: string, value: string, weights: Record<string, number>): number {
    if (!Object.hasOwn(weights, value)) {
      throw new SafetyInputError(`risk_rating.${field}: no RPN weight for ${JSON.stringify(value)}. Expected ${Object.keys(weights).join(', ')}`);
    }
    return weights[value];
  }
  return weight('has_severity', severity, SEVERITY_WEIGHTS)
    * weight('has_occurrence_level', occurrence, LEVEL_NUMBERS)
    * weight('has_detection_level', detection, LEVEL_NUMBERS);
}

const ratingAxes = ['has_severity', 'has_occurrence_level', 'has_detection_level'] as const;

function ratedAxes(attributes: Record<string, unknown>) {
  const { has_severity, has_occurrence_level, has_detection_level } = attributes;
  if (typeof has_severity !== 'string' || typeof has_occurrence_level !== 'string' || typeof has_detection_level !== 'string') {
    throw new SafetyInputError('risk_rating: supply severity, occurrence and detection together, or use resetAxes to clear the assessment');
  }
  return { has_severity, has_occurrence_level, has_detection_level,
    risk_priority_number: String(computeRPN(has_severity, has_occurrence_level, has_detection_level)) };
}

/**
 * Verify that a ConceptInstance is of the expected concept type.
 * Returns the instance data on success, or an error Result if the concept doesn't match.
 */
export async function assertConcept(
  instanceService: IInstanceService,
  nodeId: number,
  expectedConcept: SafetyConcept,
): Promise<Result<ConceptInstanceData>> {
  const result = await instanceService.getInstance(nodeId);
  if (!result.ok) return result;
  if (result.data.concept !== expectedConcept) {
    return {
      ok: false,
      error: `Node ${nodeId} is not a ${expectedConcept} (found: ${result.data.concept})`,
    };
  }
  return result;
}

/**
 * Check whether a given concept name is a valid safety concept.
 */
export function isSafetyConcept(concept: string): concept is SafetyConcept {
  return (SAFETY_CONCEPTS as readonly string[]).includes(concept);
}

/**
 * Verify that `namespace` is the *authored* namespace for the safety
 * metamodel — it has authored role and a `RIA_META_DEFINEDBY` binding
 * whose metamodel defines the requested concept.
 *
 * Imported namespaces have their own source `DEFINEDBY` binding and may have
 * safety `CATEGORIZEDBY` bindings from connections. Neither allows them to host
 * authored safety instances (malfunction, safety_note, safety_task,
 * requirement, tag, review_item, risk_rating).
 *
 * Without this guard the renderer can mis-route a `create*` call to an
 * imported namespace (e.g. when an `editorOverrides` entry routes the
 * SafetyEditor to an imported namespace), and `instanceService.createInstance`
 * silently accepts the write because the `DEFINEDBY|CATEGORIZEDBY` lookup
 * resolves the metamodel via the CATEGORIZEDBY edge.
 */
export async function assertAuthoredNamespace(
  dbModule: IDbModule,
  namespace: string,
  concept: string,
): Promise<Result<void>> {
  const rows = await dbModule.runQuery(
    `MATCH (ns:RIA_UNIV_Namespace {name: $namespace})-[:RIA_META_DEFINEDBY]->(:RIA_META_Metamodel)-[:RIA_META_DEFINES_CONCEPT]->(:RIA_META_Concept {name: $concept})
     WHERE ns.namespace_role = 'authored'
     RETURN count(*) AS cnt`,
    { namespace, concept },
  );
  if (Number(rows[0]?.cnt ?? 0) === 0) {
    return {
      ok: false,
      error: `Cannot create '${concept}' in namespace '${namespace}': not an authored namespace. Authored safety content must live in an authored namespace defined by a safety metamodel (e.g. SAFETY_ANALYSIS or SYSTEM_SAFETY_ANALYSIS).`,
    };
  }
  return { ok: true, data: undefined };
}

/**
 * Resolve the metamodel that defines an authored safety namespace via its
 * `RIA_META_DEFINEDBY` binding.
 *
 * Cross-namespace safety edges (occurs_at, has_notes, has_tag,
 * has_direct_requirements) store the owning metamodel so they attribute to the
 * correct safety profile. Multiple profiles share the 'Safety-Analysis' owning
 * application and the same editor while registering distinct metamodels — the
 * SW-level `SAFETY_ANALYSIS` and the system-level `SYSTEM_SAFETY_ANALYSIS`. The
 * relationship types are defined in whichever metamodel the authored namespace
 * is bound to, so the edge must carry that name rather than a hard-coded one.
 * Falls back to the SW metamodel if the binding cannot be resolved.
 */
export async function resolveAuthoredMetamodel(
  dbModule: IDbModule,
  namespace: string,
): Promise<string> {
  const rows = await dbModule.runQuery(
    `MATCH (ns:RIA_UNIV_Namespace {name: $namespace})-[:RIA_META_DEFINEDBY]->(mm:RIA_META_Metamodel)
     RETURN mm.name AS name LIMIT 1`,
    { namespace },
  );
  const name = rows[0]?.name;
  return typeof name === 'string' && name.length > 0 ? name : SAFETY_METAMODEL;
}

const connectedImportedSources = `MATCH (ns:RIA_UNIV_Namespace {namespace_role: 'imported'})-[:RIA_UNIV_NamespaceConnection]->(analysis:RIA_UNIV_Namespace {name: $namespace, namespace_role: 'authored'})
  WHERE ${notReservedNamespace('ns.name')}`;

const connectedNeedsSources = `${connectedImportedSources}
  MATCH (mm:RIA_META_Metamodel)-[:RIA_META_DEFINES_CONCEPT]->(document:RIA_META_Concept {name: $documentConcept})
  WHERE mm.name = ns.metamodel
  RETURN DISTINCT ns.name AS name, ns.engine_namespace AS engine
  ORDER BY name`;

function listConnectedNeedsSources(db: IDbModule, namespace: string) {
  return db.runQuery(connectedNeedsSources, { namespace, documentConcept: importedRequirementConcepts.documentConcept });
}

/** Ordered by the default hierarchy selection: needs imports first, then other requirement models. */
async function connectedRequirementSources(db: IDbModule, namespace: string) {
  const needs = await listConnectedNeedsSources(db, namespace);
  const models = await db.runQuery(
    `${connectedImportedSources}
     MATCH (mm:RIA_META_Metamodel)-[:RIA_META_DEFINES_CONCEPT]->(concept:RIA_META_Concept)
     WHERE mm.name = ns.metamodel AND concept.name IN $modelConcepts
     RETURN DISTINCT ns.name AS name, ns.engine_namespace AS engine ORDER BY name`,
    { namespace, modelConcepts: importedRequirementConcepts.modelConcepts },
  );
  const sources = new Map([...needs, ...models].map(row => [String(row.name), String(row.engine)]));
  return Array.from(sources, ([name, engine]) => ({ name, engine }));
}

const requirementSearchFields = `${namespaceRowOf('req', 'reqns')}
  RETURN req.node_id AS node_id, reqns.name AS namespace, req.concept AS concept, req.metamodel AS metamodel, req.attributes AS attributes`;

const requirementIdsAndNames = [
  'id', 'elementId', 'element_id', 'sysml_id', 'req_id', 'title', 'name', 'has_name', 'declared_name', 'qualified_name',
];
const discoveryFields = ['id', 'elementId', 'title', 'name', 'has_name', 'req_id', 'type', 'type_name', 'stable_path'];

function matchingSearchResults(rows: Record<string, unknown>[], lower: string, fields = discoveryFields): ConceptInstanceData[] {
  const all: ConceptInstanceData[] = rows.map(row => ({
    node_id: Number(row.node_id),
    namespace: String(row.namespace),
    concept: String(row.concept),
    metamodel: String(row.metamodel),
    attributes: JSON.parse(String(row.attributes || '{}')),
  })).sort((a, b) => (a.namespace < b.namespace ? -1 : a.namespace > b.namespace ? 1 : a.node_id - b.node_id));

  // The Cypher CONTAINS on the raw JSON attribute string is a broad match,
  // so refine against the specific attribute fields.
  const filtered = lower
    ? all.filter(r => {
        const attrs = r.attributes as Record<string, unknown>;
        return fields.some(key => String(attrs[key] ?? '').toLowerCase().includes(lower));
      })
    : all;

  return filtered.slice(0, 50);
}

// ---------------------------------------------------------------------------
// Factory
// ---------------------------------------------------------------------------

export function createSafetyCommands(
  instanceService: IInstanceService,
  dbModule: IDbModule,
  options: { transactionBound?: boolean } = {},
): ISafetyCommands {

  // -----------------------------------------------------------------------
  // Internal helpers
  // -----------------------------------------------------------------------

  /** Bind every read/write to the transaction connection; the DB lock is not reentrant. */
  async function atomicWrite<T>(
    work: (instances: IInstanceService, db: IDbModule) => Promise<Result<T>>,
  ): Promise<Result<T>> {
    if (options.transactionBound) return work(instanceService, dbModule);
    if (!dbModule.beginTransaction) {
      return { ok: false, error: 'Atomic safety writes require database transaction support' };
    }
    const tx = await dbModule.beginTransaction();
    // The facade stands for its DB module (REVISION_OWNER), so state keyed by
    // the handle — the workspace bound for the category link policy, the
    // workspace revision — is found through it.
    const scopedDb: IDbModule = {
      ...dbModule,
      [REVISION_OWNER]: dbModuleOwner(dbModule),
      runQuery: (query, params) => tx.runQuery(query, params),
      beginTransaction: undefined,
    } as IDbModule;
    try {
      const result = await work(createInstanceService(scopedDb), scopedDb);
      if (result.ok) await tx.commit();
      else await tx.rollback();
      return result;
    } catch (error) {
      await tx.rollback();
      if (error instanceof SafetyInputError) return invalidSafetyInput(error.message);
      return { ok: false, error: error instanceof Error ? error.message : String(error) };
    }
  }

  async function writeRiskReductionLink(
    instances: IInstanceService,
    db: IDbModule,
    failureModeNodeId: number,
    requirementNodeId: number,
    source: 'internal' | 'external',
  ): Promise<Result<{ edge_id: number; policyWarnings?: string[] }>> {
    const fm = await assertConcept(instances, failureModeNodeId, 'malfunction');
    if (!fm.ok) return fm;
    const guard = await assertAuthoredNamespace(db, fm.data.namespace, 'malfunction');
    if (!guard.ok) return guard;
    const req = source === 'internal'
      ? await assertConcept(instances, requirementNodeId, 'requirement')
      : await instances.getInstance(requirementNodeId);
    if (!req.ok) return req;
    if (source === 'internal' && fm.data.namespace !== req.data.namespace) {
      return { ok: false, error: 'An internal requirement must belong to the same analysis' };
    }
    if (source === 'external') {
      const directory = await loadNamespaceDirectory(db);
      const target = directory.entries.find(entry => entry.name === req.data.namespace);
      if (target?.role !== 'imported' || target.reserved) {
        return { ok: false, error: 'An external requirement must belong to an imported namespace' };
      }
    }

    const relationship = requirementRelationships.riskReduction[source];
    const metamodel = await resolveAuthoredMetamodel(db, fm.data.namespace);
    const definition = await db.runQuery(
      `MATCH (:RIA_META_Metamodel {name: $metamodel})-[:RIA_META_DEFINES_RELATIONSHIP]->
             (r:RIA_META_Relationship {name: $relationship}) RETURN r.name AS name`,
      { metamodel, relationship },
    );
    if (definition.length === 0) {
      const schema = composeRiskReductionProfile(metamodel);
      const registration = await createImportWriteService(db).registerMetamodelFromSchema(schema, metamodel);
      if (registration.action === 'unchanged') {
        return { ok: false, error: `Profile '${metamodel}' is missing the '${relationship}' definition` };
      }
    }

    const record = source === 'internal' ? 'RIA_UNIV_RelationshipInstance' : 'RIA_UNIV_CrossNSRelationshipInstance';
    const existing = await db.runQuery(
      `MATCH (r:${record}) WHERE r.source_node_id = $srcId AND r.target_node_id = $tgtId
       AND r.relationship = $relationship RETURN r.edge_id AS edge_id LIMIT 1`,
      { srcId: failureModeNodeId, tgtId: requirementNodeId, relationship },
    );
    if (existing.length > 0) return { ok: true, data: { edge_id: Number(existing[0].edge_id) } };

    return source === 'internal'
      ? instances.createRelationship(failureModeNodeId, requirementNodeId, relationship)
      : instances.createCrossNsRelationship(
          failureModeNodeId, requirementNodeId, relationship, metamodel, fm.data.namespace, req.data.namespace,
        );
  }

  /** Validate the existing endpoint and exact namespace pair before creating a node. */
  async function attachmentTarget(
    instances: IInstanceService,
    db: IDbModule,
    namespace: string,
    targetNodeId: number,
    relationship: 'occurs_at' | 'has_notes' | 'has_tag',
  ): Promise<Result<ConceptInstanceData>> {
    if (!Number.isSafeInteger(targetNodeId) || targetNodeId < 0) {
      return { ok: false, error: 'Attachment target must be a valid node ID resolved in the current workspace' };
    }
    const target = await instances.getInstance(targetNodeId);
    if (!target.ok) return target;
    const metamodel = await resolveAuthoredMetamodel(db, namespace);
    const definitions = await db.runQuery(
      `MATCH (mm:RIA_META_Metamodel {name: $metamodel})-[:RIA_META_DEFINES_RELATIONSHIP]->(r:RIA_META_Relationship {name: $relationship})
       RETURN r.source_concept AS source_concept, r.target_concept AS target_concept`,
      { metamodel, relationship },
    );
    if (definitions.length === 0) {
      return { ok: false, error: `Relationship '${relationship}' not found in metamodel '${metamodel}'` };
    }
    const createdConcept = relationship === 'occurs_at' ? 'malfunction' : relationship === 'has_notes' ? 'safety_note' : 'tag';
    const endpoints = relationship === 'occurs_at'
      ? [createdConcept, target.data.concept]
      : [target.data.concept, createdConcept];
    for (const [index, key] of ['source_concept', 'target_concept'].entries()) {
      const expected = String(definitions[0][key] ?? '');
      if (!expected || expected === endpoints[index]) continue;
      // Match the generic writer's registered-concept policy; primitive ranges
      // (e.g. occurs_at's string) deliberately allow imported concept types.
      const concepts = await db.runQuery(
        `MATCH (c:RIA_META_Concept {name: $concept, metamodel: $metamodel}) RETURN c.name AS name`,
        { concept: expected, metamodel },
      );
      if (concepts.length > 0) {
        return { ok: false, error: `Concept '${endpoints[index]}' does not match expected '${expected}' for relationship '${relationship}'` };
      }
    }
    if (namespace === target.data.namespace) {
      if (relationship === 'occurs_at') {
        return { ok: false, error: 'The occurs_at target must be in a connected source namespace' };
      }
    } else {
      const pairs = await db.runQuery(
        `MATCH (i:RIA_UNIV_Namespace)-[:RIA_UNIV_NamespaceConnection]->(a:RIA_UNIV_Namespace)
         WHERE (i.name = $sourceNs AND a.name = $targetNs)
            OR (i.name = $targetNs AND a.name = $sourceNs)
         RETURN count(*) AS cnt`,
        { sourceNs: namespace, targetNs: target.data.namespace },
      );
      if (Number(pairs[0]?.cnt ?? 0) === 0) {
        return { ok: false, error: `No connection exists between namespaces '${namespace}' and '${target.data.namespace}'. Connect them first.` };
      }
    }
    return target;
  }

  // -----------------------------------------------------------------------
  // Forward-edge lookup helpers
  //
  // Resolve forward edges via the RIA_UNIV_RelationshipInstance node table
  // rather than traversing INSTANCE_REL directly. This avoids touching the
  // CSR adjacency structures and is the standard pattern for source-pinned
  // outgoing-edge lookups in this codebase.
  // -----------------------------------------------------------------------

  /** Returns target node_ids of `relationship` edges leaving `sourceNodeId`. */
  async function forwardTargetIds(sourceNodeId: number, relationship: string): Promise<number[]> {
    const rows = await dbModule.runQuery(
      `MATCH (ri:RIA_UNIV_RelationshipInstance)
       WHERE ri.source_node_id = $nodeId AND ri.relationship = $rel
       RETURN ri.target_node_id AS node_id`,
      { nodeId: sourceNodeId, rel: relationship },
    );
    return rows.map((r) => Number(r.node_id));
  }

  /**
   * Returns edge_ids of `relationship` edges leaving `sourceNodeId`.
   * The RelationshipInstance `edge_id` equals the value stored as
   * `edge_instance_id` on the INSTANCE_REL graph edge.
   */
  async function forwardEdgeIds(sourceNodeId: number, relationship: string): Promise<number[]> {
    const rows = await dbModule.runQuery(
      `MATCH (ri:RIA_UNIV_RelationshipInstance)
       WHERE ri.source_node_id = $nodeId AND ri.relationship = $rel
       RETURN ri.edge_id AS edge_id`,
      { nodeId: sourceNodeId, rel: relationship },
    );
    return rows.map((r) => Number(r.edge_id));
  }

  /**
   * Fetches full node data for a set of node_ids, optionally filtered by concept.
   * Returns [] for an empty id set without hitting the DB.
   */
  async function fetchNodesByIds(ids: number[], concept?: string): Promise<ConceptInstanceData[]> {
    if (ids.length === 0) return [];
    const conceptClause = concept ? ` AND ci.concept = $concept` : '';
    const rows = await dbModule.runQuery(
      `MATCH (ci:RIA_UNIV_ConceptInstance)
       WHERE ci.node_id IN $ids${conceptClause}
       ${namespaceRowOf('ci', 'cins')}
       RETURN ci.node_id AS node_id, cins.name AS namespace, ci.concept AS concept,
              ci.metamodel AS metamodel, ci.attributes AS attributes`,
      concept ? { ids, concept } : { ids },
    );
    return rows.map((row) => ({
      node_id: Number(row.node_id),
      namespace: String(row.namespace),
      concept: String(row.concept),
      metamodel: String(row.metamodel),
      attributes: JSON.parse(String(row.attributes || '{}')),
    }));
  }

  async function getContainmentRelationships(metamodel: string): Promise<string[]> {
    const rows = await dbModule.runQuery(
      `MATCH (r:RIA_META_Relationship)
       WHERE r.metamodel = $metamodel AND r.is_containment = true
       RETURN r.name AS name`,
      { metamodel },
    );
    return rows.map((row) => String(row.name));
  }

  async function resolvePropagationScope(
    structuralNodeId: number,
    structuralConcept: string,
    structuralMetamodel: string,
  ): Promise<{ rootNodeId: number; structuralNodeIds: number[] }> {
    let rootNodeId = structuralNodeId;
    const containmentRels = await getContainmentRelationships(structuralMetamodel);

    if (structuralConcept === 'p_port' || structuralConcept === 'r_port' || structuralConcept === 'pr_port') {
      if (containmentRels.length > 0) {
        const parentRows = await dbModule.runQuery(
          `MATCH (parent:RIA_UNIV_ConceptInstance)-[r:RIA_UNIV_INSTANCE_REL]->(child:RIA_UNIV_ConceptInstance {node_id: $nodeId})
           WHERE r.relationship IN $relationships
           RETURN parent.node_id AS node_id
           ORDER BY node_id
           LIMIT 1`,
          { nodeId: structuralNodeId, relationships: containmentRels },
        );
        if (parentRows.length > 0) {
          rootNodeId = Number(parentRows[0].node_id);
        }
      }
    }

    const childRows = containmentRels.length > 0
      ? await dbModule.runQuery(
          `MATCH (ri:RIA_UNIV_RelationshipInstance)
           WHERE ri.source_node_id = $nodeId AND ri.relationship IN $relationships
           RETURN ri.target_node_id AS node_id`,
          { nodeId: rootNodeId, relationships: containmentRels },
        )
      : [];

    return {
      rootNodeId,
      structuralNodeIds: [...new Set([
        rootNodeId,
        ...childRows.map((row) => Number(row.node_id)),
      ])],
    };
  }

  /** Query review_item node_ids linked to an element via has_review. */
  async function queryReviewItemIds(elementNodeId: number): Promise<number[]> {
    const targetIds = await forwardTargetIds(elementNodeId, 'has_review');
    const items = await fetchNodesByIds(targetIds, 'review_item');
    return items.map((i) => i.node_id);
  }

  /** Delete all review_items attached to an element (best-effort). */
  async function cascadeDeleteReviewItems(elementNodeId: number): Promise<void> {
    const riIds = await queryReviewItemIds(elementNodeId);
    for (const riId of riIds) {
      try {
        await instanceService.deleteInstance(riId);
      } catch {
        // Review cascade errors are logged, not thrown (Req 9o-1.3)
      }
    }
  }

  /** Compute suspect flag for a review_item instance. */
  async function computeSuspect(reviewData: ConceptInstanceData): Promise<boolean> {
    const attrs = reviewData.attributes;
    // A review is only meaningful once the reviewer has given a verdict.
    // If no verdict has been recorded yet, it cannot be suspect.
    const hasVerdict = String(attrs.reviewer_verdict ?? '').length > 0;
    if (!hasVerdict) return false;
    const storedHash = String(attrs.reviewed_content_hash ?? '');
    // No hash stored yet → treat as suspect (hash should have been written with verdict).
    if (!storedHash) return true;
    // reviewed_element_id is stored as a stable UUID (not an ephemeral node_id).
    const elementUuid = String(attrs.reviewed_element_id ?? '');
    const elemResult = await instanceService.getInstanceByUuid(elementUuid);
    if (!elemResult.ok) return true;
    const currentHash = computeContentHash(elemResult.data.attributes);
    return currentHash !== storedHash;
  }

  return {
    // -----------------------------------------------------------------
    // Malfunction CRUD (Task 3.2)
    // -----------------------------------------------------------------
    async createMalfunction(
      params: CreateMalfunctionParams,
    ): Promise<Result<{ node_id: number; policyWarnings?: string[] }>> {
      return atomicWrite(async (instances, db) => {
        const guard = await assertAuthoredNamespace(db, params.namespace, 'malfunction');
        if (!guard.ok) return guard;
        const target = params.occursAtNodeId !== undefined
          ? await attachmentTarget(instances, db, params.namespace, params.occursAtNodeId, 'occurs_at')
          : undefined;
        if (target && !target.ok) return target;

        const attributes: Record<string, unknown> = {
          uuid: crypto.randomUUID(),
          has_name: params.name,
          malfunction_description: params.description ?? '',
        };
        if (params.asil !== undefined) attributes.malfunction_asil = params.asil;
        const created = await instances.createInstance(params.namespace, 'malfunction', attributes, { validateProfileValues: true });
        if (!created.ok) return created;
        const warnings: string[] = [];
        const fmId = created.data.node_id;
        const copy = params.copyContents;
        if (copy) {
          const commands = createSafetyCommands(instances, db, { transactionBound: true });
          if (copy.rating) {
            const rating = await commands.createRiskRating({ ...copy.rating, failureModeNodeId: fmId });
            if (!rating.ok) return rating;
          }
          for (const id of copy.taskNodeIds) {
            const linked = await commands.linkSafetyTaskToFm(fmId, id);
            if (!linked.ok) return linked;
          }
          for (const req of copy.requirements) {
            if (req.external) {
              const linked = await commands.linkDirectRequirementToFm(fmId, req.nodeId, req.role);
              if (!linked.ok) return linked;
              warnings.push(...(linked.data.policyWarnings ?? []));
            } else {
              const target = await assertConcept(instances, req.nodeId, 'requirement');
              if (!target.ok) return target;
              if (target.data.namespace !== params.namespace) return { ok: false, error: 'Copied internal requirement belongs to a different namespace' };
              const linked = req.role === 'riskReduction'
                ? await commands.linkRiskReductionRequirement(fmId, req.nodeId, 'internal')
                : await instances.createRelationship(fmId, req.nodeId, requirementsForRole(req.role).internal);
              if (!linked.ok) return linked;
            }
          }
        }
        if (target?.ok) {
          const linked = await instances.createCrossNsRelationship(
            created.data.node_id, target.data.node_id, 'occurs_at',
            await resolveAuthoredMetamodel(db, params.namespace), params.namespace, target.data.namespace,
          );
          if (!linked.ok) return linked;
          // Category link policy warnings (plan WP23) reach the caller.
          warnings.push(...(linked.data.policyWarnings ?? []));
        }
        if (warnings.length) return { ok: true, data: { node_id: fmId, policyWarnings: warnings } };
        return created;
      });
    },

    async getMalfunction(nodeId: number): Promise<Result<MalfunctionData>> {
      const fmResult = await assertConcept(instanceService, nodeId, 'malfunction');
      if (!fmResult.ok) return fmResult;

      const data: MalfunctionData = {
        ...fmResult.data,
        riskRating: null,
        occursAtTarget: null,
        propagationScope: null,
      };

      // Enrich with linked risk_rating.
      const rrIds = await forwardTargetIds(nodeId, 'has_risk_rating');
      const rrNodes = await fetchNodesByIds(rrIds, 'risk_rating');
      if (rrNodes.length > 0) {
        data.riskRating = rrNodes[0];
      }

      // Enrich with occurs_at target
      const oaRows = await dbModule.runQuery(
        `MATCH (fm:RIA_UNIV_ConceptInstance)-[r:RIA_UNIV_CROSSNS_INSTANCE_REL]->(tgt:RIA_UNIV_ConceptInstance)
         WHERE fm.node_id = $nodeId AND r.relationship = 'occurs_at'
         ${namespaceRowOf('tgt', 'tgtns')}
         RETURN tgt.node_id AS node_id, tgtns.name AS namespace, tgt.concept AS concept, tgt.metamodel AS metamodel, tgt.attributes AS attributes`,
        { nodeId },
      );
      if (oaRows.length > 0) {
        let targetName: string | undefined;
        try {
          const tgtAttrs = JSON.parse(String(oaRows[0].attributes || '{}'));
          targetName = String(tgtAttrs.short_name || tgtAttrs.has_name || tgtAttrs.name || tgtAttrs.title || tgtAttrs.id || '') || undefined;
        } catch { /* ignore parse errors */ }
        data.occursAtTarget = {
          node_id: Number(oaRows[0].node_id),
          namespace: String(oaRows[0].namespace),
          concept: String(oaRows[0].concept),
          name: targetName,
        };
        data.propagationScope = await resolvePropagationScope(
          Number(oaRows[0].node_id),
          String(oaRows[0].concept),
          String(oaRows[0].metamodel),
        );
      }

      return { ok: true, data };
    },

    async getMalfunctions(namespace: string): Promise<Result<ConceptInstanceData[]>> {
      return instanceService.getInstances(namespace, 'malfunction');
    },

    async updateMalfunction(
      nodeId: number,
      updates: Record<string, unknown>,
    ): Promise<Result<void>> {
      const check = await assertConcept(instanceService, nodeId, 'malfunction');
      if (!check.ok) return check;
      return instanceService.updateInstance(nodeId, updates, { validateProfileValues: true });
    },

    async deleteMalfunction(nodeId: number): Promise<Result<void>> {
      const check = await assertConcept(instanceService, nodeId, 'malfunction');
      if (!check.ok) return check;

      // Find owned risk_ratings → delete their review_items → delete risk_ratings.
      const rrIds = await forwardTargetIds(nodeId, 'has_risk_rating');
      const ownedRiskRatings = await fetchNodesByIds(rrIds, 'risk_rating');
      for (const rr of ownedRiskRatings) {
        const rrId = rr.node_id;
        await cascadeDeleteReviewItems(rrId);
        await instanceService.deleteInstance(rrId);
      }

      // Delete malfunction's own review_items
      await cascadeDeleteReviewItems(nodeId);

      // Delete the malfunction itself (InstanceService cascades remaining edges)
      return instanceService.deleteInstance(nodeId);
    },

    // -----------------------------------------------------------------
    // occurs_at management (Task 3.3)
    // -----------------------------------------------------------------
    async attachOccursAt(
      failureModeNodeId: number,
      targetNodeId: number,
    ): Promise<Result<{ edge_id: number; policyWarnings?: string[] }>> {
      return atomicWrite(async (instances, db) => {
        const fmCheck = await assertConcept(instances, failureModeNodeId, 'malfunction');
        if (!fmCheck.ok) return fmCheck;

        const tgtResult = await attachmentTarget(instances, db, fmCheck.data.namespace, targetNodeId, 'occurs_at');
        if (!tgtResult.ok) return tgtResult;

        return instances.createCrossNsRelationship(
          failureModeNodeId,
          targetNodeId,
          'occurs_at',
          await resolveAuthoredMetamodel(db, fmCheck.data.namespace),
          fmCheck.data.namespace,
          tgtResult.data.namespace,
        );
      });
    },

    async detachOccursAt(
      failureModeNodeId: number,
      targetNodeId: number,
    ): Promise<Result<void>> {
      const rows = await dbModule.runQuery(
        `MATCH (cri:RIA_UNIV_CrossNSRelationshipInstance)
         WHERE cri.source_node_id = $srcId AND cri.target_node_id = $tgtId AND cri.relationship = 'occurs_at'
         RETURN cri.edge_id AS edge_id`,
        { srcId: failureModeNodeId, tgtId: targetNodeId },
      );
      if (rows.length === 0) {
        return {
          ok: false,
          error: `No occurs_at edge found between ${failureModeNodeId} and ${targetNodeId}`,
        };
      }
      return instanceService.deleteCrossNsRelationship(Number(rows[0].edge_id));
    },

    async moveOccursAt(
      failureModeNodeId: number,
      oldTargetNodeId: number,
      newTargetNodeId: number,
    ): Promise<Result<void>> {
      const detachResult = await this.detachOccursAt(failureModeNodeId, oldTargetNodeId);
      if (!detachResult.ok) return detachResult;
      const attachResult = await this.attachOccursAt(failureModeNodeId, newTargetNodeId);
      if (!attachResult.ok) return attachResult;
      return { ok: true, data: undefined };
    },

    // -----------------------------------------------------------------
    // Malfunction propagation management (Req 7d)
    // -----------------------------------------------------------------
    async addPropagation(
      sourceFailureModeNodeId: number,
      targetFailureModeNodeId: number,
    ): Promise<Result<{ edge_id: number }>> {
      const srcCheck = await assertConcept(instanceService, sourceFailureModeNodeId, 'malfunction');
      if (!srcCheck.ok) return srcCheck;
      const tgtCheck = await assertConcept(instanceService, targetFailureModeNodeId, 'malfunction');
      if (!tgtCheck.ok) return tgtCheck;

      return instanceService.createRelationship(
        sourceFailureModeNodeId,
        targetFailureModeNodeId,
        'propagates_to',
      );
    },

    async removePropagation(
      sourceFailureModeNodeId: number,
      targetFailureModeNodeId: number,
    ): Promise<Result<void>> {
      const rows = await dbModule.runQuery(
        `MATCH (ri:RIA_UNIV_RelationshipInstance)
         WHERE ri.source_node_id = $srcId AND ri.target_node_id = $tgtId AND ri.relationship = 'propagates_to'
         RETURN ri.edge_id AS edge_id`,
        { srcId: sourceFailureModeNodeId, tgtId: targetFailureModeNodeId },
      );
      if (rows.length === 0) {
        return {
          ok: false,
          error: `No propagates_to edge found between ${sourceFailureModeNodeId} and ${targetFailureModeNodeId}`,
        };
      }
      return instanceService.deleteRelationship(Number(rows[0].edge_id));
    },

    async getPropagations(
      failureModeNodeId: number,
    ): Promise<Result<{ propagatesTo: PropagationMalfunctionData[]; propagatesFrom: PropagationMalfunctionData[] }>> {
      const check = await assertConcept(instanceService, failureModeNodeId, 'malfunction');
      if (!check.ok) return check;

      /** Extract a display name from a raw attributes JSON string. */
      function extractName(rawAttributes: unknown): string | undefined {
        if (!rawAttributes) return undefined;
        try {
          const attrs = typeof rawAttributes === 'string' ? JSON.parse(rawAttributes) : rawAttributes;
          return String(attrs.short_name || attrs.has_name || attrs.name || attrs.title || attrs.id || '') || undefined;
        } catch {
          return undefined;
        }
      }

      // Outgoing: this FM propagates to...
      const outIdRows = await dbModule.runQuery(
        `MATCH (ri:RIA_UNIV_RelationshipInstance)
         WHERE ri.source_node_id = $nodeId AND ri.relationship = 'propagates_to'
         RETURN ri.target_node_id AS node_id`,
        { nodeId: failureModeNodeId },
      );
      const outTargetIds = outIdRows.map(r => Number(r.node_id));

      const outRows = outTargetIds.length > 0
        ? await dbModule.runQuery(
            `MATCH (tgt:RIA_UNIV_ConceptInstance)
             WHERE tgt.node_id IN $nodeIds AND tgt.concept = 'malfunction'
             OPTIONAL MATCH (tgt)-[oa:RIA_UNIV_CROSSNS_INSTANCE_REL]->(oaTgt:RIA_UNIV_ConceptInstance)
               WHERE oa.relationship = 'occurs_at'
             ${namespaceRowOf('tgt', 'tgtns')}
             ${namespaceRowOf('oaTgt', 'oans')}
             RETURN tgt.node_id AS node_id, tgtns.name AS namespace, tgt.concept AS concept,
                    tgt.metamodel AS metamodel, tgt.attributes AS attributes,
                    oaTgt.node_id AS oa_node_id, oans.name AS oa_namespace, oaTgt.concept AS oa_concept,
                    oaTgt.attributes AS oa_attributes`,
            { nodeIds: outTargetIds },
          )
        : [];
      const propagatesTo: PropagationMalfunctionData[] = outRows.map((row) => ({
        node_id: Number(row.node_id),
        namespace: String(row.namespace),
        concept: String(row.concept),
        metamodel: String(row.metamodel),
        attributes: JSON.parse(String(row.attributes || '{}')),
        occursAtTarget: row.oa_node_id != null
          ? {
              node_id: Number(row.oa_node_id),
              namespace: String(row.oa_namespace),
              concept: String(row.oa_concept),
              name: extractName(row.oa_attributes),
            }
          : null,
      }));

      // Incoming: ...propagates to this FM
      const inRows = await dbModule.runQuery(
        `MATCH (src:RIA_UNIV_ConceptInstance)-[r:RIA_UNIV_INSTANCE_REL]->(tgt:RIA_UNIV_ConceptInstance)
         WHERE tgt.node_id = $nodeId AND r.relationship = 'propagates_to' AND src.concept = 'malfunction'
         OPTIONAL MATCH (src)-[oa:RIA_UNIV_CROSSNS_INSTANCE_REL]->(oaTgt:RIA_UNIV_ConceptInstance)
           WHERE oa.relationship = 'occurs_at'
         ${namespaceRowOf('src', 'srcns')}
         ${namespaceRowOf('oaTgt', 'oans')}
         RETURN src.node_id AS node_id, srcns.name AS namespace, src.concept AS concept,
                src.metamodel AS metamodel, src.attributes AS attributes,
                oaTgt.node_id AS oa_node_id, oans.name AS oa_namespace, oaTgt.concept AS oa_concept,
                oaTgt.attributes AS oa_attributes`,
        { nodeId: failureModeNodeId },
      );
      const propagatesFrom: PropagationMalfunctionData[] = inRows.map((row) => ({
        node_id: Number(row.node_id),
        namespace: String(row.namespace),
        concept: String(row.concept),
        metamodel: String(row.metamodel),
        attributes: JSON.parse(String(row.attributes || '{}')),
        occursAtTarget: row.oa_node_id != null
          ? {
              node_id: Number(row.oa_node_id),
              namespace: String(row.oa_namespace),
              concept: String(row.oa_concept),
              name: extractName(row.oa_attributes),
            }
          : null,
      }));

      return { ok: true, data: { propagatesTo, propagatesFrom } };
    },

    // -----------------------------------------------------------------
    // Risk Rating CRUD (Task 3.4)
    // -----------------------------------------------------------------
    async createRiskRating(
      params: CreateRiskRatingParams,
    ): Promise<Result<{ node_id: number }>> {
      return atomicWrite(async (instances, db) => {
        const fmCheck = await assertConcept(instances, params.failureModeNodeId, 'malfunction');
        if (!fmCheck.ok) return fmCheck;

        const guard = await assertAuthoredNamespace(db, fmCheck.data.namespace, 'risk_rating');
        if (!guard.ok) return guard;

        const attributes: Record<string, unknown> = {
          uuid: crypto.randomUUID(),
          has_name: `Risk Rating`,
          risk_rating_note: params.note ?? '',
        };
        if (params.namespace !== undefined && params.namespace !== fmCheck.data.namespace) {
          return invalidSafetyInput(`namespace: expected ${fmCheck.data.namespace} for malfunction ${params.failureModeNodeId}`);
        }
        const axes = { has_severity: params.severity, has_occurrence_level: params.occurrence, has_detection_level: params.detection };
        if (Object.values(axes).some(value => value !== undefined)) {
          if (fmCheck.data.metamodel === 'SOTIF_ANALYSIS') return invalidSafetyInput('SOTIF risk ratings accept a note only; omit severity, occurrence and detection');
          Object.assign(attributes, ratedAxes(axes));
        }

        const createResult = await instances.createInstance(
          fmCheck.data.namespace,
          'risk_rating',
          attributes, { validateProfileValues: true },
        );
        if (!createResult.ok) return createResult;

        const relResult = await instances.createRelationship(
          params.failureModeNodeId,
          createResult.data.node_id,
          'has_risk_rating',
        );
        if (!relResult.ok) return relResult;

        return createResult;
      });
    },

    async getRiskRating(
      failureModeNodeId: number,
    ): Promise<Result<ConceptInstanceData | null>> {
      const fmCheck = await assertConcept(instanceService, failureModeNodeId, 'malfunction');
      if (!fmCheck.ok) return fmCheck;

      // Resolve the risk_rating via RelationshipInstance, then fetch by id.
      const rrIds = await forwardTargetIds(failureModeNodeId, 'has_risk_rating');
      const rrNodes = await fetchNodesByIds(rrIds, 'risk_rating');
      if (rrNodes.length === 0) {
        return { ok: true, data: null };
      }
      return { ok: true, data: rrNodes[0] };
    },

    async updateRiskRating(
      nodeId: number,
      updates: Record<string, unknown>,
      resetAxes = false,
    ): Promise<Result<void>> {
      return atomicWrite(async instances => {
        const check = await assertConcept(instances, nodeId, 'risk_rating');
        if (!check.ok) return check;
        if (Object.hasOwn(updates, 'risk_priority_number')) {
          return invalidSafetyInput('risk_priority_number is derived; update the rating axes instead');
        }
        const changesAxes = ratingAxes.some(key => Object.hasOwn(updates, key));
        if (check.data.metamodel === 'SOTIF_ANALYSIS') {
          const extra = Object.keys(updates).find(key => key !== 'risk_rating_note');
          if (extra !== undefined) return invalidSafetyInput(`SOTIF risk_rating.${extra}: only risk_rating_note can be edited`);
        }
        if (resetAxes) {
          if (changesAxes) return invalidSafetyInput('resetAxes: omit rating axes when resetting an assessment');
          return instances.updateInstance(nodeId, updates, { validateProfileValues: true, remove: [...ratingAxes, 'risk_priority_number'] });
        }
        if (!changesAxes) return instances.updateInstance(nodeId, updates, { validateProfileValues: true });
        const axes = ratedAxes({ ...check.data.attributes, ...updates });
        return instances.updateInstance(nodeId, { ...updates, ...axes }, { validateProfileValues: true });
      });
    },

    async deleteRiskRating(nodeId: number): Promise<Result<void>> {
      const check = await assertConcept(instanceService, nodeId, 'risk_rating');
      if (!check.ok) return check;
      await cascadeDeleteReviewItems(nodeId);
      return instanceService.deleteInstance(nodeId);
    },

    // -----------------------------------------------------------------
    // Safety Task CRUD (Task 3.5)
    // -----------------------------------------------------------------
    async createSafetyTask(
      namespace: string,
      name: string,
      description: string,
      status: string,
      type: string,
      responsible?: string,
      reference?: string,
    ): Promise<Result<{ node_id: number }>> {
      const guard = await assertAuthoredNamespace(dbModule, namespace, 'safety_task');
      if (!guard.ok) return guard;

      const attributes: Record<string, unknown> = {
        uuid: crypto.randomUUID(),
        has_name: name,
        task_description: description,
        task_status: status,
        task_type: type,
        task_responsible: responsible ?? '',
        task_reference: reference ?? '',
      };

      return instanceService.createInstance(namespace, 'safety_task', attributes, { validateProfileValues: true });
    },

    async linkSafetyTaskToFm(
      failureModeNodeId: number,
      safetyTaskNodeId: number,
    ): Promise<Result<{ edge_id: number }>> {
      const fmCheck = await assertConcept(instanceService, failureModeNodeId, 'malfunction');
      if (!fmCheck.ok) return fmCheck;
      const taskCheck = await assertConcept(instanceService, safetyTaskNodeId, 'safety_task');
      if (!taskCheck.ok) return taskCheck;

      return instanceService.createRelationship(
        failureModeNodeId,
        safetyTaskNodeId,
        'has_safety_tasks',
      );
    },

    async unlinkSafetyTaskFromFm(
      failureModeNodeId: number,
      safetyTaskNodeId: number,
    ): Promise<Result<void>> {
      const rows = await dbModule.runQuery(
        `MATCH (ri:RIA_UNIV_RelationshipInstance)
         WHERE ri.source_node_id = $srcId AND ri.target_node_id = $tgtId AND ri.relationship = 'has_safety_tasks'
         RETURN ri.edge_id AS edge_id`,
        { srcId: failureModeNodeId, tgtId: safetyTaskNodeId },
      );
      if (rows.length === 0) {
        return {
          ok: false,
          error: `No has_safety_tasks edge found between ${failureModeNodeId} and ${safetyTaskNodeId}`,
        };
      }
      return instanceService.deleteRelationship(Number(rows[0].edge_id));
    },

    async getSafetyTasks(
      failureModeNodeId: number,
    ): Promise<Result<ConceptInstanceData[]>> {
      // Resolve linked safety_tasks via RelationshipInstance, then fetch by id.
      const taskIds = await forwardTargetIds(failureModeNodeId, 'has_safety_tasks');
      const tasks = await fetchNodesByIds(taskIds, 'safety_task');
      return { ok: true, data: tasks };
    },

    async getAllSafetyTasks(namespace: string): Promise<Result<ConceptInstanceData[]>> {
      return instanceService.getInstances(namespace, 'safety_task');
    },

    async updateSafetyTask(
      nodeId: number,
      updates: Record<string, unknown>,
    ): Promise<Result<void>> {
      const check = await assertConcept(instanceService, nodeId, 'safety_task');
      if (!check.ok) return check;
      return instanceService.updateInstance(nodeId, updates, { validateProfileValues: true });
    },

    async deleteSafetyTask(nodeId: number): Promise<Result<void>> {
      const check = await assertConcept(instanceService, nodeId, 'safety_task');
      if (!check.ok) return check;
      await cascadeDeleteReviewItems(nodeId);
      return instanceService.deleteInstance(nodeId);
    },

    // -----------------------------------------------------------------
    // SOTIF: Functional Insufficiency CRUD
    //
    // A functional_insufficiency is created in the authored SOTIF namespace and
    // linked to its parent malfunction in one call via the
    // has_functional_insufficiencies relationship (mirrors createRiskRating).
    // The concept exists only in the SOTIF metamodel, so createInstance rejects
    // it in a non-SOTIF namespace — which is the intended guard.
    // -----------------------------------------------------------------
    async createFunctionalInsufficiency(
      namespace: string,
      name: string,
      description?: string,
      source?: string,
    ): Promise<Result<{ node_id: number }>> {
      const guard = await assertAuthoredNamespace(dbModule, namespace, 'functional_insufficiency');
      if (!guard.ok) return guard;

      const attributes: Record<string, unknown> = {
        uuid: crypto.randomUUID(),
        has_name: name,
        fi_description: description ?? '',
        fi_source: source ?? 'custom',
      };

      // Standalone create — a functional_insufficiency is a shared node that can
      // be linked to many malfunctions (1-to-n). Linking is a separate step.
      return instanceService.createInstance(namespace, 'functional_insufficiency', attributes, { validateProfileValues: true });
    },

    async linkFunctionalInsufficiencyToFm(
      failureModeNodeId: number,
      functionalInsufficiencyNodeId: number,
    ): Promise<Result<{ edge_id: number }>> {
      const fmCheck = await assertConcept(instanceService, failureModeNodeId, 'malfunction');
      if (!fmCheck.ok) return fmCheck;
      const fiCheck = await assertConcept(instanceService, functionalInsufficiencyNodeId, 'functional_insufficiency');
      if (!fiCheck.ok) return fiCheck;

      return instanceService.createRelationship(
        failureModeNodeId,
        functionalInsufficiencyNodeId,
        'has_functional_insufficiencies',
      );
    },

    async unlinkFunctionalInsufficiencyFromFm(
      failureModeNodeId: number,
      functionalInsufficiencyNodeId: number,
    ): Promise<Result<void>> {
      const rows = await dbModule.runQuery(
        `MATCH (ri:RIA_UNIV_RelationshipInstance)
         WHERE ri.source_node_id = $srcId AND ri.target_node_id = $tgtId AND ri.relationship = 'has_functional_insufficiencies'
         RETURN ri.edge_id AS edge_id`,
        { srcId: failureModeNodeId, tgtId: functionalInsufficiencyNodeId },
      );
      if (rows.length === 0) {
        return {
          ok: false,
          error: `No has_functional_insufficiencies edge found between ${failureModeNodeId} and ${functionalInsufficiencyNodeId}`,
        };
      }
      return instanceService.deleteRelationship(Number(rows[0].edge_id));
    },

    async getFunctionalInsufficiencies(
      failureModeNodeId: number,
    ): Promise<Result<ConceptInstanceData[]>> {
      const fiIds = await forwardTargetIds(failureModeNodeId, 'has_functional_insufficiencies');
      const fis = await fetchNodesByIds(fiIds, 'functional_insufficiency');
      return { ok: true, data: fis };
    },

    async getAllFunctionalInsufficiencies(namespace: string): Promise<Result<ConceptInstanceData[]>> {
      return instanceService.getInstances(namespace, 'functional_insufficiency');
    },

    async updateFunctionalInsufficiency(
      nodeId: number,
      updates: Record<string, unknown>,
    ): Promise<Result<void>> {
      const check = await assertConcept(instanceService, nodeId, 'functional_insufficiency');
      if (!check.ok) return check;
      return instanceService.updateInstance(nodeId, updates, { validateProfileValues: true });
    },

    async deleteFunctionalInsufficiency(nodeId: number): Promise<Result<void>> {
      const check = await assertConcept(instanceService, nodeId, 'functional_insufficiency');
      if (!check.ok) return check;
      await cascadeDeleteReviewItems(nodeId);
      // deleteInstance removes the node and all its relationship edges, so every
      // malfunction it was linked to loses the link automatically.
      return instanceService.deleteInstance(nodeId);
    },

    // -----------------------------------------------------------------
    // SOTIF: Triggering Condition CRUD (mirrors Functional Insufficiency)
    // -----------------------------------------------------------------
    async createTriggeringCondition(
      namespace: string,
      name: string,
      description?: string,
      source?: string,
    ): Promise<Result<{ node_id: number }>> {
      const guard = await assertAuthoredNamespace(dbModule, namespace, 'triggering_condition');
      if (!guard.ok) return guard;

      const attributes: Record<string, unknown> = {
        uuid: crypto.randomUUID(),
        has_name: name,
        tc_description: description ?? '',
        tc_source: source ?? 'custom',
      };

      return instanceService.createInstance(namespace, 'triggering_condition', attributes, { validateProfileValues: true });
    },

    async linkTriggeringConditionToFm(
      failureModeNodeId: number,
      triggeringConditionNodeId: number,
    ): Promise<Result<{ edge_id: number }>> {
      const fmCheck = await assertConcept(instanceService, failureModeNodeId, 'malfunction');
      if (!fmCheck.ok) return fmCheck;
      const tcCheck = await assertConcept(instanceService, triggeringConditionNodeId, 'triggering_condition');
      if (!tcCheck.ok) return tcCheck;

      return instanceService.createRelationship(
        failureModeNodeId,
        triggeringConditionNodeId,
        'has_triggering_conditions',
      );
    },

    async unlinkTriggeringConditionFromFm(
      failureModeNodeId: number,
      triggeringConditionNodeId: number,
    ): Promise<Result<void>> {
      const rows = await dbModule.runQuery(
        `MATCH (ri:RIA_UNIV_RelationshipInstance)
         WHERE ri.source_node_id = $srcId AND ri.target_node_id = $tgtId AND ri.relationship = 'has_triggering_conditions'
         RETURN ri.edge_id AS edge_id`,
        { srcId: failureModeNodeId, tgtId: triggeringConditionNodeId },
      );
      if (rows.length === 0) {
        return {
          ok: false,
          error: `No has_triggering_conditions edge found between ${failureModeNodeId} and ${triggeringConditionNodeId}`,
        };
      }
      return instanceService.deleteRelationship(Number(rows[0].edge_id));
    },

    async getTriggeringConditions(
      failureModeNodeId: number,
    ): Promise<Result<ConceptInstanceData[]>> {
      const tcIds = await forwardTargetIds(failureModeNodeId, 'has_triggering_conditions');
      const tcs = await fetchNodesByIds(tcIds, 'triggering_condition');
      return { ok: true, data: tcs };
    },

    async getAllTriggeringConditions(namespace: string): Promise<Result<ConceptInstanceData[]>> {
      return instanceService.getInstances(namespace, 'triggering_condition');
    },

    async updateTriggeringCondition(
      nodeId: number,
      updates: Record<string, unknown>,
    ): Promise<Result<void>> {
      const check = await assertConcept(instanceService, nodeId, 'triggering_condition');
      if (!check.ok) return check;
      return instanceService.updateInstance(nodeId, updates, { validateProfileValues: true });
    },

    async deleteTriggeringCondition(nodeId: number): Promise<Result<void>> {
      const check = await assertConcept(instanceService, nodeId, 'triggering_condition');
      if (!check.ok) return check;
      await cascadeDeleteReviewItems(nodeId);
      return instanceService.deleteInstance(nodeId);
    },

    // -----------------------------------------------------------------
    // Requirement CRUD (Task 3.6)
    // -----------------------------------------------------------------
    async createRequirement(
      namespace: string,
      name: string,
      reqId: string,
      reqText: string,
      asil?: string,
      linkedToUrl?: string,
      failureModeNodeId?: number,
      role?: SafetyRequirementRole,
    ): Promise<Result<{ node_id: number }>> {
      const attributes: Record<string, unknown> = {
        uuid: crypto.randomUUID(),
        req_name: name,
        req_id: reqId,
        req_text: reqText,
      };
      if (asil !== undefined) attributes.req_asil = asil;
      if (linkedToUrl !== undefined) attributes.req_linked_to = linkedToUrl;

      const create = async (instances: IInstanceService, db: IDbModule) => {
        const guard = await assertAuthoredNamespace(db, namespace, 'requirement');
        if (!guard.ok) return guard;
        return instances.createInstance(namespace, 'requirement', attributes, { validateProfileValues: true });
      };

      if (failureModeNodeId === undefined) {
        return role === undefined
          ? create(instanceService, dbModule)
          : { ok: false, error: 'A requirement role needs a malfunction to link' };
      }
      const relationship = requirementsForRole(role).internal;
      return atomicWrite(async (instances, db) => {
        const fm = await assertConcept(instances, failureModeNodeId, 'malfunction');
        if (!fm.ok) return fm;
        if (fm.data.namespace !== namespace) {
          return { ok: false, error: 'An internal requirement must belong to the same analysis' };
        }
        const created = await create(instances, db);
        if (!created.ok) return created;

        const linked = role === 'riskReduction'
          ? await writeRiskReductionLink(instances, db, failureModeNodeId, created.data.node_id, 'internal')
          : await instances.createRelationship(failureModeNodeId, created.data.node_id, relationship);
        return linked.ok ? created : linked;
      });
    },

    async getRequirement(nodeId: number): Promise<Result<ConceptInstanceData>> {
      return assertConcept(instanceService, nodeId, 'requirement');
    },

    async getRequirements(namespace: string): Promise<Result<ConceptInstanceData[]>> {
      return instanceService.getInstances(namespace, 'requirement');
    },

    async linkRiskReductionRequirement(failureModeNodeId, requirementNodeId, source) {
      return atomicWrite((instances, db) => writeRiskReductionLink(instances, db, failureModeNodeId, requirementNodeId, source));
    },

    async unlinkRequirementFromFm(
      failureModeNodeId: number,
      requirementNodeId: number,
      role?: SafetyRequirementRole,
    ): Promise<Result<void>> {
      const relationship = requirementsForRole(role).internal;
      const rows = await dbModule.runQuery(
        `MATCH (ri:RIA_UNIV_RelationshipInstance)
         WHERE ri.source_node_id = $srcId AND ri.target_node_id = $tgtId AND ri.relationship = $relationship
         RETURN ri.edge_id AS edge_id`,
        { srcId: failureModeNodeId, tgtId: requirementNodeId, relationship },
      );
      if (rows.length === 0) {
        return {
          ok: false,
          error: `No ${relationship} edge found between ${failureModeNodeId} and ${requirementNodeId}`,
        };
      }
      return instanceService.deleteRelationship(Number(rows[0].edge_id));
    },

    // -----------------------------------------------------------------
    // Direct (cross-namespace) requirement linking
    // -----------------------------------------------------------------

    async linkDirectRequirementToFm(
      failureModeNodeId: number,
      requirementNodeId: number,
      role?: SafetyRequirementRole,
    ): Promise<Result<{ edge_id: number; policyWarnings?: string[] }>> {
      const relationship = requirementsForRole(role).external;
      if (role === 'riskReduction') {
        return atomicWrite((instances, db) => writeRiskReductionLink(instances, db, failureModeNodeId, requirementNodeId, 'external'));
      }
      const fmCheck = await assertConcept(instanceService, failureModeNodeId, 'malfunction');
      if (!fmCheck.ok) return fmCheck;

      const reqResult = await instanceService.getInstance(requirementNodeId);
      if (!reqResult.ok) return reqResult;

      return instanceService.createCrossNsRelationship(
        failureModeNodeId,
        requirementNodeId,
        relationship,
        await resolveAuthoredMetamodel(dbModule, fmCheck.data.namespace),
        fmCheck.data.namespace,
        reqResult.data.namespace,
      );
    },

    async unlinkDirectRequirementFromFm(
      failureModeNodeId: number,
      requirementNodeId: number,
      role?: SafetyRequirementRole,
    ): Promise<Result<void>> {
      const relationship = requirementsForRole(role).external;
      const rows = await dbModule.runQuery(
        `MATCH (cri:RIA_UNIV_CrossNSRelationshipInstance)
         WHERE cri.source_node_id = $srcId AND cri.target_node_id = $tgtId AND cri.relationship = $relationship
         RETURN cri.edge_id AS edge_id`,
        { srcId: failureModeNodeId, tgtId: requirementNodeId, relationship },
      );
      if (rows.length === 0) {
        return {
          ok: false,
          error: `No ${relationship} edge found between ${failureModeNodeId} and ${requirementNodeId}`,
        };
      }
      return instanceService.deleteCrossNsRelationship(Number(rows[0].edge_id));
    },

    async getDirectRequirementsForFm(
      failureModeNodeId: number,
      role?: SafetyRequirementRole,
    ): Promise<Result<ConceptInstanceData[]>> {
      const rows = await dbModule.runQuery(
        `MATCH (fm:RIA_UNIV_ConceptInstance)-[r:RIA_UNIV_CROSSNS_INSTANCE_REL]->(req:RIA_UNIV_ConceptInstance)
         WHERE fm.node_id = $nodeId AND r.relationship = $relationship
         ${namespaceRowOf('req', 'reqns')}
         RETURN req.node_id AS node_id, reqns.name AS namespace, req.concept AS concept,
                req.metamodel AS metamodel, req.attributes AS attributes`,
        { nodeId: failureModeNodeId, relationship: requirementsForRole(role).external },
      );
      return {
        ok: true,
        data: rows.map(row => ({
          node_id: Number(row.node_id),
          namespace: String(row.namespace),
          concept: String(row.concept),
          metamodel: String(row.metamodel),
          attributes: JSON.parse(String(row.attributes || '{}')),
        })),
      };
    },

    async listImportedRequirementSources(namespace) {
      const sources = await connectedRequirementSources(dbModule, namespace);
      return { ok: true, data: sources.map(source => source.name) };
    },

    async searchRequirementsAcrossNamespaces(
      query: string,
      namespace?: string,
      role?: SafetyRequirementRole,
      scope?: SafetyPayload<'safety.searchRequirementsAcrossNamespaces'>['scope'],
    ): Promise<Result<ConceptInstanceData[]>> {
      const lower = query.trim().toLowerCase();

      if (scope !== undefined) {
        if (!namespace) return { ok: true, data: [] };
        const linkableOnly = scope === 'connectedRequirements';
        const sources = linkableOnly
          ? await connectedRequirementSources(dbModule, namespace)
          : await listConnectedNeedsSources(dbModule, namespace);
        if (sources.length === 0) return { ok: true, data: [] };
        const namespaces = sources.map(source => String(source.engine));
        const conditions: string[] = [];
        if (linkableOnly) conditions.push('(req.concept IN $modelConcepts OR (req.concept STARTS WITH $needPrefix AND req.concept <> $documentConcept))');
        if (lower) conditions.push('toLower(req.attributes) CONTAINS $search');
        const rows = await dbModule.runQuery(
          `MATCH (req:RIA_UNIV_ConceptInstance ${namespaceSelector(namespaces)})
           ${conditions.length ? `WHERE ${conditions.join(' AND ')}` : ''}
           ${requirementSearchFields}
           ORDER BY namespace, node_id`,
          {
            ...(linkableOnly ? importedRequirementConcepts : {}),
            ...(lower ? { search: JSON.stringify(lower).slice(1, -1) } : {}),
          },
        );
        return { ok: true, data: matchingSearchResults(rows, lower, linkableOnly ? requirementIdsAndNames : discoveryFields) };
      }

      // Category-aware picker (plan WP23): candidates are the imported
      // elements whose UCM categories satisfy the analysis' policy for
      // `has_direct_requirements`; the immediate concept is not consulted.
      const metamodel = namespace ? await resolveAuthoredMetamodel(dbModule, namespace) : SAFETY_METAMODEL;
      const relationship = requirementsForRole(role).external;
      const resolved = await new EndpointPolicyResolver(dbModule).resolve(metamodel, relationship);
      const { policy } = role === 'riskReduction' && !resolved.declared
        ? endpointPolicyFromMetadata(composeRiskReductionProfile(metamodel).profile_metadata, relationship, metamodel)
        : resolved;
      const mode = categoryLinkPolicyModeFor(dbModule);
      const terms = [...new Set(policy.anyOf.flat())];
      // ucm:Element is held by every categorized element, so such a policy
      // reads every category row except Uncategorized.
      const anyCategory = terms.includes('ucm:Element');
      // Candidates come from user namespaces only; reserved generations and
      // Git update scratch namespaces are never offered.
      const directory = await loadSearchNamespaceDirectory(dbModule, namespace);
      const imported = new Set(directory.entries.filter(entry => entry.role === 'imported' && !entry.reserved).map(entry => entry.name));
      const linkRows = await dbModule.runQuery(
        `MATCH (l:RIA_UNIV_CategoryLink ${namespaceSelector(directory.userEngineNamespaces())})
         WHERE l.category_metamodel = $metamodel
           AND ${anyCategory ? "l.category <> 'ucm:Uncategorized'" : 'l.category IN $terms'}
         RETURN l.node_id AS id, l.category AS category`,
        anyCategory ? { metamodel: UCM_METAMODEL } : { metamodel: UCM_METAMODEL, terms },
      );
      const held = new Map<number, string[]>();
      for (const row of linkRows) {
        const id = Number(row.id);
        held.set(id, [...(held.get(id) ?? []), String(row.category)]);
      }
      const eligible = [...held].filter(([, categories]) => satisfiesImportedEndpointPolicy(policy, categories)).map(([id]) => id);

      const rows = eligible.length === 0 ? [] : await dbModule.runQuery(
        `MATCH (req:RIA_UNIV_ConceptInstance)
         WHERE req.node_id IN $ids${lower ? ' AND toLower(req.attributes) CONTAINS $search' : ''}
         ${requirementSearchFields}
         ORDER BY namespace, node_id`,
        lower ? { ids: eligible, search: lower } : { ids: eligible },
      );

      // Transitional (plan WP23 decision): imported namespaces without a UCM
      // categorization (imported before their importer shipped rules) keep
      // the former requirement concepts until they are re-imported, except in
      // `enforce` mode, where such links are refused anyway.
      if (mode !== 'enforce') {
        // The former search's scope (every non-reserved namespace), minus the
        // categorized ones, which the category query above already covers.
        const categorized = new Set((await dbModule.runQuery(
          'MATCH (s:RIA_UNIV_CategorizationSnapshot) RETURN s.namespace AS name',
        )).map(row => String(row.name)));
        const uncategorized = directory.entries
          .filter(entry => !entry.reserved && !categorized.has(entry.name))
          .map(entry => entry.engineNamespace);
        rows.push(...await dbModule.runQuery(
          `MATCH (req:RIA_UNIV_ConceptInstance ${namespaceSelector(uncategorized)})
           WHERE (req.concept IN ['RequirementUsage', 'RequirementDefinition']
              OR (req.concept STARTS WITH 'need_' AND req.concept <> 'need_document'))
             ${lower ? 'AND toLower(req.attributes) CONTAINS $search' : ''}
           ${requirementSearchFields}
           ORDER BY namespace, node_id`,
          lower ? { search: lower } : {},
        ));
      }

      const candidates = namespace !== undefined || role === 'riskReduction' ? rows.filter(row => imported.has(String(row.namespace))) : rows;
      return { ok: true, data: matchingSearchResults(candidates, lower) };
    },

    async updateRequirement(
      nodeId: number,
      updates: Record<string, unknown>,
    ): Promise<Result<void>> {
      const check = await assertConcept(instanceService, nodeId, 'requirement');
      if (!check.ok) return check;
      return instanceService.updateInstance(nodeId, updates, { validateProfileValues: true });
    },

    async deleteRequirement(nodeId: number): Promise<Result<void>> {
      const check = await assertConcept(instanceService, nodeId, 'requirement');
      if (!check.ok) return check;
      await cascadeDeleteReviewItems(nodeId);
      return instanceService.deleteInstance(nodeId);
    },

    // -----------------------------------------------------------------
    // Safety Note CRUD (Task 3.7)
    // -----------------------------------------------------------------
    async createSafetyNote(
      namespace: string,
      noteText: string,
      targetNodeId: number,
    ): Promise<Result<{ node_id: number; policyWarnings?: string[] }>> {
      return atomicWrite(async (instances, db) => {
        const guard = await assertAuthoredNamespace(db, namespace, 'safety_note');
        if (!guard.ok) return guard;
        const target = await attachmentTarget(instances, db, namespace, targetNodeId, 'has_notes');
        if (!target.ok) return target;
        const created = await instances.createInstance(namespace, 'safety_note', {
          uuid: crypto.randomUUID(), note_text: noteText,
        }, { validateProfileValues: true });
        if (!created.ok) return created;
        const linked = target.data.namespace === namespace
          ? await instances.createRelationship(targetNodeId, created.data.node_id, 'has_notes')
          : await instances.createCrossNsRelationship(
            targetNodeId, created.data.node_id, 'has_notes',
            await resolveAuthoredMetamodel(db, namespace), target.data.namespace, namespace,
          );
        if (!linked.ok) return linked;
        const policyWarnings = (linked.data as { policyWarnings?: string[] }).policyWarnings;
        return policyWarnings ? { ok: true, data: { node_id: created.data.node_id, policyWarnings } } : created;
      });
    },

    async getNoteParent(noteNodeId: number): Promise<Result<ConceptInstanceData | null>> {
      // Traverse has_notes edge backwards to find the parent element.
      const intraRows = await dbModule.runQuery(
        `MATCH (elem:RIA_UNIV_ConceptInstance)-[r:RIA_UNIV_INSTANCE_REL]->(note:RIA_UNIV_ConceptInstance)
         WHERE note.node_id = $noteNodeId AND r.relationship = 'has_notes'
         ${namespaceRowOf('elem', 'elemns')}
         RETURN elem.node_id AS node_id, elemns.name AS namespace, elem.concept AS concept,
                elem.metamodel AS metamodel, elem.attributes AS attributes`,
        { noteNodeId },
      );
      if (intraRows.length > 0) {
        const row = intraRows[0];
        return {
          ok: true,
          data: {
            node_id: Number(row.node_id),
            namespace: String(row.namespace),
            concept: String(row.concept),
            metamodel: String(row.metamodel),
            attributes: JSON.parse(String(row.attributes || '{}')),
          },
        };
      }
      const crossRows = await dbModule.runQuery(
        `MATCH (elem:RIA_UNIV_ConceptInstance)-[r:RIA_UNIV_CROSSNS_INSTANCE_REL]->(note:RIA_UNIV_ConceptInstance)
         WHERE note.node_id = $noteNodeId AND r.relationship = 'has_notes'
         ${namespaceRowOf('elem', 'elemns')}
         RETURN elem.node_id AS node_id, elemns.name AS namespace, elem.concept AS concept,
                elem.metamodel AS metamodel, elem.attributes AS attributes`,
        { noteNodeId },
      );
      if (crossRows.length > 0) {
        const row = crossRows[0];
        return {
          ok: true,
          data: {
            node_id: Number(row.node_id),
            namespace: String(row.namespace),
            concept: String(row.concept),
            metamodel: String(row.metamodel),
            attributes: JSON.parse(String(row.attributes || '{}')),
          },
        };
      }
      return { ok: true, data: null };
    },

    async getSafetyNote(nodeId: number): Promise<Result<ConceptInstanceData>> {
      return assertConcept(instanceService, nodeId, 'safety_note');
    },

    async getSafetyNotes(namespace: string): Promise<Result<ConceptInstanceData[]>> {
      return instanceService.getInstances(namespace, 'safety_note');
    },

    async updateSafetyNote(
      nodeId: number,
      updates: Record<string, unknown>,
    ): Promise<Result<void>> {
      const check = await assertConcept(instanceService, nodeId, 'safety_note');
      if (!check.ok) return check;
      return instanceService.updateInstance(nodeId, updates, { validateProfileValues: true });
    },

    async deleteSafetyNote(nodeId: number): Promise<Result<void>> {
      const check = await assertConcept(instanceService, nodeId, 'safety_note');
      if (!check.ok) return check;
      await cascadeDeleteReviewItems(nodeId);
      return instanceService.deleteInstance(nodeId);
    },

    // -----------------------------------------------------------------
    // Review Item CRUD (Task 4.1)
    // -----------------------------------------------------------------
    async createReviewItem(
      namespace: string,
      reviewerComment: string,
      reviewedElementId: number,
      name?: string,
    ): Promise<Result<{ node_id: number }>> {
      const guard = await assertAuthoredNamespace(dbModule, namespace, 'review_item');
      if (!guard.ok) return guard;

      // Verify reviewed element exists
      const elemResult = await instanceService.getInstance(reviewedElementId);
      if (!elemResult.ok) {
        return {
          ok: false,
          error: `Reviewed element with node_id ${reviewedElementId} not found in namespace`,
        };
      }

      // Auto-generate name from reviewed element if not provided
      const reviewName = name ?? `Review: ${String(elemResult.data.attributes.has_name ?? elemResult.data.attributes.req_name ?? '')}`;

      // Store the stable UUID of the reviewed element, not its ephemeral node_id.
      // node_ids are reassigned on every re-import; the UUID is stable across
      // persistor store/load cycles and is the correct durable reference.
      const reviewedElementUuid = String(elemResult.data.attributes.uuid ?? '');
      if (!reviewedElementUuid) {
        return {
          ok: false,
          error: `Reviewed element with node_id ${reviewedElementId} has no uuid — cannot create review item`,
        };
      }

      const attributes: Record<string, unknown> = {
        uuid: crypto.randomUUID(),
        has_name: reviewName,
        reviewer_comment: reviewerComment,
        review_status: 'open',
        author_comment: '',
        reviewed_element_id: reviewedElementUuid,
        reviewed_content_hash: '',
      };

      const createResult = await instanceService.createInstance(
        namespace,
        'review_item',
        attributes, { validateProfileValues: true },
      );
      if (!createResult.ok) return createResult;

      // Create has_review relationship: reviewed element → review_item
      const relResult = await instanceService.createRelationship(
        reviewedElementId,
        createResult.data.node_id,
        'has_review',
      );
      if (!relResult.ok) return relResult;

      return createResult;
    },

    async getReviewItem(nodeId: number): Promise<Result<ReviewItemData>> {
      const check = await assertConcept(instanceService, nodeId, 'review_item');
      if (!check.ok) return check;

      const suspect = await computeSuspect(check.data);
      return {
        ok: true,
        data: { ...check.data, suspect },
      };
    },

    async getReviewItems(
      reviewedElementNodeId: number,
    ): Promise<Result<ReviewItemData[]>> {
      // Resolve review_items via RelationshipInstance, then fetch by id.
      const riIds = await forwardTargetIds(reviewedElementNodeId, 'has_review');
      const rows = await fetchNodesByIds(riIds, 'review_item');

      const items: ReviewItemData[] = [];
      for (const data of rows) {
        const suspect = await computeSuspect(data);
        items.push({ ...data, suspect });
      }
      return { ok: true, data: items };
    },

    async getAllReviewItems(namespace: string): Promise<Result<ConceptInstanceData[]>> {
      return instanceService.getInstances(namespace, 'review_item');
    },

    async updateReviewItem(
      nodeId: number,
      updates: Record<string, unknown>,
    ): Promise<Result<void>> {
      const check = await assertConcept(instanceService, nodeId, 'review_item');
      if (!check.ok) return check;

      const merged = { ...check.data.attributes, ...updates };

      // Determine whether this update should write or clear the content hash.
      //
      // Hash is WRITTEN when:
      //   - The reviewer sets a verdict (OK / NOK / OK_with_comment) — records
      //     what was reviewed at the moment the verdict was given.
      //   - The author sets author_status to 'resolved' — records what the
      //     element looked like when the author acknowledged the finding.
      //
      // Hash is CLEARED when the author reopens the review (open / in_analysis),
      // meaning the previous verdict snapshot is no longer valid.
      //
      // Note: the legacy `review_status` field is not used for this decision —
      // the UI drives the workflow via `reviewer_verdict` and `author_status`.

      const verdictChanged = 'reviewer_verdict' in updates;
      const newVerdict = String(merged.reviewer_verdict ?? '');
      const authorStatusChanged = 'author_status' in updates;
      const newAuthorStatus = String(merged.author_status ?? '');

      const shouldWriteHash =
        (verdictChanged && newVerdict.length > 0) ||
        (authorStatusChanged && newAuthorStatus === 'resolved');

      const shouldClearHash =
        authorStatusChanged &&
        (newAuthorStatus === 'open' || newAuthorStatus === 'in_analysis');

      if (shouldWriteHash) {
        const elementUuid = String(merged.reviewed_element_id ?? '');
        const elemResult = await instanceService.getInstanceByUuid(elementUuid);
        if (elemResult.ok) {
          updates.reviewed_content_hash = computeContentHash(elemResult.data.attributes);
        }
      } else if (shouldClearHash) {
        updates.reviewed_content_hash = '';
      }

      return instanceService.updateInstance(nodeId, updates, { validateProfileValues: true });
    },

    async deleteReviewItem(nodeId: number): Promise<Result<void>> {
      const check = await assertConcept(instanceService, nodeId, 'review_item');
      if (!check.ok) return check;
      return instanceService.deleteInstance(nodeId);
    },

    async isReviewSuspect(
      reviewItemNodeId: number,
    ): Promise<Result<{ suspect: boolean }>> {
      const check = await assertConcept(instanceService, reviewItemNodeId, 'review_item');
      if (!check.ok) return check;

      const suspect = await computeSuspect(check.data);
      return { ok: true, data: { suspect } };
    },

    // -----------------------------------------------------------------
    // Bulk Review Operations (Task 4.2)
    // -----------------------------------------------------------------
    async createBulkReview(
      namespace: string,
      elementNodeIds: number[],
      reviewerComment: string,
      name?: string,
    ): Promise<Result<{ elementNodeId: number; reviewItemNodeId: number }[]>> {
      // Validate all elements exist upfront
      const invalidIds: number[] = [];
      for (const elemId of elementNodeIds) {
        const result = await instanceService.getInstance(elemId);
        if (!result.ok) invalidIds.push(elemId);
      }
      if (invalidIds.length > 0) {
        return { ok: false, error: `Invalid element node_ids: ${invalidIds.join(', ')}` };
      }

      // Create one review_item per element
      const results: { elementNodeId: number; reviewItemNodeId: number }[] = [];
      for (const elemId of elementNodeIds) {
        const createResult = await this.createReviewItem(namespace, reviewerComment, elemId, name);
        if (!createResult.ok) return createResult;
        results.push({ elementNodeId: elemId, reviewItemNodeId: createResult.data.node_id });
      }

      return { ok: true, data: results };
    },

    async bulkResolveReviews(
      reviewItemNodeIds: number[],
      authorComment?: string,
    ): Promise<Result<{ resolvedCount: number }>> {
      // Validate all are review_items upfront
      const invalidIds: number[] = [];
      for (const riId of reviewItemNodeIds) {
        const check = await assertConcept(instanceService, riId, 'review_item');
        if (!check.ok) invalidIds.push(riId);
      }
      if (invalidIds.length > 0) {
        return { ok: false, error: `Invalid review_item node_ids: ${invalidIds.join(', ')}` };
      }

      // Resolve each
      let resolvedCount = 0;
      for (const riId of reviewItemNodeIds) {
        const updates: Record<string, unknown> = {
          review_status: 'resolved',
          author_comment: authorComment ?? '',
        };
        const result = await this.updateReviewItem(riId, updates);
        if (result.ok) resolvedCount++;
      }

      return { ok: true, data: { resolvedCount } };
    },

    // -----------------------------------------------------------------
    // Tag CRUD (Task 2.2)
    // -----------------------------------------------------------------
    async createTag(
      params: CreateTagParams,
    ): Promise<Result<{ node_id: number }>> {
      return atomicWrite(async (instances, db) => {
        const guard = await assertAuthoredNamespace(db, params.namespace, 'tag');
        if (!guard.ok) return guard;
        const target = params.targetNodeId !== undefined
          ? await attachmentTarget(instances, db, params.namespace, params.targetNodeId, 'has_tag')
          : undefined;
        if (target && !target.ok) return target;
        const attributes: Record<string, unknown> = { uuid: crypto.randomUUID(), has_name: params.name };
        if (params.description !== undefined) attributes.tag_description = params.description;
        if (params.color !== undefined) attributes.tag_color = params.color;
        const created = await instances.createInstance(params.namespace, 'tag', attributes, { validateProfileValues: true });
        if (!created.ok) return created;
        if (target?.ok) {
          const linked = target.data.namespace === params.namespace
            ? await instances.createRelationship(target.data.node_id, created.data.node_id, 'has_tag')
            : await instances.createCrossNsRelationship(
              target.data.node_id, created.data.node_id, 'has_tag',
              await resolveAuthoredMetamodel(db, params.namespace), target.data.namespace, params.namespace,
            );
          if (!linked.ok) return linked;
        }
        return created;
      });
    },

    async getTag(nodeId: number): Promise<Result<ConceptInstanceData>> {
      return assertConcept(instanceService, nodeId, 'tag');
    },

    async getAllTags(namespace: string): Promise<Result<ConceptInstanceData[]>> {
      return instanceService.getInstances(namespace, 'tag');
    },

    async updateTag(
      nodeId: number,
      updates: Record<string, unknown>,
    ): Promise<Result<void>> {
      const check = await assertConcept(instanceService, nodeId, 'tag');
      if (!check.ok) return check;
      return instanceService.updateInstance(nodeId, updates, { validateProfileValues: true });
    },

    async deleteTag(nodeId: number): Promise<Result<void>> {
      const check = await assertConcept(instanceService, nodeId, 'tag');
      if (!check.ok) return check;

      // 1. Query and delete all intra-NS has_tag edges (elements → this tag)
      const intraRows = await dbModule.runQuery(
        `MATCH (ri:RIA_UNIV_RelationshipInstance)
         WHERE ri.target_node_id = $nodeId AND ri.relationship = 'has_tag'
         RETURN ri.edge_id AS edge_id`,
        { nodeId },
      );
      for (const row of intraRows) {
        await instanceService.deleteRelationship(Number(row.edge_id));
      }

      // 2. Query and delete all cross-NS has_tag edges (imported elements → this tag)
      const crossRows = await dbModule.runQuery(
        `MATCH (cri:RIA_UNIV_CrossNSRelationshipInstance)
         WHERE cri.target_node_id = $nodeId AND cri.relationship = 'has_tag'
         RETURN cri.edge_id AS edge_id`,
        { nodeId },
      );
      for (const row of crossRows) {
        await instanceService.deleteCrossNsRelationship(Number(row.edge_id));
      }

      // 3. Cascade delete review items attached to the tag
      await cascadeDeleteReviewItems(nodeId);

      // 4. Delete the tag node itself
      return instanceService.deleteInstance(nodeId);
    },

    // -----------------------------------------------------------------
    // Intra-namespace tag linking (Task 2.4)
    // -----------------------------------------------------------------
    async linkTag(
      elementNodeId: number,
      tagNodeId: number,
    ): Promise<Result<{ edge_id: number }>> {
      return atomicWrite(async (instances, db) => {
        // 1. Validate element exists
        const elemResult = await instances.getInstance(elementNodeId);
        if (!elemResult.ok) return elemResult;

        // 2. Validate tag exists and is a 'tag' concept
        const tagCheck = await assertConcept(instances, tagNodeId, 'tag');
        if (!tagCheck.ok) return tagCheck;

        // 3. Validate both are in the same namespace
        if (elemResult.data.namespace !== tagCheck.data.namespace) {
          return {
            ok: false,
            error: 'Source and target instances must be in the same namespace',
          };
        }

        // 4. Check for duplicate has_tag edge
        const dupRows = await db.runQuery(
          `MATCH (ri:RIA_UNIV_RelationshipInstance)
           WHERE ri.source_node_id = $srcId AND ri.target_node_id = $tgtId AND ri.relationship = 'has_tag'
           RETURN ri.edge_id AS edge_id`,
          { srcId: elementNodeId, tgtId: tagNodeId },
        );
        if (dupRows.length > 0) {
          return {
            ok: false,
            error: 'Tag link already exists',
          };
        }

        // 5. Create the has_tag relationship
        return instances.createRelationship(elementNodeId, tagNodeId, 'has_tag');
      });
    },

    async unlinkTag(
      elementNodeId: number,
      tagNodeId: number,
    ): Promise<Result<void>> {
      const rows = await dbModule.runQuery(
        `MATCH (ri:RIA_UNIV_RelationshipInstance)
         WHERE ri.source_node_id = $srcId AND ri.target_node_id = $tgtId AND ri.relationship = 'has_tag'
         RETURN ri.edge_id AS edge_id`,
        { srcId: elementNodeId, tgtId: tagNodeId },
      );
      if (rows.length === 0) {
        return {
          ok: false,
          error: `No has_tag edge found between ${elementNodeId} and ${tagNodeId}`,
        };
      }
      return instanceService.deleteRelationship(Number(rows[0].edge_id));
    },

    async getTagsForElement(
      elementNodeId: number,
    ): Promise<Result<ConceptInstanceData[]>> {
      // Resolve linked tags via RelationshipInstance, then fetch by id.
      const tagIds = await forwardTargetIds(elementNodeId, 'has_tag');
      const tags = await fetchNodesByIds(tagIds, 'tag');
      return { ok: true, data: tags };
    },

    async getElementsForTag(
      tagNodeId: number,
    ): Promise<Result<ConceptInstanceData[]>> {
      // Intra-NS: elements that link to this tag within the same namespace
      const intraRows = await dbModule.runQuery(
        `MATCH (elem:RIA_UNIV_ConceptInstance)-[r:RIA_UNIV_INSTANCE_REL]->(tag:RIA_UNIV_ConceptInstance)
         WHERE tag.node_id = $nodeId AND r.relationship = 'has_tag'
         ${namespaceRowOf('elem', 'elemns')}
         RETURN elem.node_id AS node_id, elemns.name AS namespace, elem.concept AS concept,
                elem.metamodel AS metamodel, elem.attributes AS attributes`,
        { nodeId: tagNodeId },
      );

      // Cross-NS: imported elements that point to this tag (imported element → tag)
      const crossRows = await dbModule.runQuery(
        `MATCH (elem:RIA_UNIV_ConceptInstance)-[r:RIA_UNIV_CROSSNS_INSTANCE_REL]->(tag:RIA_UNIV_ConceptInstance)
         WHERE tag.node_id = $nodeId AND r.relationship = 'has_tag'
         ${namespaceRowOf('elem', 'elemns')}
         RETURN elem.node_id AS node_id, elemns.name AS namespace, elem.concept AS concept,
                elem.metamodel AS metamodel, elem.attributes AS attributes`,
        { nodeId: tagNodeId },
      );

      const allRows = [...intraRows, ...crossRows];
      const elements: ConceptInstanceData[] = allRows.map((row) => ({
        node_id: Number(row.node_id),
        namespace: String(row.namespace),
        concept: String(row.concept),
        metamodel: String(row.metamodel),
        attributes: JSON.parse(String(row.attributes || '{}')),
      }));
      return { ok: true, data: elements };
    },

    // -----------------------------------------------------------------
    // Cross-namespace tag linking (Task 2.5)
    // -----------------------------------------------------------------
    async linkTagCrossNs(
      tagNodeId: number,
      importedElementNodeId: number,
    ): Promise<Result<{ edge_id: number }>> {
      return atomicWrite(async (instances, db) => {
        // 1. Validate tag exists and is a 'tag' concept
        const tagCheck = await assertConcept(instances, tagNodeId, 'tag');
        if (!tagCheck.ok) return tagCheck;

        // 2. Validate imported element exists
        const tgtResult = await instances.getInstance(importedElementNodeId);
        if (!tgtResult.ok) return tgtResult;

        // 3. Validate they are in different namespaces
        if (tagCheck.data.namespace === tgtResult.data.namespace) {
          return {
            ok: false,
            error: 'Tag and target must be in different namespaces for cross-namespace linking',
          };
        }

        // 4. Create cross-NS relationship: imported element → tag
        return instances.createCrossNsRelationship(
          importedElementNodeId,
          tagNodeId,
          'has_tag',
          await resolveAuthoredMetamodel(db, tagCheck.data.namespace),
          tgtResult.data.namespace,
          tagCheck.data.namespace,
        );
      });
    },

    async unlinkTagCrossNs(
      tagNodeId: number,
      importedElementNodeId: number,
    ): Promise<Result<void>> {
      const rows = await dbModule.runQuery(
        `MATCH (cri:RIA_UNIV_CrossNSRelationshipInstance)
         WHERE cri.source_node_id = $srcId AND cri.target_node_id = $tgtId AND cri.relationship = 'has_tag'
         RETURN cri.edge_id AS edge_id`,
        { srcId: importedElementNodeId, tgtId: tagNodeId },
      );
      if (rows.length === 0) {
        return {
          ok: false,
          error: `No cross-namespace has_tag edge found between ${importedElementNodeId} and ${tagNodeId}`,
        };
      }
      return instanceService.deleteCrossNsRelationship(Number(rows[0].edge_id));
    },

    async getTagsForImportedElement(
      importedElementNodeId: number,
    ): Promise<Result<ConceptInstanceData[]>> {
      const rows = await dbModule.runQuery(
        `MATCH (tgt:RIA_UNIV_ConceptInstance)-[r:RIA_UNIV_CROSSNS_INSTANCE_REL]->(tag:RIA_UNIV_ConceptInstance)
         WHERE tgt.node_id = $nodeId AND r.relationship = 'has_tag' AND tag.concept = 'tag'
         ${namespaceRowOf('tag', 'tagns')}
         RETURN tag.node_id AS node_id, tagns.name AS namespace, tag.concept AS concept,
                tag.metamodel AS metamodel, tag.attributes AS attributes`,
        { nodeId: importedElementNodeId },
      );
      const tags: ConceptInstanceData[] = rows.map((row) => ({
        node_id: Number(row.node_id),
        namespace: String(row.namespace),
        concept: String(row.concept),
        metamodel: String(row.metamodel),
        attributes: JSON.parse(String(row.attributes || '{}')),
      }));
      return { ok: true, data: tags };
    },

    // -----------------------------------------------------------------
    // Delete with Domain Semantics (Task 4.3)
    // -----------------------------------------------------------------
    async previewDeleteImpact(
      nodeId: number,
    ): Promise<Result<DeleteImpactPreview>> {
      const elemResult = await instanceService.getInstance(nodeId);
      if (!elemResult.ok) return elemResult;

      const concept = elemResult.data.concept;
      const attrs = elemResult.data.attributes;
      const elemName = String(attrs.has_name ?? attrs.req_name ?? '');

      const preview: DeleteImpactPreview = {
        element: { node_id: nodeId, concept, name: elemName },
        ownedChildren: [],
        reviewItems: [],
        relationships: [],
        totalElements: 1,
        totalRelationships: 0,
      };

      // Review items on this element
      const riIds = await queryReviewItemIds(nodeId);
      for (const riId of riIds) {
        const riResult = await instanceService.getInstance(riId);
        if (riResult.ok) {
          const riName = String(riResult.data.attributes.has_name ?? '');
          preview.reviewItems.push({ node_id: riId, name: riName });
        }
      }

      if (concept === 'malfunction') {
        // Owned risk_ratings — resolve via RelationshipInstance, fetch by id.
        const rrIds = await forwardTargetIds(nodeId, 'has_risk_rating');
        const ownedRiskRatings = await fetchNodesByIds(rrIds, 'risk_rating');
        for (const rr of ownedRiskRatings) {
          const rrId = rr.node_id;
          const rrName = String(rr.attributes.has_name ?? '');
          preview.ownedChildren.push({ node_id: rrId, concept: 'risk_rating', name: rrName });

          // Review items on the risk_rating
          const rrRiIds = await queryReviewItemIds(rrId);
          for (const rrRiId of rrRiIds) {
            const rrRiResult = await instanceService.getInstance(rrRiId);
            if (rrRiResult.ok) {
              preview.reviewItems.push({
                node_id: rrRiId,
                name: String(rrRiResult.data.attributes.has_name ?? ''),
              });
            }
          }
        }

        // occurs_at cross-NS edges
        const oaRows = await dbModule.runQuery(
          `MATCH (fm:RIA_UNIV_ConceptInstance)-[r:RIA_UNIV_CROSSNS_INSTANCE_REL]->(tgt:RIA_UNIV_ConceptInstance)
           WHERE fm.node_id = $nodeId AND r.relationship = 'occurs_at'
           RETURN r.edge_instance_id AS edge_id`,
          { nodeId },
        );
        for (const row of oaRows) {
          preview.relationships.push({
            edge_id: Number(row.edge_id),
            relationship: 'occurs_at',
            type: 'cross',
          });
        }

        // has_safety_tasks edges from malfunctions to reusable safety_tasks.
        // Resolve edge_ids via RelationshipInstance (the edge_id equals the
        // INSTANCE_REL edge_instance_id).
        const ltEdgeIds = await forwardEdgeIds(nodeId, 'has_safety_tasks');
        for (const edgeId of ltEdgeIds) {
          preview.relationships.push({
            edge_id: edgeId,
            relationship: 'has_safety_tasks',
            type: 'intra',
          });
        }
      } else if (concept === 'risk_rating') {
        // has_risk_rating edge to parent
        const hrRows = await dbModule.runQuery(
          `MATCH (fm:RIA_UNIV_ConceptInstance)-[r:RIA_UNIV_INSTANCE_REL]->(rr:RIA_UNIV_ConceptInstance)
           WHERE rr.node_id = $nodeId AND r.relationship = 'has_risk_rating'
           RETURN r.edge_instance_id AS edge_id`,
          { nodeId },
        );
        for (const row of hrRows) {
          preview.relationships.push({
            edge_id: Number(row.edge_id),
            relationship: 'has_risk_rating',
            type: 'intra',
          });
        }
      } else if (concept === 'safety_task') {
        // has_safety_tasks edges from all referencing malfunctions
        const ltRows = await dbModule.runQuery(
          `MATCH (fm:RIA_UNIV_ConceptInstance)-[r:RIA_UNIV_INSTANCE_REL]->(st:RIA_UNIV_ConceptInstance)
           WHERE st.node_id = $nodeId AND r.relationship = 'has_safety_tasks'
           RETURN r.edge_instance_id AS edge_id, fm.node_id AS fm_id, fm.attributes AS attributes
           ORDER BY fm.node_id`,
          { nodeId },
        );
        for (const row of ltRows) {
          const attributes = JSON.parse(String(row.attributes || '{}'));
          preview.relationships.push({
            edge_id: Number(row.edge_id),
            relationship: 'has_safety_tasks',
            type: 'intra',
            linkedMalfunctionName: String(attributes.has_name ?? '').trim() || `Malfunction ${row.fm_id}`,
          });
        }
      } else if (concept === 'requirement') {
        const rows = await dbModule.runQuery(
          `MATCH (:RIA_UNIV_ConceptInstance)-[r:RIA_UNIV_INSTANCE_REL]->(req:RIA_UNIV_ConceptInstance)
           WHERE req.node_id = $nodeId AND r.relationship IN $relationships
           RETURN r.edge_instance_id AS edge_id, r.relationship AS relationship`,
          { nodeId, relationships: Object.values(requirementRelationships).map(group => group.internal) },
        );
        for (const row of rows) {
          preview.relationships.push({
            edge_id: Number(row.edge_id),
            relationship: String(row.relationship),
            type: 'intra',
          });
        }
      } else if (concept === 'review_item') {
        // has_review edge
        const hrRows = await dbModule.runQuery(
          `MATCH (elem:RIA_UNIV_ConceptInstance)-[r:RIA_UNIV_INSTANCE_REL]->(ri:RIA_UNIV_ConceptInstance)
           WHERE ri.node_id = $nodeId AND r.relationship = 'has_review'
           RETURN r.edge_instance_id AS edge_id`,
          { nodeId },
        );
        for (const row of hrRows) {
          preview.relationships.push({
            edge_id: Number(row.edge_id),
            relationship: 'has_review',
            type: 'intra',
          });
        }
      } else if (concept === 'tag') {
        // Intra-NS has_tag edges (elements → this tag)
        const intraRows = await dbModule.runQuery(
          `MATCH (elem:RIA_UNIV_ConceptInstance)-[r:RIA_UNIV_INSTANCE_REL]->(tag:RIA_UNIV_ConceptInstance)
           WHERE tag.node_id = $nodeId AND r.relationship = 'has_tag'
           RETURN r.edge_instance_id AS edge_id`,
          { nodeId },
        );
        for (const row of intraRows) {
          preview.relationships.push({
            edge_id: Number(row.edge_id),
            relationship: 'has_tag',
            type: 'intra',
          });
        }

        // Cross-NS has_tag edges (imported elements → this tag)
        const crossRows = await dbModule.runQuery(
          `MATCH (tgt:RIA_UNIV_ConceptInstance)-[r:RIA_UNIV_CROSSNS_INSTANCE_REL]->(tag:RIA_UNIV_ConceptInstance)
           WHERE tag.node_id = $nodeId AND r.relationship = 'has_tag'
           RETURN r.edge_instance_id AS edge_id`,
          { nodeId },
        );
        for (const row of crossRows) {
          preview.relationships.push({
            edge_id: Number(row.edge_id),
            relationship: 'has_tag',
            type: 'cross',
          });
        }
      }
      // safety_note: only review_items (already collected above)

      preview.totalElements = 1 + preview.ownedChildren.length + preview.reviewItems.length;
      preview.totalRelationships = preview.relationships.length;

      return { ok: true, data: preview };
    },
  };
}
