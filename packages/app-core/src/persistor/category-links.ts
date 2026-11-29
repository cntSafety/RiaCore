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
/** Namespace-owned categorical materialization. Serialized identities never contain DB IDs. */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { createHash } from 'node:crypto';
import type { IDbModule } from '../db/db-module.js';
import { isReservedNamespaceName } from '../namespaces/reserved-namespaces.js';
import { findEngineNamespace, inNamespace, loadNamespaceDirectory, requireEngineNamespace } from '../namespaces/engine-namespaces.js';
import { UCM_METAMODEL, isUcmElementTerm, isUcmRelationshipTerm, validateUcmNormalizedAttributes, type UcmNormalizedAttributes } from '../ucm/vocabulary.js';
import { deepSortKeys, parseTable, serializeTable } from './serializer.js';
import type { NamespaceSectionFile } from './hash-computer.js';
import { resolveStableId, resolveStableIdFromMeta } from './stable-id.js';
import type { NodeKeyAttrMap } from './persistor-types.js';
import { parseCategorizationRuleSnapshot } from '../ucm/rule-snapshot-format.js';

export const CATEGORY_LINK_FILE = 'RIA_UNIV_CategoryLink.json';
export const REL_CATEGORY_LINK_FILE = 'RIA_UNIV_RelCategoryLink.json';
export const CATEGORIZATION_SNAPSHOT_FILE = 'RIA_UNIV_CategorizationSnapshot.json';
export type CategoryQueryScope = Pick<IDbModule, 'runQuery'>;
type Row = Record<string, unknown>;
export interface NodeCategoryAssignment extends Row {
  namespace: string;
  stable_path: string;
  category_metamodel: string;
  category: string;
  normalized_attributes: UcmNormalizedAttributes;
}
export interface RelationshipCategoryAssignment extends NodeCategoryAssignment {
  relationship: string;
  source_stable_path: string;
  target_stable_path: string;
}
export interface NamespaceCategoryAssignments {
  nodes: Row[];
  relationships: Row[];
  ruleSnapshot?: Record<string, unknown>;
}
export interface NamespaceCategorySnapshot extends NamespaceCategoryAssignments {
  files: NamespaceSectionFile[];
}

function attributes(value: unknown): Row {
  const parsed = typeof value === 'string' ? JSON.parse(value || '{}') : value ?? {};
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('Invalid category attributes object.');
  return parsed as Row;
}
const text = (value: unknown): string => typeof value === 'string' ? value : '';
const key = (value: unknown): string => String(value ?? '');
const canonical = (value: unknown): string => JSON.stringify(deepSortKeys(value));

/** The legacy snapshot contract supports exactly one declared string identity. */
function legacyNodeIdentity(row: Row, identityAttributes: Row[]): string {
  const identities = identityAttributes.filter(item => item.metamodel === row.metamodel && item.concept === row.concept && item.is_identity === true);
  if (identities.length !== 1) return '';
  return resolveStableId(JSON.stringify(attributes(row.attributes)), text(identities[0].name));
}

function nodePath(row: Row, identityAttributes: Row[] = []): string {
  const attrs = attributes(row.attributes);
  if (Object.hasOwn(attrs, 'stable_path') && text(attrs.stable_path)) return text(attrs.stable_path);
  return legacyNodeIdentity(row, identityAttributes);
}

/** Namespace is the other component of this identity, so publication rename preserves this path. */
export function relationshipCategoryStablePath(row: Row, sourcePath: string, targetPath: string, edgeAttributes: Row[]): string {
  const attrs = attributes(row.attributes);
  const discriminator: Row = Object.create(null) as Row;
  if (Object.hasOwn(attrs, 'stable_path') && text(attrs.stable_path)) discriminator.stable_path = attrs.stable_path;
  else {
    for (const attribute of edgeAttributes.filter(item => item.metamodel === row.metamodel && item.relationship === row.relationship && item.is_key === true)
      .sort((a, b) => text(a.name) < text(b.name) ? -1 : text(a.name) > text(b.name) ? 1 : 0)) {
      const name = text(attribute.name);
      if (!Object.hasOwn(attrs, name)) throw new Error(`Categorized relationship '${text(row.relationship)}' is missing identity key '${name}'.`);
      discriminator[name] = attrs[name];
    }
  }
  const identity = { relationship: text(row.relationship), source_stable_path: sourcePath, target_stable_path: targetPath, discriminator };
  return 'ria-rel-v1:' + createHash('sha256').update(canonical(identity)).digest('hex');
}

function categoryValue(row: Row, relationship: boolean): Row {
  const category = text(row.category);
  const metamodel = text(row.category_metamodel);
  if (!category || !metamodel) throw new Error('A category row requires category_metamodel and category.');
  if (metamodel === UCM_METAMODEL && !(relationship ? isUcmRelationshipTerm(category) : isUcmElementTerm(category))) {
    throw new Error(`Unknown UCM ${relationship ? 'relationship' : 'element'} category '${category}'.`);
  }
  const normalized = attributes(row.normalized_attributes);
  return { category_metamodel: metamodel, category, normalized_attributes: metamodel === UCM_METAMODEL ? validateUcmNormalizedAttributes(normalized) : normalized };
}

function assertConsistent(rows: Row[]): void {
  const projections = new Map<string, string>();
  const assignments = new Set<string>();
  for (const row of rows) {
    const element = canonical([row.namespace, row.stable_path, row.category_metamodel]);
    const projection = canonical(row.normalized_attributes);
    if (projections.has(element) && projections.get(element) !== projection) throw new Error(`Inconsistent normalized attributes for '${text(row.stable_path)}'.`);
    projections.set(element, projection);
    const assignment = canonical([element, row.category_metamodel, row.category]);
    if (assignments.has(assignment)) throw new Error(`Duplicate category assignment for '${text(row.stable_path)}'.`);
    assignments.add(assignment);
  }
}

function validateRuleSnapshot(value: unknown, namespace?: string): Record<string, unknown> | undefined {
  if (value === undefined) return undefined;
  const row = parseCategorizationRuleSnapshot(value);
  if (row.namespace !== undefined && row.namespace !== namespace) throw new Error('Categorization rule snapshot namespace mismatch.');
  // Copy through canonical JSON so callers cannot mutate an accepted snapshot.
  return JSON.parse(canonical(row)) as Row;
}

/** Shared deletion boundary for user deletion, import replacement, rollback and retirement. */
export async function deleteNamespaceCategorization(runner: CategoryQueryScope, namespace: string): Promise<void> {
  await runner.runQuery('MATCH (s:RIA_UNIV_CategorizationSnapshot) WHERE s.namespace=$namespace DELETE s', { namespace });
  // Links are members of their namespace (native namespaces); a link whose
  // element is in this namespace goes too, wherever the link itself lives.
  const engine = await findEngineNamespace(runner, namespace);
  if (engine === null) return;
  const sel = inNamespace(engine);
  for (const statement of [
    `MATCH (l:RIA_UNIV_CategoryLink), (c:RIA_UNIV_ConceptInstance ${sel}) WHERE l.node_id=c.node_id DELETE l`,
    `MATCH (l:RIA_UNIV_CategoryLink ${sel}) DELETE l`,
    `MATCH (l:RIA_UNIV_RelCategoryLink), (r:RIA_UNIV_RelationshipInstance ${sel}) WHERE l.edge_id=r.edge_id DELETE l`,
    `MATCH (l:RIA_UNIV_RelCategoryLink ${sel}) DELETE l`,
  ]) await runner.runQuery(statement);
}

function snapshot(nodes: Row[], relationships: Row[], ruleSnapshot?: Record<string, unknown>, namespace?: string): NamespaceCategorySnapshot {
  assertConsistent(nodes);
  assertConsistent(relationships);
  const rules = validateRuleSnapshot(ruleSnapshot, namespace);
  return { nodes, relationships, ...(rules === undefined ? {} : { ruleSnapshot: rules }), files: [
    { fileName: CATEGORY_LINK_FILE, content: serializeTable(nodes, 'stable_path', ['normalized_attributes'], []) },
    { fileName: REL_CATEGORY_LINK_FILE, content: serializeTable(relationships, 'stable_path', ['normalized_attributes'], []) },
    { fileName: CATEGORIZATION_SNAPSHOT_FILE, content: serializeTable(rules === undefined ? [] : [{ namespace, snapshot: rules }], 'namespace', ['snapshot'], []) },
  ] };
}

function unique<T>(map: Map<string, T>, duplicates: Set<string>, identity: string, value: T): void {
  if (!identity) return;
  if (map.has(identity) || duplicates.has(identity)) { map.delete(identity); duplicates.add(identity); }
  else map.set(identity, value);
}

/** Validate every category selector before changing snapshot files or a live namespace. */
function resolveRows(namespace: string, input: NamespaceCategorySnapshot, nodeRows: Row[], edgeRows: Row[], nodeAttributes: Row[], edgeAttributes: Row[]): { nodes: Row[]; relationships: Row[] } {
  const nodeById = new Map(nodeRows.map(row => [key(row.node_id), row]));
  const nodeByPath = new Map<string, Row>();
  const duplicateNodes = new Set<string>();
  for (const row of nodeRows) unique(nodeByPath, duplicateNodes, nodePath(row, nodeAttributes), row);
  const edgeByPath = new Map<string, Row>();
  const duplicateEdges = new Set<string>();
  for (const row of input.relationships.length ? edgeRows : []) {
    const source = nodeById.get(key(row.source_node_id));
    const target = nodeById.get(key(row.target_node_id));
    if (!source || !target) continue;
    const sourcePath = nodePath(source, nodeAttributes);
    const targetPath = nodePath(target, nodeAttributes);
    if (!sourcePath || !targetPath) continue;
    // An unrelated edge may not have a persistable discriminator. It cannot
    // satisfy a selector; only a referenced missing/ambiguous identity fails.
    try { unique(edgeByPath, duplicateEdges, relationshipCategoryStablePath(row, sourcePath, targetPath, edgeAttributes), row); }
    catch { continue; }
  }
  const nodes = input.nodes.map(row => {
    const stablePath = text(row.stable_path);
    const node = nodeByPath.get(stablePath);
    if (row.namespace !== namespace || !node || duplicateNodes.has(stablePath)) throw new Error(`Unresolvable or ambiguous category node '${namespace}/${stablePath}'.`);
    return { ...row, node_id: node.node_id };
  });
  const relationships = input.relationships.map(row => {
    const stablePath = text(row.stable_path);
    const edge = edgeByPath.get(stablePath);
    if (row.namespace !== namespace || !edge || duplicateEdges.has(stablePath) || row.relationship !== edge.relationship) {
      throw new Error(`Unresolvable or ambiguous category relationship '${namespace}/${stablePath}'.`);
    }
    const source = nodeById.get(key(edge.source_node_id))!;
    const target = nodeById.get(key(edge.target_node_id))!;
    if (row.source_stable_path !== nodePath(source, nodeAttributes) || row.target_stable_path !== nodePath(target, nodeAttributes)) throw new Error('Category relationship endpoints do not match its stable identity.');
    return { ...row, edge_id: edge.edge_id };
  });
  return { nodes, relationships };
}

async function modelRows(runner: CategoryQueryScope, namespace: string, withEdges: boolean): Promise<{ nodes: Row[]; edges: Row[]; nodeAttributes: Row[]; edgeAttributes: Row[] }> {
  const engine = await findEngineNamespace(runner, namespace);
  const sel = engine === null ? 'IN GLOBAL' : inNamespace(engine);
  const nodes = await runner.runQuery(`MATCH (c:RIA_UNIV_ConceptInstance ${sel}) RETURN c.node_id AS node_id, $namespace AS namespace, c.concept AS concept, c.metamodel AS metamodel, c.attributes AS attributes`, { namespace });
  // Relationships are read only for per-relationship category rows (other category metamodels;
  // UCM stores relationship categories per signature). Reading every relationship with its
  // attributes cost about 24 s inside the publication lock on the synthetic reference import.
  const edges = !withEdges ? [] : await runner.runQuery(`MATCH (r:RIA_UNIV_RelationshipInstance ${sel}) RETURN r.edge_id AS edge_id, $namespace AS namespace, r.relationship AS relationship, r.metamodel AS metamodel, r.source_node_id AS source_node_id, r.target_node_id AS target_node_id, r.attributes AS attributes`, { namespace });
  const nodeAttributes = await runner.runQuery('MATCH (a:RIA_META_NodeAttribute) WHERE a.is_identity = true RETURN a.metamodel AS metamodel, a.concept AS concept, a.name AS name, a.is_identity AS is_identity');
  const edgeAttributes = await runner.runQuery('MATCH (a:RIA_META_EdgeAttribute) WHERE a.is_key = true RETURN a.metamodel AS metamodel, a.relationship AS relationship, a.name AS name, a.is_key AS is_key');
  return { nodes, edges, nodeAttributes, edgeAttributes };
}

/** All failures occur before the caller writes the first snapshot file. */
export async function prepareCategorySnapshots(runner: CategoryQueryScope, options: { namespaces?: ReadonlySet<string>; nodeKeyAttrs?: NodeKeyAttrMap } = {}): Promise<Map<string, NamespaceCategorySnapshot>> {
  const result = new Map<string, NamespaceCategorySnapshot>();
  const directory = await loadNamespaceDirectory(runner);
  const named = (row: Row): Row => ({ ...row, namespace: directory.nameOf(row.link_engine) ?? '', owner_namespace: directory.nameOf(row.owner_engine) ?? null });
  const scope = options.namespaces;
  const scopeParams = scope && { engines: directory.engineNamespacesOf(scope) };
  // Keep links when either end belongs to this export. Filtering only the link
  // would hide a misfiled assignment; filtering only the owner would hide an orphan.
  const linkScope = scope ? 'WITH l, owner WHERE namespace(l) IN $engines OR namespace(owner) IN $engines' : '';
  const matchOwner = 'OPTIONAL MATCH (owner:RIA_UNIV_ConceptInstance) WHERE l.node_id = owner.node_id';
  const nodeFields = `RETURN namespace(l) AS link_engine, l.stable_path AS stable_path, l.node_id AS node_id,
                            l.category_metamodel AS category_metamodel, l.category AS category,
                            l.normalized_attributes AS normalized_attributes, namespace(owner) AS owner_engine`;
  let nodeRows: Row[];
  if (scopeParams?.engines.length === 1) {
    const [engine] = scopeParams.engines;
    const selector = inNamespace(engine);
    // Start each lookup in the native namespace. The optional match retains
    // orphaned local links. The second finds links filed elsewhere that point
    // to a local owner, without counting correctly filed links twice.
    const localLinks = await runner.runQuery(
      `MATCH (l:RIA_UNIV_CategoryLink ${selector}) ${matchOwner} ${nodeFields}`,
    );
    const externalLinks = await runner.runQuery(
      `MATCH (owner:RIA_UNIV_ConceptInstance ${selector}), (l:RIA_UNIV_CategoryLink)
       WHERE l.node_id = owner.node_id AND (namespace(l) IS NULL OR namespace(l) <> $engine)
       ${nodeFields}`, { engine },
    );
    nodeRows = localLinks.concat(externalLinks);
  } else {
    nodeRows = await runner.runQuery(
      `MATCH (l:RIA_UNIV_CategoryLink) ${matchOwner} ${linkScope} ${nodeFields}`, scopeParams,
    );
  }
  const nodeLinks = nodeRows.map(named);
  const relLinks = (await runner.runQuery(
    `MATCH (l:RIA_UNIV_RelCategoryLink) OPTIONAL MATCH (owner:RIA_UNIV_RelationshipInstance) WHERE l.edge_id = owner.edge_id
     ${linkScope}
     RETURN namespace(l) AS link_engine, l.stable_path AS stable_path, l.edge_id AS edge_id,
            l.relationship AS relationship, l.source_stable_path AS source_stable_path, l.target_stable_path AS target_stable_path,
            l.category_metamodel AS category_metamodel, l.category AS category,
            l.normalized_attributes AS normalized_attributes, namespace(owner) AS owner_engine`, scopeParams,
  )).map(named);
  const ruleRows = await runner.runQuery(
    `MATCH (s:RIA_UNIV_CategorizationSnapshot) ${scope ? 'WHERE s.namespace IN $names' : ''}
     RETURN s.namespace AS namespace, s.snapshot AS snapshot`, scope && { names: [...scope] },
  );
  const owners = new Set((await runner.runQuery('MATCH (n:RIA_UNIV_Namespace) RETURN n.name AS namespace')).map(row => text(row.namespace)));
  for (const row of ruleRows) {
    if (!text(row.namespace) || !owners.has(text(row.namespace))) throw new Error('Orphaned categorization snapshot cannot be serialized.');
  }
  for (const row of [...nodeLinks, ...relLinks]) {
    if (!text(row.owner_namespace) && !isReservedNamespaceName(text(row.namespace))) throw new Error('Orphaned category identity cannot be serialized.');
  }
  const namespaces = new Set([...nodeLinks, ...relLinks].map(row => text(row.owner_namespace))
    .concat(ruleRows.map(row => text(row.namespace))).filter(ns => ns && !isReservedNamespaceName(ns)));
  for (const namespace of namespaces) {
    const model = await modelRows(runner, namespace, relLinks.some(row => row.owner_namespace === namespace));
    const nodeById = new Map(model.nodes.map(row => [key(row.node_id), row]));
    const edgeById = new Map(model.edges.map(row => [key(row.edge_id), row]));
    const persistentNodes = new Map<string, Row>();
    const duplicatePersistentIds = new Set<string>();
    for (const row of model.nodes) unique(persistentNodes, duplicatePersistentIds, legacyNodeIdentity(row, model.nodeAttributes), row);
    const assertPersistable = (row: Row): void => {
      const identity = legacyNodeIdentity(row, model.nodeAttributes);
      // Category paths cannot make a node persistable: model export and edge
      // restoration still require a single declared string identity.
      const exportIdentity = options.nodeKeyAttrs === undefined ? identity
        : options.nodeKeyAttrs.get(text(row.concept))?.length
          ? resolveStableIdFromMeta(JSON.stringify(attributes(row.attributes)), text(row.concept), options.nodeKeyAttrs) : '';
      if (!text(row.concept) || !identity || exportIdentity !== identity || duplicatePersistentIds.has(identity)) {
        throw new Error('Categorized node requires an unambiguous persistable declared string identity.');
      }
    };
    const nodes = nodeLinks.filter(row => row.owner_namespace === namespace).map(row => {
      const node = nodeById.get(key(row.node_id))!;
      assertPersistable(node);
      const stablePath = nodePath(node, model.nodeAttributes);
      if (!stablePath || (text(row.namespace) && row.namespace !== namespace) || (text(row.stable_path) && row.stable_path !== stablePath)) throw new Error('Stored category node identity disagrees with its instance.');
      return { namespace, stable_path: stablePath, ...categoryValue(row, false) };
    });
    const relationships = relLinks.filter(row => row.owner_namespace === namespace).map(row => {
      const edge = edgeById.get(key(row.edge_id))!;
      const source = nodeById.get(key(edge.source_node_id));
      const target = nodeById.get(key(edge.target_node_id));
      if (!source || !target) throw new Error('Categorized relationship has missing endpoints.');
      assertPersistable(source); assertPersistable(target);
      const sourcePath = nodePath(source, model.nodeAttributes), targetPath = nodePath(target, model.nodeAttributes);
      if (!sourcePath || !targetPath) throw new Error('Categorized relationship endpoints require stable paths.');
      const stablePath = relationshipCategoryStablePath(edge, sourcePath, targetPath, model.edgeAttributes);
      if ((text(row.namespace) && row.namespace !== namespace) || (text(row.stable_path) && row.stable_path !== stablePath)) throw new Error('Stored category relationship identity disagrees with its instance.');
      return { namespace, stable_path: stablePath, relationship: edge.relationship, source_stable_path: sourcePath, target_stable_path: targetPath, ...categoryValue(row, true) };
    });
    const rules = ruleRows.find(row => row.namespace === namespace);
    const prepared = snapshot(nodes, relationships, rules ? attributes(rules.snapshot) : undefined, namespace);
    resolveRows(namespace, prepared, model.nodes, model.edges, model.nodeAttributes, model.edgeAttributes);
    result.set(namespace, prepared);
  }
  return result;
}

export function emptyCategorySnapshot(): NamespaceCategorySnapshot { return snapshot([], []); }
export function categorySnapshotRecordCount(value: NamespaceCategorySnapshot, fileName: string): number {
  if (fileName === CATEGORY_LINK_FILE) return value.nodes.length;
  if (fileName === REL_CATEGORY_LINK_FILE) return value.relationships.length;
  if (fileName === CATEGORIZATION_SNAPSHOT_FILE) return value.ruleSnapshot === undefined ? 0 : 1;
  throw new Error(`Unknown category snapshot file '${fileName}'.`);
}

/**
 * Idempotent generation rename of the snapshot table's immutable PK. Category
 * links are members of the generation's engine namespace and follow the
 * renamed pointer without being touched.
 */
export async function renameNamespaceCategorization(runner: CategoryQueryScope, from: string, to: string): Promise<void> {
  if (from === to) return;
  const rows = await runner.runQuery('MATCH (s:RIA_UNIV_CategorizationSnapshot) WHERE s.namespace = $from RETURN s.snapshot AS snapshot', { from });
  if (rows.length) {
    const rules = attributes(rows[0].snapshot);
    if (rules.namespace === from) rules.namespace = to;
    await runner.runQuery('MERGE (s:RIA_UNIV_CategorizationSnapshot {namespace: $to}) SET s.snapshot = $snapshot', { to, snapshot: canonical(rules) });
    await runner.runQuery('MATCH (s:RIA_UNIV_CategorizationSnapshot) WHERE s.namespace = $from DELETE s', { from });
  }
}

/** Pure file preflight, ahead of every DB clear. Absence in legacy snapshots means no categories. */
export function readCategorySnapshot(namespace: string, namespaceDirectory: string, exportDirectory: string): NamespaceCategorySnapshot {
  const read = (file: string): Row[] => fs.existsSync(file) ? parseTable(fs.readFileSync(file, 'utf8')) : [];
  const parseAssignment = (row: Row, relationship: boolean): Row => {
    const allowed = new Set(['namespace', 'stable_path', 'category_metamodel', 'category', 'normalized_attributes',
      ...(relationship ? ['relationship', 'source_stable_path', 'target_stable_path'] : [])]);
    if (Object.keys(row).some(name => !allowed.has(name))) throw new Error('Category snapshot contains unknown or ephemeral identity fields.');
    if (row.namespace !== namespace || !text(row.stable_path)) throw new Error('Invalid category snapshot namespace or stable_path.');
    if (relationship && (!text(row.relationship) || !text(row.source_stable_path) || !text(row.target_stable_path))) throw new Error('Invalid category relationship identity.');
    return { ...row, ...categoryValue(row, relationship) };
  };
  const nodes = read(path.join(namespaceDirectory, 'categories', CATEGORY_LINK_FILE)).map(row => parseAssignment(row, false));
  const relationships = read(path.join(namespaceDirectory, 'categories', REL_CATEGORY_LINK_FILE)).map(row => parseAssignment(row, true));
  const ruleRows = read(path.join(namespaceDirectory, 'categories', CATEGORIZATION_SNAPSHOT_FILE));
  if (ruleRows.length > 1 || ruleRows.some(row => row.namespace !== namespace || !Object.hasOwn(row, 'snapshot') || !row.snapshot || typeof row.snapshot !== 'object' || Array.isArray(row.snapshot) || Object.keys(row).some(name => name !== 'namespace' && name !== 'snapshot'))) throw new Error('Invalid categorization snapshot owner or payload.');
  const prepared = snapshot(nodes, relationships, ruleRows.length ? attributes(ruleRows[0].snapshot) : undefined, namespace);
  if (!nodes.length && !relationships.length) return prepared;
  const nodeAttributes = read(path.join(exportDirectory, 'meta', 'RIA_META_NodeAttribute.json'));
  const edgeAttributes = read(path.join(exportDirectory, 'meta', 'RIA_META_EdgeAttribute.json'));
  const conceptDirectory = path.join(namespaceDirectory, 'concepts');
  const nodeRows: Row[] = fs.existsSync(conceptDirectory) ? fs.readdirSync(conceptDirectory).filter(name => name.endsWith('.json')).flatMap(name => read(path.join(conceptDirectory, name)).map((row, index) => ({ ...row, node_id: `${name}:${index}`, namespace, concept: row.concept ?? name.slice(0, -5) }))) : [];
  const nodeByLegacyIdentity = new Map<string, Row>();
  const duplicateLegacyIds = new Set<string>();
  for (const row of nodeRows) {
    unique(nodeByLegacyIdentity, duplicateLegacyIds, legacyNodeIdentity(row, nodeAttributes), row);
  }
  const relationshipDirectory = path.join(namespaceDirectory, 'relationships');
  const edgeRows: Row[] = fs.existsSync(relationshipDirectory) ? fs.readdirSync(relationshipDirectory).filter(name => name.endsWith('.json')).flatMap(name => read(path.join(relationshipDirectory, name)).map((row, index) => ({ ...row, edge_id: `${name}:${index}`, namespace, relationship: row.relationship ?? name.slice(0, -5), source_node_id: nodeByLegacyIdentity.get(text(row.source_stable_id))?.node_id, target_node_id: nodeByLegacyIdentity.get(text(row.target_stable_id))?.node_id }))) : [];
  resolveRows(namespace, prepared, nodeRows, edgeRows, nodeAttributes, edgeAttributes);
  return prepared;
}

/** Caller owns the transaction (or unpublished staging namespace). Validate before deleting. */
export async function replaceNamespaceCategories(runner: CategoryQueryScope, namespace: string, input: NamespaceCategoryAssignments, invalidateHash = true): Promise<number> {
  const validated = snapshot(input.nodes.map(row => ({ ...row, ...categoryValue(row, false) })), input.relationships.map(row => ({ ...row, ...categoryValue(row, true) })), input.ruleSnapshot, namespace);
  const model = input.nodes.length || input.relationships.length ? await modelRows(runner, namespace, input.relationships.length > 0) : null;
  const resolved = model ? resolveRows(namespace, validated, model.nodes, model.edges, model.nodeAttributes, model.edgeAttributes) : { nodes: [], relationships: [] };
  const sel = inNamespace(await requireEngineNamespace(runner, namespace));
  await runner.runQuery(`MATCH (l:RIA_UNIV_CategoryLink ${sel}) DELETE l`);
  await runner.runQuery(`MATCH (l:RIA_UNIV_RelCategoryLink ${sel}) DELETE l`);
  await runner.runQuery('MATCH (s:RIA_UNIV_CategorizationSnapshot) WHERE s.namespace = $namespace DELETE s', { namespace });
  for (const [table, rows] of [['RIA_UNIV_CategoryLink', resolved.nodes], ['RIA_UNIV_RelCategoryLink', resolved.relationships]] as const) {
    for (let offset = 0; offset < rows.length; offset += 1000) {
      const batch = rows.slice(offset, offset + 1000).map(row => ({ ...row, normalized_attributes: canonical(row.normalized_attributes) }));
      const columns = table === 'RIA_UNIV_CategoryLink' ? ['stable_path', 'node_id', 'category_metamodel', 'category', 'normalized_attributes'] : ['stable_path', 'edge_id', 'relationship', 'source_stable_path', 'target_stable_path', 'category_metamodel', 'category', 'normalized_attributes'];
      await runner.runQuery(`UNWIND $rows AS row CREATE (:${table} {${columns.map(column => `${column}: row.${column}`).join(', ')}} ${sel})`, { rows: batch });
    }
  }
  if (validated.ruleSnapshot !== undefined) {
    await runner.runQuery('CREATE (:RIA_UNIV_CategorizationSnapshot {namespace: $namespace, snapshot: $snapshot})', { namespace, snapshot: canonical(validated.ruleSnapshot) });
  }
  if (invalidateHash) await runner.runQuery('MATCH (ns:RIA_UNIV_Namespace) WHERE ns.name = $namespace SET ns.content_hash = \'\'', { namespace });
  return resolved.nodes.length + resolved.relationships.length;
}
