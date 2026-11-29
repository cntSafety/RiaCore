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
 * Category link policy (UCM proposal, G7; importer plug-in plan WP23).
 *
 * An authored relationship slot declares, through the LinkML annotation
 * `ria_imported_endpoint`, which UCM categories an imported endpoint must carry
 * (positive disjunctive normal form: all categories of at least one
 * alternative). The policy names UCM terms only, so an imported element is
 * admitted by its categories and never by its immediate concept.
 *
 * The workspace mode lives in `ria-config/category-link-policy.yaml`:
 * `off` (not evaluated when links are written), `warn` (the default: links are
 * written and the violation reported) or `enforce` (violating links are
 * refused). The violation check evaluates existing links in every mode.
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import { parse as parseYaml } from 'yaml';
import {
  isReservedNamespaceName,
  type CategoryLinkPolicyMode,
  type CategoryLinkPolicyReport,
  type CategoryLinkPolicyViolation,
  type ImportedEndpointPolicy,
} from '@riacore/app-contracts';
import { isUcmElementTerm, ucmAncestors, UCM_METAMODEL } from './vocabulary.js';
import { dbModuleOwner } from '../db/exclusive-scope.js';
import { findEngineNamespace, inNamespace } from '../namespaces/engine-namespaces.js';

/** The subset of a DB handle or exclusive scope this module queries through. */
export interface PolicyQueryRunner {
  runQuery(statement: string, params?: Record<string, unknown>): Promise<Record<string, unknown>[]>;
}

export const CATEGORY_LINK_POLICY_FILE = path.join('ria-config', 'category-link-policy.yaml');
export const DEFAULT_CATEGORY_LINK_POLICY_MODE: CategoryLinkPolicyMode = 'warn';
/** Applies to a relationship whose slot declares no `ria_imported_endpoint`. */
export const DEFAULT_IMPORTED_ENDPOINT_POLICY: ImportedEndpointPolicy = Object.freeze({
  anyOf: Object.freeze([Object.freeze(['ucm:Element'])]) as unknown as string[][],
});
export const IMPORTED_ENDPOINT_ANNOTATION = 'ria_imported_endpoint';

const MODES: ReadonlySet<string> = new Set<CategoryLinkPolicyMode>(['off', 'warn', 'enforce']);
const MAX_ALTERNATIVES = 32;
const MAX_TERMS = 16;

export function isCategoryLinkPolicyMode(value: unknown): value is CategoryLinkPolicyMode {
  return typeof value === 'string' && MODES.has(value);
}

// ---------------------------------------------------------------------------
// Policy data
// ---------------------------------------------------------------------------

/**
 * Parse and canonicalize a policy: a JSON string or object of the form
 * `{"anyOf": [["ucm:Function"], ["ucm:Port"]]}`. Terms must be UCM element
 * categories; `ucm:Uncategorized` is refused because it never matches.
 * Alternatives and their terms are sorted and deduplicated.
 */
export function parseImportedEndpointPolicy(value: unknown, context = IMPORTED_ENDPOINT_ANNOTATION): ImportedEndpointPolicy {
  let data = value;
  if (typeof value === 'string') {
    try {
      data = JSON.parse(value);
    } catch {
      throw new Error(`${context} must be JSON of the form {"anyOf": [["ucm:<Category>", ...], ...]}`);
    }
  }
  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    throw new Error(`${context} must be an object with "anyOf"`);
  }
  const keys = Object.keys(data);
  if (keys.length !== 1 || keys[0] !== 'anyOf') {
    throw new Error(`${context} accepts only "anyOf" (alternatives of required UCM categories)`);
  }
  const anyOf = (data as { anyOf: unknown }).anyOf;
  if (!Array.isArray(anyOf) || anyOf.length === 0 || anyOf.length > MAX_ALTERNATIVES) {
    throw new Error(`${context}.anyOf must list 1 to ${MAX_ALTERNATIVES} alternatives`);
  }
  const alternatives = new Map<string, string[]>();
  anyOf.forEach((alternative, index) => {
    if (!Array.isArray(alternative) || alternative.length === 0 || alternative.length > MAX_TERMS) {
      throw new Error(`${context}.anyOf[${index}] must list 1 to ${MAX_TERMS} UCM categories`);
    }
    for (const term of alternative) {
      if (!isUcmElementTerm(term)) {
        throw new Error(`${context}.anyOf[${index}]: '${String(term)}' is not a UCM element category; policies name UCM terms only`);
      }
      if (term === 'ucm:Uncategorized') {
        throw new Error(`${context}.anyOf[${index}]: ucm:Uncategorized never matches and cannot be required`);
      }
    }
    const terms = [...new Set(alternative as string[])].sort();
    alternatives.set(terms.join('\u0000'), terms);
  });
  return { anyOf: [...alternatives.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).map(([, terms]) => terms) };
}

/** True when the categories (closed over UCM ancestors) carry every term of one alternative. */
export function satisfiesImportedEndpointPolicy(policy: ImportedEndpointPolicy, categories: Iterable<string>): boolean {
  const held = new Set<string>();
  for (const category of categories) {
    if (!isUcmElementTerm(category) || category === 'ucm:Uncategorized') continue;
    for (const ancestor of ucmAncestors(category)) held.add(ancestor);
  }
  return policy.anyOf.some(alternative => alternative.every(term => held.has(term)));
}

export function formatImportedEndpointPolicy(policy: ImportedEndpointPolicy): string {
  return policy.anyOf.map(alternative => alternative.join(' + ')).join(' or ');
}

// ---------------------------------------------------------------------------
// Workspace mode
// ---------------------------------------------------------------------------

export function categoryLinkPolicyPath(workingDir: string): string {
  return path.join(workingDir, CATEGORY_LINK_POLICY_FILE);
}

/** Read the mode; a missing or empty file means the default `warn`. A malformed file throws. */
export function readCategoryLinkPolicyMode(workingDir: string): CategoryLinkPolicyMode {
  let text: string;
  try {
    text = fs.readFileSync(categoryLinkPolicyPath(workingDir), 'utf-8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') return DEFAULT_CATEGORY_LINK_POLICY_MODE;
    throw error;
  }
  let data: unknown;
  try {
    data = parseYaml(text, { maxAliasCount: 0 });
  } catch (error) {
    throw new Error(`${CATEGORY_LINK_POLICY_FILE} is not valid YAML: ${error instanceof Error ? error.message : String(error)}`);
  }
  if (data === null || data === undefined) return DEFAULT_CATEGORY_LINK_POLICY_MODE;
  if (typeof data !== 'object' || Array.isArray(data)
    || Object.keys(data).some(key => key !== 'mode')
    || !isCategoryLinkPolicyMode((data as { mode?: unknown }).mode)) {
    throw new Error(`${CATEGORY_LINK_POLICY_FILE} must contain only "mode: off | warn | enforce"`);
  }
  return (data as { mode: CategoryLinkPolicyMode }).mode;
}

export function writeCategoryLinkPolicyMode(workingDir: string, mode: CategoryLinkPolicyMode): void {
  if (!isCategoryLinkPolicyMode(mode)) throw new Error(`Unknown category link policy mode '${String(mode)}'; use off, warn or enforce`);
  const file = categoryLinkPolicyPath(workingDir);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, [
    '# Category link policy for links to imported elements: off, warn or enforce.',
    '# warn (the default) creates violating links and reports them; enforce refuses them.',
    `mode: ${mode}`,
    '',
  ].join('\n'), 'utf-8');
}

const boundWorkspaces = new WeakMap<object, string>();

/** The workspace service binds the open workspace's root to its DB handle. */
export function bindCategoryLinkPolicyWorkspace(db: object, workingDir: string | null): void {
  if (workingDir) boundWorkspaces.set(dbModuleOwner(db), workingDir);
  else boundWorkspaces.delete(dbModuleOwner(db));
}

/** The mode of the workspace bound to `db`; the default when none is bound. */
export function categoryLinkPolicyModeFor(db: object): CategoryLinkPolicyMode {
  // A transaction or exclusive-scope facade stands for its DB module.
  const workingDir = boundWorkspaces.get(dbModuleOwner(db));
  return workingDir ? readCategoryLinkPolicyMode(workingDir) : DEFAULT_CATEGORY_LINK_POLICY_MODE;
}

/** For boundary repair: a malformed mode file must not drop links, so it reads as `warn`. */
export function categoryLinkPolicyModeOrWarn(workingDir: string | undefined, onError?: (message: string) => void): CategoryLinkPolicyMode {
  if (!workingDir) return DEFAULT_CATEGORY_LINK_POLICY_MODE;
  try {
    return readCategoryLinkPolicyMode(workingDir);
  } catch (error) {
    onError?.(error instanceof Error ? error.message : String(error));
    return 'warn';
  }
}

// ---------------------------------------------------------------------------
// Policy and category lookup
// ---------------------------------------------------------------------------

export interface ResolvedEndpointPolicy {
  policy: ImportedEndpointPolicy;
  /** False when the slot declares no policy and the `ucm:Element` default applies. */
  declared: boolean;
}

/** The policy of `relationship` in a profile metadata snapshot. */
export function endpointPolicyFromMetadata(metadata: unknown, relationship: string, metamodel = 'metamodel'): ResolvedEndpointPolicy {
  const slots = (metadata as { slots?: unknown } | null | undefined)?.slots;
  const slot = Array.isArray(slots)
    ? (slots as Array<{ name?: unknown; importedEndpoint?: unknown }>).find(entry => entry?.name === relationship)
    : undefined;
  if (slot?.importedEndpoint === undefined) return { policy: DEFAULT_IMPORTED_ENDPOINT_POLICY, declared: false };
  return {
    policy: parseImportedEndpointPolicy(slot.importedEndpoint, `${metamodel}.${relationship}.${IMPORTED_ENDPOINT_ANNOTATION}`),
    declared: true,
  };
}

/** Resolves policies from the stored profile metadata, once per metamodel. */
export class EndpointPolicyResolver {
  private readonly metadata = new Map<string, Promise<unknown>>();

  constructor(private readonly db: PolicyQueryRunner) {}

  async resolve(metamodel: string, relationship: string): Promise<ResolvedEndpointPolicy> {
    let pending = this.metadata.get(metamodel);
    if (!pending) {
      pending = this.db.runQuery(
        'MATCH (m:RIA_META_Metamodel) WHERE m.name = $metamodel RETURN m.profile_metadata AS metadata',
        { metamodel },
      ).then(rows => {
        const raw = rows[0]?.metadata;
        if (typeof raw !== 'string' || raw.length === 0) return null;
        try {
          return JSON.parse(raw) as unknown;
        } catch {
          throw new Error(`Metamodel '${metamodel}' has an invalid profile metadata snapshot`);
        }
      });
      this.metadata.set(metamodel, pending);
    }
    return endpointPolicyFromMetadata(await pending, relationship, metamodel);
  }
}

export interface EndpointCategories {
  /** The namespace has a UCM categorization (a rule snapshot). */
  categorized: boolean;
  /** UCM categories per node ID, sorted. Nodes without rows are absent. */
  categories: Map<number, string[]>;
}

/** UCM categories of the given nodes of one namespace. */
export async function ucmCategoriesFor(db: PolicyQueryRunner, namespace: string, nodeIds: readonly number[]): Promise<EndpointCategories> {
  const snapshot = await db.runQuery(
    'MATCH (s:RIA_UNIV_CategorizationSnapshot) WHERE s.namespace = $namespace RETURN count(s) AS cnt',
    { namespace },
  );
  const categorized = Number(snapshot[0]?.cnt ?? 0) > 0;
  const categories = new Map<number, string[]>();
  if (!categorized || nodeIds.length === 0) return { categorized, categories };
  // Category links are members of their namespace's engine namespace
  // (docs/knowledge/persistence/native-namespaces.md); a namespace without a
  // row has no links.
  const engineNamespace = await findEngineNamespace(db, namespace);
  if (engineNamespace === null) return { categorized, categories };
  const rows = await db.runQuery(
    `MATCH (l:RIA_UNIV_CategoryLink ${inNamespace(engineNamespace)})
     WHERE l.category_metamodel = $metamodel AND l.node_id IN $ids
     RETURN l.node_id AS id, l.category AS category`,
    { metamodel: UCM_METAMODEL, ids: [...new Set(nodeIds)] },
  );
  for (const row of rows) {
    const id = Number(row.id);
    const list = categories.get(id) ?? [];
    list.push(String(row.category));
    categories.set(id, list);
  }
  for (const list of categories.values()) list.sort();
  return { categorized, categories };
}

// ---------------------------------------------------------------------------
// Evaluation of one link
// ---------------------------------------------------------------------------

export interface CrossNsLinkInput {
  relationship: string;
  metamodel: string;
  sourceNamespace: string;
  targetNamespace: string;
  sourceNodeId: number;
  targetNodeId: number;
}

export interface LinkPolicyEvaluation {
  /** False when neither endpoint is in an imported namespace. */
  applicable: boolean;
  satisfied: boolean;
  reason?: 'violated' | 'uncategorized';
  policy: ImportedEndpointPolicy;
  declared: boolean;
  importedNamespace?: string;
  importedNodeId?: number;
  categories: string[];
}

async function namespaceRoles(db: PolicyQueryRunner, names: readonly string[]): Promise<Map<string, string>> {
  const rows = await db.runQuery(
    'MATCH (n:RIA_UNIV_Namespace) WHERE n.name IN $names RETURN n.name AS name, n.namespace_role AS role',
    { names: [...new Set(names)] },
  );
  return new Map(rows.map(row => [String(row.name), String(row.role ?? '')]));
}

/** Decide a link from its policy and the categories of its imported endpoint. */
export function decideLinkPolicy(
  resolved: ResolvedEndpointPolicy,
  endpoint: { categorized: boolean; categories: readonly string[] },
): Pick<LinkPolicyEvaluation, 'satisfied' | 'reason'> {
  if (!endpoint.categorized) return { satisfied: false, reason: 'uncategorized' };
  return satisfiesImportedEndpointPolicy(resolved.policy, endpoint.categories)
    ? { satisfied: true }
    : { satisfied: false, reason: 'violated' };
}

export async function evaluateCrossNsLink(
  db: PolicyQueryRunner,
  link: CrossNsLinkInput,
  resolver = new EndpointPolicyResolver(db),
): Promise<LinkPolicyEvaluation> {
  const roles = await namespaceRoles(db, [link.sourceNamespace, link.targetNamespace]);
  const sourceImported = roles.get(link.sourceNamespace) === 'imported';
  const targetImported = roles.get(link.targetNamespace) === 'imported';
  const resolved = await resolver.resolve(link.metamodel, link.relationship);
  if (sourceImported === targetImported) {
    return { applicable: false, satisfied: true, ...resolved, categories: [] };
  }
  const importedNamespace = sourceImported ? link.sourceNamespace : link.targetNamespace;
  const importedNodeId = sourceImported ? link.sourceNodeId : link.targetNodeId;
  const found = await ucmCategoriesFor(db, importedNamespace, [importedNodeId]);
  const categories = found.categories.get(importedNodeId) ?? [];
  return {
    applicable: true,
    ...decideLinkPolicy(resolved, { categorized: found.categorized, categories }),
    ...resolved,
    importedNamespace,
    importedNodeId,
    categories,
  };
}

/** A user-facing description of a failed evaluation. */
export function describeLinkPolicyFailure(
  relationship: string,
  evaluation: Pick<LinkPolicyEvaluation, 'reason' | 'policy' | 'categories' | 'importedNamespace'> & { importedLabel?: string },
): string {
  const policy = formatImportedEndpointPolicy(evaluation.policy);
  const element = evaluation.importedLabel ? `'${evaluation.importedLabel}'` : 'the imported element';
  if (evaluation.reason === 'uncategorized') {
    return `Namespace '${evaluation.importedNamespace ?? ''}' has no UCM categorization, so ${element} cannot be checked against the '${relationship}' category policy (${policy}); re-import it with categorization rules.`;
  }
  const held = evaluation.categories.length > 0 ? evaluation.categories.join(', ') : 'no categories';
  return `${element} in '${evaluation.importedNamespace ?? ''}' has ${held}, which does not satisfy the '${relationship}' category policy (${policy}).`;
}

// ---------------------------------------------------------------------------
// Violation check over existing links
// ---------------------------------------------------------------------------

function stablePathOf(raw: unknown): string {
  try {
    const attributes = JSON.parse(String(raw ?? '{}')) as Record<string, unknown>;
    return typeof attributes.stable_path === 'string' ? attributes.stable_path : '';
  } catch {
    return '';
  }
}

/**
 * Evaluate every cross-namespace link with exactly one imported endpoint,
 * optionally only links touching `namespace`. Reserved (staging) namespaces
 * are skipped.
 */
export async function checkCategoryLinkPolicy(
  db: PolicyQueryRunner,
  options: { mode: CategoryLinkPolicyMode; namespace?: string },
): Promise<CategoryLinkPolicyReport> {
  const scoped = options.namespace !== undefined;
  const links = await db.runQuery(
    `MATCH (x:RIA_UNIV_CrossNSRelationshipInstance)
     ${scoped ? 'WHERE x.source_namespace = $namespace OR x.target_namespace = $namespace' : ''}
     RETURN x.edge_id AS edgeId, x.relationship AS relationship, x.metamodel AS metamodel,
            x.source_namespace AS sourceNamespace, x.target_namespace AS targetNamespace,
            x.source_node_id AS sourceNodeId, x.target_node_id AS targetNodeId`,
    scoped ? { namespace: options.namespace } : {},
  );
  const roleRows = await db.runQuery('MATCH (n:RIA_UNIV_Namespace) RETURN n.name AS name, n.namespace_role AS role');
  const roles = new Map(roleRows.map(row => [String(row.name), String(row.role ?? '')]));

  interface Candidate {
    edgeId: number; relationship: string; metamodel: string;
    authoredNamespace: string; authoredNodeId: number; importedNamespace: string; importedNodeId: number;
  }
  const candidates: Candidate[] = [];
  for (const row of links) {
    const source = String(row.sourceNamespace ?? '');
    const target = String(row.targetNamespace ?? '');
    if (isReservedNamespaceName(source) || isReservedNamespaceName(target)) continue;
    const sourceImported = roles.get(source) === 'imported';
    const targetImported = roles.get(target) === 'imported';
    if (sourceImported === targetImported) continue;
    candidates.push({
      edgeId: Number(row.edgeId),
      relationship: String(row.relationship ?? ''),
      metamodel: String(row.metamodel ?? ''),
      authoredNamespace: sourceImported ? target : source,
      authoredNodeId: Number(sourceImported ? row.targetNodeId : row.sourceNodeId),
      importedNamespace: sourceImported ? source : target,
      importedNodeId: Number(sourceImported ? row.sourceNodeId : row.targetNodeId),
    });
  }

  const byNamespace = new Map<string, number[]>();
  for (const candidate of candidates) {
    const ids = byNamespace.get(candidate.importedNamespace) ?? [];
    ids.push(candidate.importedNodeId);
    byNamespace.set(candidate.importedNamespace, ids);
  }
  const endpointCategories = new Map<string, EndpointCategories>();
  for (const [namespace, ids] of byNamespace) endpointCategories.set(namespace, await ucmCategoriesFor(db, namespace, ids));

  const resolver = new EndpointPolicyResolver(db);
  const undeclared = new Set<string>();
  const failed: Array<Omit<CategoryLinkPolicyViolation, 'importedStablePath'>> = [];
  for (const candidate of candidates) {
    const resolved = await resolver.resolve(candidate.metamodel, candidate.relationship);
    if (!resolved.declared) undeclared.add(`${candidate.metamodel}.${candidate.relationship}`);
    const found = endpointCategories.get(candidate.importedNamespace)!;
    const categories = found.categories.get(candidate.importedNodeId) ?? [];
    const decision = decideLinkPolicy(resolved, { categorized: found.categorized, categories });
    if (decision.satisfied) continue;
    failed.push({
      ...candidate,
      categories,
      policy: resolved.policy,
      policyDeclared: resolved.declared,
      reason: decision.reason!,
    });
  }

  const paths = new Map<number, string>();
  const ids = [...new Set(failed.map(entry => entry.importedNodeId))];
  if (ids.length > 0) {
    const rows = await db.runQuery(
      'MATCH (ci:RIA_UNIV_ConceptInstance) WHERE ci.node_id IN $ids RETURN ci.node_id AS id, ci.attributes AS attributes',
      { ids },
    );
    for (const row of rows) paths.set(Number(row.id), stablePathOf(row.attributes));
  }
  const violations: CategoryLinkPolicyViolation[] = failed
    .map(entry => ({ ...entry, importedStablePath: paths.get(entry.importedNodeId) ?? '' }))
    .sort((a, b) =>
      a.authoredNamespace.localeCompare(b.authoredNamespace)
      || a.relationship.localeCompare(b.relationship)
      || a.importedNamespace.localeCompare(b.importedNamespace)
      || a.importedStablePath.localeCompare(b.importedStablePath)
      || a.edgeId - b.edgeId);
  return {
    mode: options.mode,
    checkedLinks: candidates.length,
    violations,
    undeclaredPolicies: [...undeclared].sort(),
  };
}
