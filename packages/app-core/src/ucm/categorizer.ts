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
/** Trusted core materialization. Rule data supplies values, never database syntax. */
import { createHash } from 'node:crypto';
import type { CategoryQueryScope } from '../persistor/category-links.js';
import { canonicalJson, canonicalMetamodelDescriptor, schemaDescriptorDigest } from '../importers/schema-identity.js';
import type { LinkMLSchema } from '../importers/import-write-service.js';
import { compileUcmRules, validateUcmRuleSet, type UcmCompiledRules } from './rule-engine.js';
import { parseUcmRuleSet, ruleDigest, type UcmRuleOverlay, type UcmRuleSet } from './rules.js';
import { compareRelationshipSignatures, parseCategorizationRuleSnapshot, schemaFromRuleSnapshot, type CategorizationRuleSnapshot, type UcmRelationshipSignature } from './rule-snapshot-format.js';
import { UCM_METAMODEL, UCM_VERSION } from './vocabulary.js';
import { findEngineNamespace, inNamespace } from '../namespaces/engine-namespaces.js';

export type { UcmRelationshipSignature } from './rule-snapshot-format.js';

type Row = Record<string, unknown>;
const WRITE_CHUNK = 2000;
function attributes(value: unknown): Row {
  const parsed: unknown = typeof value === 'string' ? JSON.parse(value) : value;
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('Categorization requires an attribute object.');
  return parsed as Row;
}
function stablePath(attrs: Row): string {
  if (!Object.hasOwn(attrs, 'stable_path') || typeof attrs.stable_path !== 'string' || !attrs.stable_path) throw new Error('Categorization requires a stable_path on every imported concept.');
  return attrs.stable_path;
}
/** Bounded UNWIND batches of one statement; cancellation is checked between batches. */
function chunkedWriter(runner: CategoryQueryScope, signal?: AbortSignal) {
  let statement = '';
  let rows: Row[] = [];
  const flush = async () => {
    if (!rows.length) return;
    signal?.throwIfAborted();
    const batch = rows; rows = [];
    await runner.runQuery(statement, { rows: batch });
  };
  return {
    flush,
    async add(next: string, row: Row) {
      if (next !== statement) { await flush(); statement = next; }
      rows.push(row);
      if (rows.length >= WRITE_CHUNK) await flush();
    },
  };
}

/** Order-independent multiset digest; bounded memory and invariant under numeric ID reassignment. */
class MaterializationDigest {
  private sum = 0n;
  private count = 0;
  add(kind: 'node' | 'signature', input: Row): void {
    const { namespace: _namespace, node_id: _node, link_id: _link, ...row } = input;
    if (typeof row.normalized_attributes === 'string') row.normalized_attributes = JSON.parse(row.normalized_attributes);
    const hash = createHash('sha256').update(canonicalJson({ kind, ...row })).digest('hex');
    this.sum = (this.sum + BigInt('0x' + hash)) % (1n << 256n);
    this.count++;
  }
  finish(): string { return ruleDigest({ encoding: 'ria-ucm-materialization/2', count: this.count, sum: this.sum.toString(16).padStart(64, '0') }); }
}

/**
 * Digest of a generation's UCM categories: the element rows (other category metamodels are
 * ignored) and the relationship signatures. Relationship rules match only the relationship,
 * containment and endpoint concepts, so a signature determines its categories; they are
 * stored once per signature rather than per relationship (RIA-GAP-138).
 */
export function computeMaterializationDigest(nodes: readonly Row[], signatures: readonly UcmRelationshipSignature[]): string {
  const digest = new MaterializationDigest();
  for (const row of nodes) {
    if (row.category_metamodel !== UCM_METAMODEL) continue;
    const { stable_path, category_metamodel, category, normalized_attributes } = row;
    digest.add('node', { stable_path, category_metamodel, category, normalized_attributes });
  }
  for (const { relationship, sourceConcept, targetConcept, count, categories } of signatures) {
    digest.add('signature', { relationship, sourceConcept, targetConcept, count, categories: [...categories].sort() });
  }
  return digest.finish();
}

/**
 * The inline selector of `namespace`'s content (docs/knowledge/persistence/native-namespaces.md).
 * A namespace without a row has no content, which `IN GLOBAL` matches (content never lives in GLOBAL).
 */
async function contentSelector(runner: CategoryQueryScope, namespace: string): Promise<{ engine: string | null; sel: string }> {
  const engine = await findEngineNamespace(runner, namespace);
  return { engine, sel: engine === null ? 'IN GLOBAL' : inNamespace(engine) };
}

type SignatureCount = Omit<UcmRelationshipSignature, 'categories'>;
/** Where relationship signatures are counted from. */
export type SignatureSource = 'edges' | 'instances';

/**
 * Relationship counts from the `RelationshipInstance` rows, joined to their endpoint
 * concepts in memory. The load-time verification uses this: inside the load
 * transaction, RiaGraph 0.43.0 does not return every `INSTANCE_REL` edge the
 * transaction created for a large namespace, while node-table scans are complete
 * (RIA-GAP-183). Instance rows with an endpoint outside the
 * namespace are not categorized, as for the edge aggregate.
 */
async function signatureCountsFromInstances(runner: CategoryQueryScope, namespace: string): Promise<SignatureCount[]> {
  const { sel } = await contentSelector(runner, namespace);
  const conceptOf = new Map<number, string>();
  for (const row of await runner.runQuery(`MATCH (c:RIA_UNIV_ConceptInstance ${sel}) RETURN c.node_id AS node_id, c.concept AS concept`)) {
    conceptOf.set(Number(row.node_id), String(row.concept));
  }
  const counts = new Map<string, SignatureCount>();
  for (const row of await runner.runQuery(`MATCH (r:RIA_UNIV_RelationshipInstance ${sel}) RETURN r.relationship AS relationship, r.source_node_id AS source, r.target_node_id AS target`)) {
    const sourceConcept = conceptOf.get(Number(row.source));
    const targetConcept = conceptOf.get(Number(row.target));
    if (sourceConcept === undefined || targetConcept === undefined) continue;
    const relationship = String(row.relationship);
    const key = JSON.stringify([relationship, sourceConcept, targetConcept]);
    const entry = counts.get(key);
    if (entry) entry.count += 1;
    else counts.set(key, { relationship, sourceConcept, targetConcept, count: 1 });
  }
  return [...counts.values()];
}

async function countSignatures(runner: CategoryQueryScope, namespace: string, source: SignatureSource): Promise<SignatureCount[]> {
  return source === 'instances' ? signatureCountsFromInstances(runner, namespace) : signatureCounts(runner, namespace);
}

/** Relationship counts per (relationship, source concept, target concept): one aggregate over the instance edges. */
async function signatureCounts(runner: CategoryQueryScope, namespace: string): Promise<SignatureCount[]> {
  // Every RelationshipInstance has its INSTANCE_REL edge (import and load create both); this
  // traverses graph edges instead of joining on property equality. Instance relationships are
  // intra-namespace; one with an endpoint elsewhere is not categorized.
  const { sel } = await contentSelector(runner, namespace);
  const rows = await runner.runQuery(`MATCH (s:RIA_UNIV_ConceptInstance ${sel})-[e:RIA_UNIV_INSTANCE_REL]->(t:RIA_UNIV_ConceptInstance ${sel}) RETURN e.relationship AS relationship, s.concept AS source, t.concept AS target, count(*) AS count`);
  return rows.map(row => ({ relationship: String(row.relationship), sourceConcept: String(row.source), targetConcept: String(row.target), count: Number(row.count) }));
}

/** Sorted signatures with their categories; an uncategorized signature has none. */
export function evaluateRelationshipSignatures(program: Pick<UcmCompiledRules, 'relationship'>, counts: ReadonlyArray<Omit<UcmRelationshipSignature, 'categories'>>): UcmRelationshipSignature[] {
  return counts.map(item => ({ ...item, categories: program.relationship(item.relationship, item.sourceConcept, item.targetConcept).categories }))
    .sort(compareRelationshipSignatures);
}

/** Relationship count per UCM relationship category in a generation, from its snapshot. */
export function relationshipCategoryCounts(snapshot: Pick<CategorizationRuleSnapshot, 'relationshipSignatures'>): Map<string, number> {
  const counts = new Map<string, number>();
  for (const signature of snapshot.relationshipSignatures) for (const category of signature.categories) counts.set(category, (counts.get(category) ?? 0) + signature.count);
  return counts;
}

export interface CategorizationSnapshotInputs {
  importerId: string; importerVersion: string; metamodelVersion: number; schemaId: string; generationId: string;
  importerRuleDigest?: string; overlayDigest?: string | null;
  importerRules?: UcmRuleSet; overlay?: UcmRuleOverlay | null;
  declaredSchemas?: CategorizationRuleSnapshot['declaredSchemas'];
}
export function createCategorizationRuleSnapshot(schema: LinkMLSchema, effectiveRules: UcmRuleSet, input: CategorizationSnapshotInputs, materializationDigest: string, relationshipSignatures: readonly UcmRelationshipSignature[]): CategorizationRuleSnapshot {
  return parseCategorizationRuleSnapshot({
    format: 'ria-ucm-rules/1', importerId: input.importerId, importerVersion: input.importerVersion,
    metamodelVersion: input.metamodelVersion, schemaId: input.schemaId, generationId: input.generationId,
    ucmVersion: UCM_VERSION, termMaps: [],
    importerRuleDigest: input.importerRuleDigest ?? ruleDigest(input.importerRules ?? effectiveRules), overlayDigest: input.overlayDigest ?? (input.overlay ? ruleDigest(input.overlay) : null),
    effectiveRuleDigest: ruleDigest(effectiveRules), effectiveRules,
    importerRules: input.importerRules ?? effectiveRules, overlay: input.overlay ?? null,
    declaredSchemas: input.declaredSchemas ?? [{ version: input.metamodelVersion, descriptor: canonicalMetamodelDescriptor(schema) }],
    effectiveSchema: canonicalMetamodelDescriptor(schema), schemaDescriptorDigest: schemaDescriptorDigest(schema),
    relationshipSignatures: relationshipSignatures.map(item => ({ ...item, categories: [...item.categories] })), materializationDigest,
  });
}

/** Call on an unpublished staging namespace, or within the caller's load/publication transaction. */
export async function categorizeNamespace(runner: CategoryQueryScope, namespace: string, schema: LinkMLSchema, inputRules: UcmRuleSet, inputs: CategorizationSnapshotInputs, options: { signal?: AbortSignal; signatureSource?: SignatureSource } = {}): Promise<CategorizationRuleSnapshot> {
  options.signal?.throwIfAborted();
  const rules = parseUcmRuleSet(inputRules, { effective: true });
  const validation = validateUcmRuleSet({ ...rules, metamodel: { ...rules.metamodel, versions: [inputs.metamodelVersion] } }, [{ version: inputs.metamodelVersion, schema }]);
  if (!rules.metamodel.versions.includes(inputs.metamodelVersion) || !validation.ok) throw new Error('Effective categorization rules do not validate against this generated schema: ' + validation.diagnostics.filter(item => item.level === 'error').map(item => item.message).join('; '));
  const program = compileUcmRules(rules, schema);
  // Links are members of the namespace's engine namespace; a namespace without a row has
  // neither concepts nor links, so only its snapshot is written below.
  const { engine, sel } = await contentSelector(runner, namespace);
  const params = { categoryMetamodel: UCM_METAMODEL };
  await runner.runQuery(`MATCH (l:RIA_UNIV_CategoryLink ${sel}) WHERE l.category_metamodel=$categoryMetamodel DELETE l`, params);
  // UCM relationship categories live in the snapshot's signatures; per-relationship rows are never written.
  await runner.runQuery(`MATCH (l:RIA_UNIV_RelCategoryLink ${sel}) WHERE l.category_metamodel=$categoryMetamodel DELETE l`, params);
  const writer = chunkedWriter(runner, options.signal);
  // One scan (keyset paging with ORDER BY/LIMIT rescans the table per page, quadratic on large
  // imports). Numeric IDs never enter the snapshot or digest.
  const nodeRows: Row[] = [];
  const nodeStatement = engine === null ? '' : `UNWIND $rows AS row CREATE (:RIA_UNIV_CategoryLink {stable_path: row.stable_path, node_id: row.node_id, category_metamodel: row.category_metamodel, category: row.category, normalized_attributes: row.normalized_attributes} ${inNamespace(engine)})`;
  for (const node of engine === null ? [] : await runner.runQuery(`MATCH (c:RIA_UNIV_ConceptInstance ${sel}) RETURN c.node_id AS node_id, c.concept AS concept, c.attributes AS attributes`)) {
    const values = attributes(node.attributes);
    const evaluation = program.concept(String(node.concept), values);
    const path = stablePath(values);
    for (const category of evaluation.categories) {
      const row = { stable_path: path, node_id: node.node_id, category_metamodel: UCM_METAMODEL, category, normalized_attributes: canonicalJson(evaluation.normalizedAttributes) };
      nodeRows.push({ stable_path: path, category_metamodel: UCM_METAMODEL, category, normalized_attributes: evaluation.normalizedAttributes });
      await writer.add(nodeStatement, row);
    }
  }
  await writer.flush();
  options.signal?.throwIfAborted();
  const signatures = evaluateRelationshipSignatures(program, await countSignatures(runner, namespace, options.signatureSource ?? 'edges'));
  const snapshot = createCategorizationRuleSnapshot(schema, rules, inputs, computeMaterializationDigest(nodeRows, signatures), signatures);
  await runner.runQuery('MATCH (s:RIA_UNIV_CategorizationSnapshot) WHERE s.namespace=$namespace DELETE s', { namespace });
  await runner.runQuery('CREATE (:RIA_UNIV_CategorizationSnapshot {namespace: $namespace, snapshot: $snapshot})', { namespace, snapshot: canonicalJson(snapshot) });
  await runner.runQuery("MATCH (n:RIA_UNIV_Namespace) WHERE n.name=$namespace SET n.content_hash=''", { namespace });
  return snapshot;
}

/**
 * Verify loaded materializations; rebuild stale/missing rows using only the stored generation snapshot.
 * It runs inside the load transaction, so signatures are counted from instance rows, not edges.
 */
export async function verifyOrRebuildCategorization(runner: CategoryQueryScope, namespace: string, input: Record<string, unknown>): Promise<boolean> {
  const snapshot = parseCategorizationRuleSnapshot(input);
  const schema = schemaFromRuleSnapshot(snapshot);
  // One scan; the digest is order-independent. Signatures are re-aggregated from the loaded
  // graph, so a changed relationship set is detected as well.
  const { sel } = await contentSelector(runner, namespace);
  const nodes = await runner.runQuery(`MATCH (l:RIA_UNIV_CategoryLink ${sel}) WHERE l.category_metamodel=$categoryMetamodel RETURN l.stable_path AS stable_path, l.category_metamodel AS category_metamodel, l.category AS category, l.normalized_attributes AS normalized_attributes`, { categoryMetamodel: UCM_METAMODEL });
  const signatures = evaluateRelationshipSignatures(compileUcmRules(snapshot.effectiveRules, schema), await countSignatures(runner, namespace, 'instances'));
  const perRelationshipRows = await runner.runQuery(`MATCH (l:RIA_UNIV_RelCategoryLink ${sel}) WHERE l.category_metamodel=$categoryMetamodel RETURN count(l) AS count`, { categoryMetamodel: UCM_METAMODEL });
  if (computeMaterializationDigest(nodes, signatures) === snapshot.materializationDigest && Number(perRelationshipRows[0]?.count ?? 0) === 0) return false;
  const rebuilt = await categorizeNamespace(runner, namespace, schema, snapshot.effectiveRules, snapshot, { signatureSource: 'instances' });
  if (rebuilt.materializationDigest !== snapshot.materializationDigest) throw new Error('Stored categorization snapshot does not match the loaded generation.');
  return true;
}
