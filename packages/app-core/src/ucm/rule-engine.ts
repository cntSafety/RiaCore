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
import type { LinkMLSchema } from '../importers/import-write-service.js';
import { compileBatchSchemaIndex, type BatchSchemaIndex } from '../importers/batch-validation.js';
import { compileLinearPattern } from './linear-pattern.js';
import { UCM_VERSION, isUcmElementTerm, isUcmRelationshipTerm, ucmDisjointConflicts, type UcmNormalizedAttributes } from './vocabulary.js';
import { type ConceptRule, type RulePredicate, type RuleProjection, type UcmRuleSet, ucmVersionSatisfies, ruleDigest } from './rules.js';

export interface UcmDiagnostic { level: 'error' | 'warning'; code: string; message: string; version?: number; ruleId?: string }
export interface UcmRuleValidation { ok: boolean; diagnostics: UcmDiagnostic[]; coverage: Record<number, string[]> }
export interface UcmSchemaVersion { version: number; schema: LinkMLSchema; generatedAttributeTargets?: readonly string[] }
const owns = (object: Record<string, unknown>, name: string) => Object.hasOwn(object, name);
function conceptMatches(index: BatchSchemaIndex, actual: string, expected: string, descendants = false): boolean {
  return actual === expected || (descendants && !!index.concepts.get(actual)?.selfAndAncestors.has(expected));
}
export function predicateAttributes(value: RulePredicate): string[] {
  if ('attr' in value) return [value.attr];
  if ('not' in value) return predicateAttributes(value.not);
  return ('all' in value ? value.all : value.any).flatMap(predicateAttributes);
}
function projections(value: RuleProjection, visit: (expression: RuleProjection) => void): void {
  visit(value);
  if ('firstOf' in value) value.firstOf.forEach(item => projections(item, visit));
  if ('when' in value && value.else) projections(value.else, visit);
}
/** Detect simple mutually exclusive attribute guards without pretending to solve regex satisfiability. */
function disjointGuards(left: RulePredicate | undefined, right: RulePredicate | undefined): boolean {
  const constraints = (predicate: RulePredicate | undefined): Map<string, unknown[]> => {
    if (!predicate) return new Map();
    if ('all' in predicate) {
      const result = new Map<string, unknown[]>();
      for (const part of predicate.all) for (const [key, values] of constraints(part)) {
        result.set(key, result.has(key) ? result.get(key)!.filter(item => values.some(value => Object.is(value, item))) : values);
      }
      return result;
    }
    return 'eq' in predicate ? new Map([[predicate.attr, [predicate.eq]]]) : 'in' in predicate ? new Map([[predicate.attr, predicate.in]]) : new Map();
  };
  const a = constraints(left), b = constraints(right);
  return [...a].some(([key, values]) => b.has(key) && !values.some(item => b.get(key)!.some(other => Object.is(item, other))));
}

/** All declared writable schema versions are checked, not just the newest descriptor. */
export function validateUcmRuleSet(rules: UcmRuleSet, schemas: readonly UcmSchemaVersion[], writtenVersions = schemas.map(item => item.version), ucmVersion = UCM_VERSION): UcmRuleValidation {
  const diagnostics: UcmDiagnostic[] = [];
  const coverage: Record<number, string[]> = {};
  const report = (level: 'error' | 'warning', code: string, message: string, version?: number, ruleId?: string) => diagnostics.push({ level, code, message, ...(version === undefined ? {} : { version }), ...(ruleId ? { ruleId } : {}) });
  if (!ucmVersionSatisfies(ucmVersion, rules.ucm)) report('error', 'ucm-version', `Rule UCM range '${rules.ucm}' does not cover ${ucmVersion}; a core term map is required.`);
  for (const version of writtenVersions) if (!rules.metamodel.versions.includes(version) || !schemas.some(item => item.version === version)) report('error', 'missing-version', `Rules and descriptors must cover written metamodel version ${version}.`, version);
  for (const version of rules.metamodel.versions) if (!schemas.some(item => item.version === version)) report('error', 'missing-schema', `No descriptor for declared rule metamodel version ${version}.`, version);
  for (const rule of [...rules.concepts, ...rules.relationships]) {
    const relationship = 'relationship' in rule.match;
    for (const term of [...rule.assign ?? [], ...rule.exclude ?? []]) if (!(relationship ? isUcmRelationshipTerm(term) : isUcmElementTerm(term))) report('error', 'unknown-term', `Unknown ${relationship ? 'relationship' : 'element'} category '${term}'.`, undefined, rule.id);
    if (!relationship && ucmDisjointConflicts((rule.assign ?? []).filter(term => !rule.exclude?.includes(term))).length) report('error', 'disjoint', 'One rule assigns mutually disjoint categories.', undefined, rule.id);
  }
  for (const item of schemas.filter(entry => rules.metamodel.versions.includes(entry.version))) {
    const { version, schema, generatedAttributeTargets = [] } = item;
    const index = compileBatchSchemaIndex(schema);
    // A generated base descriptor (targets declared) cannot list the concepts and slots its
    // generator adds; unknown names are deferred to the strict effective-schema validation
    // that runs before the first batch. Shipped base versions stay immutable (WP9).
    const generatedBase = item.generatedAttributeTargets !== undefined;
    const unknownName = (code: string, message: string, ruleId?: string) => report(generatedBase ? 'warning' : 'error', generatedBase ? 'generated-name' : code, generatedBase ? `${message} Deferred to the generated effective schema.` : message, version, ruleId);
    const extensible = (name: string) => generatedAttributeTargets.some(target => target === name || target.startsWith('subtypes:') && conceptMatches(index, name, target.slice(9), true));
    for (const target of generatedAttributeTargets) if (!index.concepts.has(target.startsWith('subtypes:') ? target.slice(9) : target)) report('error', 'unknown-extension-target', `Unknown generated attribute target '${target}'.`, version);
    const possible = new Map<string, ConceptRule[]>();
    const allAttributes = new Set(['stable_path', ...[...index.concepts.values()].flatMap(item => [...item.attributes.keys()])]);
    for (const expression of Object.values(rules.project ?? {})) projections(expression, item => {
      if ('attr' in item && !allAttributes.has(item.attr)) report(generatedAttributeTargets.length ? 'warning' : 'error', generatedAttributeTargets.length ? 'generated-attribute' : 'unknown-attribute', `Projection attribute '${item.attr}' requires validation against the generated effective schema.`, version);
      if ('when' in item && !index.concepts.has(item.when.concept)) unknownName('unknown-concept', `Unknown projection condition concept '${item.when.concept}'.`);
    });
    for (const rule of rules.concepts) {
      if (!index.concepts.has(rule.match.concept)) { unknownName('unknown-concept', `Unknown concept '${rule.match.concept}'.`, rule.id); continue; }
      const matched = [...index.concepts.keys()].filter(name => conceptMatches(index, name, rule.match.concept, rule.match.includeSubtypes));
      for (const attribute of rule.match.where ? predicateAttributes(rule.match.where) : []) {
        const missing = matched.filter(name => attribute !== 'stable_path' && !index.concepts.get(name)!.attributes.has(attribute));
        if (missing.length) report(missing.every(extensible) ? 'warning' : 'error', missing.every(extensible) ? 'generated-attribute' : 'unknown-attribute', `Predicate attribute '${attribute}' is not declared on every matched concept; generated extensions require effective-schema validation.`, version, rule.id);
      }
      for (const expression of Object.values({ ...rules.project, ...rule.project })) projections(expression, item => {
        if ('attr' in item && !allAttributes.has(item.attr)) report(generatedAttributeTargets.length ? 'warning' : 'error', generatedAttributeTargets.length ? 'generated-attribute' : 'unknown-attribute', `Projection attribute '${item.attr}' requires validation against the generated effective schema.`, version, rule.id);
        if ('when' in item && !index.concepts.has(item.when.concept)) unknownName('unknown-concept', `Unknown projection condition concept '${item.when.concept}'.`, rule.id);
      });
      for (const name of matched) possible.set(name, [...possible.get(name) ?? [], rule]);
    }
    for (const rule of rules.relationships) {
      if (rule.match.relationship !== '*' && !index.relationships.has(rule.match.relationship)) unknownName('unknown-relationship', `Unknown relationship '${rule.match.relationship}'.`, rule.id);
      for (const endpoint of [rule.match.sourceConcept, rule.match.targetConcept]) if (endpoint && !index.concepts.has(endpoint)) unknownName('unknown-concept', `Unknown relationship endpoint concept '${endpoint}'.`, rule.id);
    }
    for (const [name, sequence] of possible) {
      for (let i = 0; i < sequence.length; i++) for (let j = i + 1; j < sequence.length; j++) {
        const a = sequence[i], b = sequence[j];
        if (a.final || disjointGuards(a.match.where, b.match.where)) continue;
        const left = (a.assign ?? []).filter(term => !a.exclude?.includes(term) && !b.exclude?.includes(term));
        if (!ucmDisjointConflicts([...left, ...(b.assign ?? []).filter(term => !b.exclude?.includes(term))]).length) continue;
        if (sequence.slice(i + 1, j).some(rule => !rule.match.where && (rule.final || left.every(term => rule.exclude?.includes(term))))) continue;
        const uncertain = !!a.match.where || !!b.match.where;
        report(uncertain ? 'warning' : 'error', uncertain ? 'possible-disjoint' : 'disjoint', `Rules '${a.id}' and '${b.id}' may assign disjoint categories to '${name}'; runtime conflicts are refused.`, version, b.id);
      }
    }
    coverage[version] = [...index.concepts].filter(([name, concept]) => !concept.abstract && !possible.has(name)).map(([name]) => name).sort();
    if (coverage[version].length) report('warning', 'coverage', `${coverage[version].length} concrete concept(s) are not reached by a rule and become Uncategorized.`, version);
  }
  return { ok: !diagnostics.some(item => item.level === 'error'), diagnostics, coverage };
}

export function compileUcmPredicate(predicate: RulePredicate): (attributes: Record<string, unknown>) => boolean {
  if ('all' in predicate) { const parts = predicate.all.map(compileUcmPredicate); return attributes => parts.every(part => part(attributes)); }
  if ('any' in predicate) { const parts = predicate.any.map(compileUcmPredicate); return attributes => parts.some(part => part(attributes)); }
  if ('not' in predicate) { const part = compileUcmPredicate(predicate.not); return attributes => !part(attributes); }
  const attribute = predicate.attr;
  if ('exists' in predicate) return attributes => (owns(attributes, attribute) && attributes[attribute] !== null && attributes[attribute] !== undefined) === predicate.exists;
  if ('eq' in predicate) return attributes => owns(attributes, attribute) && Object.is(attributes[attribute], predicate.eq);
  if ('ne' in predicate) return attributes => !owns(attributes, attribute) || !Object.is(attributes[attribute], predicate.ne);
  if ('in' in predicate) { const values = new Set(predicate.in); return attributes => owns(attributes, attribute) && values.has(attributes[attribute] as never); }
  if ('startsWith' in predicate) return attributes => owns(attributes, attribute) && typeof attributes[attribute] === 'string' && (attributes[attribute] as string).startsWith(predicate.startsWith);
  const matches = compileLinearPattern(predicate.matches);
  return attributes => owns(attributes, attribute) && typeof attributes[attribute] === 'string' && matches(attributes[attribute] as string);
}
function projectValue(expression: RuleProjection, concept: string, attributes: Record<string, unknown>, index: BatchSchemaIndex): unknown {
  if ('attr' in expression) return owns(attributes, expression.attr) ? attributes[expression.attr] : undefined;
  if ('when' in expression) return conceptMatches(index, concept, expression.when.concept, expression.when.includeSubtypes) ? expression.value : expression.else ? projectValue(expression.else, concept, attributes, index) : undefined;
  if ('value' in expression) return expression.value;
  if ('concept' in expression) return concept;
  for (const item of expression.firstOf) { const value = projectValue(item, concept, attributes, index); if (value !== undefined && value !== null && value !== '') return value; }
  return undefined;
}
export interface UcmEvaluation { categories: string[]; normalizedAttributes: UcmNormalizedAttributes; matchedRuleIds: string[] }
export interface UcmCompiledRules {
  digest: string;
  concept(concept: string, attributes: Record<string, unknown>): UcmEvaluation;
  relationship(relationship: string, sourceConcept: string, targetConcept: string): UcmEvaluation;
}
/** Compilation happens once per effective schema/generation; evaluation is pure. */
export function compileUcmRules(rules: UcmRuleSet, schema: LinkMLSchema): UcmCompiledRules {
  const index = compileBatchSchemaIndex(schema);
  const compiled = new Map([...index.concepts].map(([name]) => [name, rules.concepts.filter(rule => conceptMatches(index, name, rule.match.concept, rule.match.includeSubtypes))
    .map(rule => ({ rule, test: rule.match.where ? compileUcmPredicate(rule.match.where) : () => true }))]));
  // Keyed exactly as compileBatchSchemaIndex keys relationships, so validation and evaluation agree.
  const containment = new Map(Object.entries(schema.slots ?? {}).map(([key, slot]) => [slot?.name ?? key, slot?.is_containment === true]));
  return {
    digest: ruleDigest(rules),
    concept(concept, attributes) {
      if (!index.concepts.has(concept)) throw new Error(`Categorizer encountered unknown concept '${concept}'.`);
      const categories = new Set<string>();
      const normalizedAttributes: UcmNormalizedAttributes = {};
      const matchedRuleIds: string[] = [];
      const project = (mapping: typeof rules.project) => {
        for (const [key, expression] of Object.entries(mapping ?? {})) {
          const value = projectValue(expression, concept, attributes, index);
          if (value === undefined || value === null) continue;
          if (!['string', 'number', 'boolean'].includes(typeof value)) throw new Error(`Normalized '${key}' is not scalar.`);
          Object.defineProperty(normalizedAttributes, key, { value: String(value), enumerable: true, configurable: true, writable: true });
        }
      };
      project(rules.project);
      for (const { rule, test } of compiled.get(concept)!) {
        if (!test(attributes)) continue;
        matchedRuleIds.push(rule.id);
        for (const category of rule.assign ?? []) categories.add(category);
        for (const category of rule.exclude ?? []) categories.delete(category);
        project(rule.project);
        if (rule.final) break;
      }
      if (!categories.size) categories.add(rules.unmatched);
      const conflicts = ucmDisjointConflicts(categories);
      if (conflicts.length) throw new Error(`UCM disjointness violation on '${concept}': ${conflicts.map(pair => pair.join('/')).join(', ')}.`);
      if (categories.has('ucm:Uncategorized') && categories.size > 1) throw new Error('Uncategorized cannot be combined with assigned categories.');
      return { categories: [...categories].sort(), normalizedAttributes, matchedRuleIds };
    },
    relationship(relationship, sourceConcept, targetConcept) {
      const isContainment = containment.get(relationship);
      if (isContainment === undefined) throw new Error(`Categorizer encountered unknown relationship '${relationship}'.`);
      const categories = new Set<string>(), matchedRuleIds: string[] = [];
      for (const rule of rules.relationships) {
        const match = rule.match;
        if (match.relationship !== '*' && match.relationship !== relationship) continue;
        if (match.containment !== undefined && isContainment !== match.containment) continue;
        if (match.sourceConcept && !conceptMatches(index, sourceConcept, match.sourceConcept, match.includeSubtypes)) continue;
        if (match.targetConcept && !conceptMatches(index, targetConcept, match.targetConcept, match.includeSubtypes)) continue;
        matchedRuleIds.push(rule.id);
        for (const category of rule.assign ?? []) categories.add(category);
        for (const category of rule.exclude ?? []) categories.delete(category);
        if (rule.final) break;
      }
      return { categories: [...categories].sort(), normalizedAttributes: {}, matchedRuleIds };
    },
  };
}
