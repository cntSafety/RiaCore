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
/** Bounded declarative categorization data; executable expressions are never accepted. */
import { createHash } from 'node:crypto';
import { parseDocument } from 'yaml';
import { z } from 'zod';
import { canonicalJson } from '../importers/schema-identity.js';
import { compareImporterVersions, importerVersionOrderProblem } from '../importers/importer-version.js';
import { compileLinearPattern } from './linear-pattern.js';
import { UCM_NORMALIZED_ATTRIBUTES, type UcmNormalizedAttributes } from './vocabulary.js';

export type RuleScalar = string | number | boolean | null;
export type RulePredicate = { all: RulePredicate[] } | { any: RulePredicate[] } | { not: RulePredicate }
  | { attr: string; eq: RuleScalar } | { attr: string; ne: RuleScalar } | { attr: string; in: RuleScalar[] }
  | { attr: string; exists: boolean } | { attr: string; startsWith: string } | { attr: string; matches: string };
export type RuleProjection = { attr: string } | { value: RuleScalar } | { concept: true }
  | { firstOf: RuleProjection[] } | { when: { concept: string; includeSubtypes?: boolean }; value: RuleScalar; else?: RuleProjection };
export type RuleProject = Partial<Record<keyof UcmNormalizedAttributes, RuleProjection>>;
export interface ConceptRule {
  id: string;
  match: { concept: string; includeSubtypes?: boolean; where?: RulePredicate };
  assign?: string[]; exclude?: string[]; final?: boolean; project?: RuleProject;
}
export interface RelationshipRule {
  id: string;
  match: { relationship: string; containment?: boolean; sourceConcept?: string; targetConcept?: string; includeSubtypes?: boolean };
  assign?: string[]; exclude?: string[]; final?: boolean;
}
export interface UcmRuleSet {
  ucm: string;
  metamodel: { name: string; versions: number[] };
  concepts: ConceptRule[];
  relationships: RelationshipRule[];
  project?: RuleProject;
  unmatched: 'ucm:Uncategorized';
}
export interface UcmRuleOverlay {
  importer: string; metamodelVersions: number[];
  override: ConceptRule[]; disable: string[]; add: ConceptRule[];
  relationships?: { override: RelationshipRule[]; disable: string[]; add: RelationshipRule[] };
}
const name = z.string().min(1).max(256);
const identifier = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/);
const scalar = z.union([z.string().max(65536), z.number().finite(), z.boolean(), z.null()]);
const predicate: z.ZodType<RulePredicate> = z.lazy(() => z.union([
  z.object({ all: z.array(predicate).min(1).max(128) }).strict(),
  z.object({ any: z.array(predicate).min(1).max(128) }).strict(),
  z.object({ not: predicate }).strict(),
  z.object({ attr: name, eq: scalar }).strict(), z.object({ attr: name, ne: scalar }).strict(),
  z.object({ attr: name, in: z.array(scalar).min(1).max(4096) }).strict(),
  z.object({ attr: name, exists: z.boolean() }).strict(),
  z.object({ attr: name, startsWith: z.string().max(4096) }).strict(),
  z.object({ attr: name, matches: z.string().max(256).superRefine((value, context) => {
    try { compileLinearPattern(value); } catch (error) { context.addIssue({ code: 'custom', message: String(error) }); }
  }) }).strict(),
]));
const projection: z.ZodType<RuleProjection> = z.lazy(() => z.union([
  z.object({ attr: name }).strict(), z.object({ value: scalar }).strict(), z.object({ concept: z.literal(true) }).strict(),
  z.object({ firstOf: z.array(projection).min(1).max(16) }).strict(),
  z.object({ when: z.object({ concept: name, includeSubtypes: z.boolean().optional() }).strict(), value: scalar, else: projection.optional() }).strict(),
]));
const project = z.record(z.string(), projection).superRefine((value, context) => {
  for (const key of Object.keys(value)) if (!(UCM_NORMALIZED_ATTRIBUTES as readonly string[]).includes(key)) context.addIssue({ code: 'custom', message: `Unknown normalized attribute '${key}'.` });
});
const conceptRule = z.object({ id: identifier, match: z.object({ concept: name, includeSubtypes: z.boolean().optional(), where: predicate.optional() }).strict(),
  assign: z.array(name).max(32).optional(), exclude: z.array(name).max(32).optional(), final: z.boolean().optional(), project: project.optional() }).strict();
const relationshipRule = z.object({ id: identifier, match: z.object({ relationship: name, containment: z.boolean().optional(), sourceConcept: name.optional(), targetConcept: name.optional(), includeSubtypes: z.boolean().optional() }).strict(),
  assign: z.array(name).max(32).optional(), exclude: z.array(name).max(32).optional(), final: z.boolean().optional() }).strict();
const versions = z.array(z.number().int().min(1).max(Number.MAX_SAFE_INTEGER)).min(1).max(256);
const rules = z.object({ ucm: z.string().min(1).max(256), metamodel: z.object({ name, versions }).strict(),
  concepts: z.array(conceptRule).max(2048).default([]), relationships: z.array(relationshipRule).max(2048).default([]),
  project: project.optional(), unmatched: z.literal('ucm:Uncategorized').default('ucm:Uncategorized') }).strict();
const overlay = z.object({ importer: name, metamodelVersions: versions,
  override: z.array(conceptRule).max(2048).default([]), disable: z.array(identifier).max(2048).default([]), add: z.array(conceptRule).max(2048).default([]),
  relationships: z.object({ override: z.array(relationshipRule).max(2048).default([]), disable: z.array(identifier).max(2048).default([]), add: z.array(relationshipRule).max(2048).default([]) }).strict().optional() }).strict();

export function assertBoundedRuleData(value: unknown, budget = { nodes: 65536, depth: 20, string: 1024 * 1024 }): void {
  let nodes = 0;
  const parents = new Set<object>();
  const visit = (entry: unknown, depth: number) => {
    if (++nodes > budget.nodes || depth > budget.depth) throw new Error('UCM rule data exceeds its structural budget.');
    if (typeof entry === 'string' && entry.length > budget.string) throw new Error('UCM rule string exceeds its budget.');
    if (['function', 'symbol', 'bigint'].includes(typeof entry) || typeof entry === 'number' && !Number.isFinite(entry)) throw new Error('UCM rule data must contain JSON values.');
    if (entry && typeof entry === 'object') {
      if (parents.has(entry)) throw new Error('UCM rule data must not contain cycles.');
      if (!(Array.isArray(entry) ? [Array.prototype, null] : [Object.prototype, null]).includes(Object.getPrototypeOf(entry))) throw new Error('UCM rule data must contain plain objects.');
      parents.add(entry);
      for (const key of Reflect.ownKeys(entry)) {
        if (typeof key !== 'string') throw new Error('UCM rule data must not contain symbol keys.');
        const property = Object.getOwnPropertyDescriptor(entry, key)!;
        if (!('value' in property)) throw new Error('UCM rule data must not contain accessors.');
        visit(property.value, depth + 1);
      }
      parents.delete(entry);
    }
  };
  visit(value, 0);
}
function data(input: unknown): unknown {
  if (typeof input !== 'string') { assertBoundedRuleData(input); return input; }
  if (Buffer.byteLength(input, 'utf8') > 2 * 1024 * 1024) throw new Error('UCM rule document exceeds 2 MiB.');
  const document = parseDocument(input, { uniqueKeys: true });
  if (document.errors.length || document.warnings.length) throw new Error([...document.errors, ...document.warnings].map(error => error.message).join('; '));
  const parsed = document.toJS({ maxAliasCount: 0 }) as unknown;
  assertBoundedRuleData(parsed);
  return parsed;
}
export function ruleDigest(value: unknown): string { return createHash('sha256').update(canonicalJson(value)).digest('hex'); }
function frozen<T>(value: T): T {
  if (value && typeof value === 'object') { for (const child of Object.values(value)) frozen(child); Object.freeze(value); }
  return value;
}
export function parseUcmRuleSet(input: unknown, options: { effective?: boolean } = {}): UcmRuleSet {
  const parsed = rules.parse(data(input)) as UcmRuleSet;
  ucmVersionSatisfies('0.1.0', parsed.ucm); // Validate the range independently of whether it currently matches.
  if (new Set(parsed.metamodel.versions).size !== parsed.metamodel.versions.length) throw new Error('Duplicate metamodel versions.');
  for (const list of [parsed.concepts, parsed.relationships]) {
    if (new Set(list.map(rule => rule.id)).size !== list.length) throw new Error('Duplicate UCM rule id.');
    if (!options.effective && list.some(rule => rule.id.startsWith('ws.'))) throw new Error('Importer rules cannot use the reserved ws. id prefix.');
  }
  return frozen(parsed);
}
export function parseUcmRuleOverlay(input: unknown): UcmRuleOverlay { return frozen(overlay.parse(data(input)) as UcmRuleOverlay); }

/** Deliberately explicit range grammar: comparator intersections, exact, ^x.y.z and ~x.y.z. */
export function ucmVersionSatisfies(version: string, range: string): boolean {
  if (importerVersionOrderProblem(version)) throw new Error('Invalid UCM version.');
  const tokens = range.trim().split(/\s+/);
  if (!range.trim() || tokens.length > 16) throw new Error('Invalid UCM range.');
  const checks = tokens.flatMap(token => {
    if (token === '*') return [true];
    const match = /^(>=|<=|>|<|=|\^|~)?(.+)$/.exec(token)!;
    const [, operation = '=', operand] = match;
    if (importerVersionOrderProblem(operand)) throw new Error(`Invalid UCM range operand '${token}'.`);
    const compare = compareImporterVersions(version, operand);
    if (operation === '^' || operation === '~') {
      const core = /^(\d+)\.(\d+)\.(\d+)$/.exec(operand);
      if (!core) throw new Error('UCM caret/tilde ranges require complete numeric x.y.z versions.');
      const values = core.slice(1).map(BigInt);
      const index = operation === '~' ? 1 : values[0] !== 0n ? 0 : values[1] !== 0n ? 1 : 2;
      values[index]++; for (let i = index + 1; i < 3; i++) values[i] = 0n;
      return [compare >= 0, compareImporterVersions(version, values.join('.')) < 0];
    }
    return [operation === '>=' ? compare >= 0 : operation === '<=' ? compare <= 0 : operation === '>' ? compare > 0 : operation === '<' ? compare < 0 : compare === 0];
  });
  return checks.every(Boolean);
}

export function applyUcmOverlay(base: UcmRuleSet, input: UcmRuleOverlay, importerId: string, metamodelVersion: number): { rules: UcmRuleSet; warnings: string[] } {
  if (input.importer !== importerId) throw new Error('Categorization overlay belongs to another importer.');
  const apply = <T extends { id: string }>(original: T[], replacement: T[], disabled: string[], added: T[]): T[] => {
    const known = new Set(original.map(rule => rule.id));
    if (new Set(replacement.map(rule => rule.id)).size !== replacement.length || new Set(added.map(rule => rule.id)).size !== added.length || new Set(disabled).size !== disabled.length) throw new Error('Duplicate overlay rule id.');
    for (const id of [...replacement.map(rule => rule.id), ...disabled]) if (!known.has(id)) throw new Error(`Overlay refers to unknown rule '${id}'.`);
    if (added.some(rule => !rule.id.startsWith('ws.') || known.has(rule.id))) throw new Error('Added workspace rule ids must use ws. and be unique.');
    const byId = new Map(replacement.map(rule => [rule.id, rule]));
    return [...original.filter(rule => !disabled.includes(rule.id)).map(rule => byId.get(rule.id) ?? rule), ...added];
  };
  // Address errors are rejected even outside the overlay's active version set.
  const concepts = apply(base.concepts, input.override, input.disable, input.add);
  const relationships = input.relationships ? apply(base.relationships, input.relationships.override, input.relationships.disable, input.relationships.add) : base.relationships;
  if (!input.metamodelVersions.includes(metamodelVersion)) return { rules: base, warnings: [`Categorization overlay does not cover metamodel version ${metamodelVersion}; importer rules are unchanged.`] };
  return { rules: frozen({ ...base, concepts, relationships }), warnings: [] };
}
