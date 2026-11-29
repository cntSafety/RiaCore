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
 * Batch validation at the importer boundary (importer plug-in plan WP8,
 * proposal §3 "What the core checks on every batch").
 *
 * Importer code is untrusted once it runs out of process, so the core checks
 * every concept and relationship item against the run's effective schema
 * before it writes it. The checks are set and map lookups against an index
 * compiled once per run from the same LinkML schema the run registered:
 *
 * - the concept exists and is not abstract;
 * - attribute keys are declared for the concept (inherited ones included),
 *   scalar kinds match, required attributes are present;
 * - `stablePath` is non-empty and unique in the session's namespace (the
 *   namespace is fresh for the session, so session-local uniqueness is
 *   namespace uniqueness);
 * - the relationship exists, both endpoints resolve to concepts this session
 *   accepted, and they match the slot's domain and range under subtype closure.
 *
 * Each rule either rejects the item (it is not written), warns (it is written
 * and reported) or is off, per policy. Rejected items become diagnostics; when
 * more items are rejected than the policy's threshold, the validator throws and
 * the run fails. A relationship with an endpoint this run did not write cannot
 * be written whatever the policy says: under `warn` it is dropped and reported
 * without counting towards the threshold, under `reject` it counts.
 */

import type { ConceptBatch, ImportDiagnostic, RelationshipBatch } from '@riacore/app-contracts';
import type { LinkMLSchema } from './import-write-service.js';

/** Every check the boundary performs, by stable name. */
export const BATCH_RULES = [
  'unknown-concept',
  'abstract-concept',
  'empty-stable-path',
  'duplicate-stable-path',
  'unknown-attribute',
  'attribute-kind',
  'missing-required-attribute',
  'unknown-relationship',
  'dangling-endpoint',
  'domain-mismatch',
  'range-mismatch',
] as const;

export type BatchRule = typeof BATCH_RULES[number];
export type BatchRuleAction = 'reject' | 'warn' | 'off';

export interface BatchValidationPolicy {
  rules: Record<BatchRule, BatchRuleAction>;
  /**
   * The run fails once more than this many items were rejected. `0` fails on
   * the first rejection; `Infinity` never fails for rejections.
   */
  maxRejectedItems: number;
  /** Diagnostics kept per rule; the rest are counted only. */
  maxDiagnosticsPerRule: number;
}

/**
 * The default policy (plan WP8 decision log):
 *
 * - The structural rules reject, and the threshold is 0, so the first such
 *   item fails the run. Writing it would corrupt the namespace: a node that
 *   cannot be addressed or is ambiguous, an edge the metamodel does not
 *   define. No shipped importer produces one on the golden inputs.
 * - A dangling endpoint warns: the edge is dropped, as it always was, and now
 *   reported. Partial selections (element groups, file globs) leave
 *   references to elements outside the run by design.
 * - The attribute rules warn: the shipped importers write attributes their
 *   metamodels do not declare or type differently, and rejecting those items
 *   would change existing imports (plan stop condition 2).
 */
export const DEFAULT_BATCH_VALIDATION_POLICY: BatchValidationPolicy = {
  rules: {
    'unknown-concept': 'reject',
    'abstract-concept': 'reject',
    'empty-stable-path': 'reject',
    'duplicate-stable-path': 'reject',
    'unknown-attribute': 'warn',
    'attribute-kind': 'warn',
    'missing-required-attribute': 'warn',
    'unknown-relationship': 'reject',
    'dangling-endpoint': 'warn',
    'domain-mismatch': 'reject',
    'range-mismatch': 'reject',
  },
  maxRejectedItems: 0,
  maxDiagnosticsPerRule: 20,
};

/** Merge a partial policy over the default. */
export function batchValidationPolicy(
  overrides: { rules?: Partial<Record<BatchRule, BatchRuleAction>>; maxRejectedItems?: number; maxDiagnosticsPerRule?: number } = {},
): BatchValidationPolicy {
  return {
    rules: { ...DEFAULT_BATCH_VALIDATION_POLICY.rules, ...overrides.rules },
    maxRejectedItems: overrides.maxRejectedItems ?? DEFAULT_BATCH_VALIDATION_POLICY.maxRejectedItems,
    maxDiagnosticsPerRule: overrides.maxDiagnosticsPerRule ?? DEFAULT_BATCH_VALIDATION_POLICY.maxDiagnosticsPerRule,
  };
}

// ---------------------------------------------------------------------------
// Schema index
// ---------------------------------------------------------------------------

type ScalarKind = 'string' | 'integer' | 'number' | 'boolean' | 'any';

interface AttributeSpec {
  kind: ScalarKind;
  required: boolean;
  multivalued: boolean;
}

interface ConceptSpec {
  abstract: boolean;
  /** Declared and inherited attributes; a subclass declaration wins. */
  attributes: Map<string, AttributeSpec>;
  /** The concept and every `is_a` ancestor. */
  selfAndAncestors: Set<string>;
}

interface SlotSpec {
  /** Constrained only when it names a concept of the schema. */
  domain: string | null;
  range: string | null;
}

export interface BatchSchemaIndex {
  concepts: Map<string, ConceptSpec>;
  relationships: Map<string, SlotSpec>;
}

/** The core owns this attribute; it is valid on every concept. */
const CORE_ATTRIBUTES = new Set(['stable_path']);

const STRING_RANGES = new Set([
  'string', 'str', 'text', 'uri', 'uriorcurie', 'curie', 'ncname', 'objectidentifier',
  'nodeidentifier', 'date', 'datetime', 'time', 'date_or_datetime', 'jsonpointer', 'jsonpath', 'sparqlpath',
]);
const INTEGER_RANGES = new Set(['integer', 'int']);
const NUMBER_RANGES = new Set(['float', 'double', 'decimal', 'number']);
const BOOLEAN_RANGES = new Set(['boolean', 'bool']);

function kindOfRange(range: string | undefined, enums: Set<string>): ScalarKind {
  const r = (range ?? 'string').trim();
  const lower = r.toLowerCase();
  if (STRING_RANGES.has(lower) || enums.has(r)) return 'string';
  if (INTEGER_RANGES.has(lower)) return 'integer';
  if (NUMBER_RANGES.has(lower)) return 'number';
  if (BOOLEAN_RANGES.has(lower)) return 'boolean';
  // A class reference or an unknown type: no scalar constraint.
  return 'any';
}

/**
 * Compile the lookup structures for one schema. Called once per run; the
 * cost is linear in the schema size.
 */
export function compileBatchSchemaIndex(schema: LinkMLSchema): BatchSchemaIndex {
  const classes = schema.classes ?? {};
  const enums = new Set(Object.keys(schema.enums ?? {}));
  const concepts = new Map<string, ConceptSpec>();

  const resolving = new Set<string>();
  function resolve(name: string): ConceptSpec | null {
    const existing = concepts.get(name);
    if (existing) return existing;
    const cls = classes[name];
    if (!cls || resolving.has(name)) return null; // unknown parent or an is_a cycle
    resolving.add(name);
    const parent = cls.is_a ? resolve(cls.is_a) : null;
    resolving.delete(name);
    const attributes = new Map<string, AttributeSpec>(parent?.attributes ?? []);
    for (const [key, attr] of Object.entries(cls.attributes ?? {})) {
      attributes.set(key, {
        kind: kindOfRange(attr?.range, enums),
        required: attr?.required === true,
        multivalued: attr?.multivalued === true,
      });
    }
    // Registration falls back to a required string identity attribute.
    if (cls.identity_attribute && !attributes.has(cls.identity_attribute)) {
      attributes.set(cls.identity_attribute, { kind: 'string', required: true, multivalued: false });
    }
    const selfAndAncestors = new Set<string>(parent?.selfAndAncestors ?? []);
    selfAndAncestors.add(name);
    const spec: ConceptSpec = { abstract: cls.is_abstract === true, attributes, selfAndAncestors };
    concepts.set(name, spec);
    return spec;
  }
  for (const name of Object.keys(classes)) resolve(name);

  const relationships = new Map<string, SlotSpec>();
  for (const [key, slot] of Object.entries(schema.slots ?? {})) {
    const name = slot?.name ?? key;
    const domain = slot?.domain && concepts.has(slot.domain) ? slot.domain : null;
    const range = slot?.range && concepts.has(slot.range) ? slot.range : null;
    relationships.set(name, { domain, range });
  }
  return { concepts, relationships };
}

function kindMatches(kind: ScalarKind, value: unknown): boolean {
  switch (kind) {
    case 'any': return true;
    case 'string': return typeof value === 'string';
    case 'integer': return typeof value === 'number' && Number.isInteger(value);
    case 'number': return typeof value === 'number' && Number.isFinite(value);
    case 'boolean': return typeof value === 'boolean';
  }
}

function describeValue(value: unknown): string {
  if (Array.isArray(value)) return 'a list';
  if (value === null) return 'null';
  return `a ${typeof value}`;
}

// ---------------------------------------------------------------------------
// Validator
// ---------------------------------------------------------------------------

export interface BatchValidationReport {
  /** Items not written, by rule. */
  rejected: Partial<Record<BatchRule, number>>;
  /** Findings on written items, by rule. */
  warnings: Partial<Record<BatchRule, number>>;
  /** Items not written because a `reject` rule found them; the threshold counts these. */
  rejectedItems: number;
  /** Items written with at least one warning. */
  warnedItems: number;
  /** Relationships dropped for a dangling endpoint under `warn` or `off`. */
  droppedItems: number;
  /** At most `maxDiagnosticsPerRule` per rule. */
  diagnostics: ImportDiagnostic[];
  /** Findings beyond the per-rule diagnostic bound. */
  diagnosticsDropped: number;
}

/** Thrown when the rejected items exceed the policy threshold. */
export class BatchValidationError extends Error {
  constructor(readonly report: BatchValidationReport, threshold: number) {
    const first = report.diagnostics.find((d) => d.level === 'error');
    super(
      `batch validation rejected ${report.rejectedItems} item(s), more than the threshold of ${threshold}`
      + (first ? `; first: ${first.message}` : ''),
    );
    this.name = 'BatchValidationError';
  }
}

export interface ConceptItem { stablePath: string; attributes: Record<string, unknown> }
export interface RelationshipItem { sourceStablePath: string; targetStablePath: string; attributes?: Record<string, unknown> }

export interface BatchValidator {
  /**
   * The items of `batch` to write. Accepted stable paths are recorded for
   * the uniqueness and endpoint checks.
   */
  acceptConcepts(batch: ConceptBatch): ConceptItem[];
  /** The items of `batch` to write. */
  acceptRelationships(batch: RelationshipBatch): RelationshipItem[];
  report(): BatchValidationReport;
}

export function createBatchValidator(
  index: BatchSchemaIndex,
  policy: BatchValidationPolicy = DEFAULT_BATCH_VALIDATION_POLICY,
): BatchValidator {
  const rules = policy.rules;
  /** stable path → concept of every accepted concept item. */
  const conceptOf = new Map<string, string>();
  const rejected: Partial<Record<BatchRule, number>> = {};
  const warnings: Partial<Record<BatchRule, number>> = {};
  const perRuleDiagnostics = new Map<BatchRule, number>();
  const diagnostics: ImportDiagnostic[] = [];
  let diagnosticsDropped = 0;
  let rejectedItems = 0;
  let warnedItems = 0;
  let droppedItems = 0;

  function note(rule: BatchRule, action: 'reject' | 'warn', message: () => string): void {
    const counts = action === 'reject' ? rejected : warnings;
    counts[rule] = (counts[rule] ?? 0) + 1;
    const kept = perRuleDiagnostics.get(rule) ?? 0;
    if (kept < policy.maxDiagnosticsPerRule) {
      perRuleDiagnostics.set(rule, kept + 1);
      diagnostics.push({
        level: action === 'reject' ? 'error' : 'warning',
        message: `${rule}: ${message()}`,
        source: 'batch-validation',
      });
    } else {
      diagnosticsDropped += 1;
    }
  }

  /**
   * Record a finding. Returns true when the item must be rejected. An `off`
   * rule records nothing.
   */
  function finding(rule: BatchRule, message: () => string): boolean {
    const action = rules[rule];
    if (action === 'off') return false;
    note(rule, action, message);
    return action === 'reject';
  }

  function rejectItem(): void {
    rejectedItems += 1;
    if (rejectedItems > policy.maxRejectedItems) {
      throw new BatchValidationError(snapshot(), policy.maxRejectedItems);
    }
  }

  function snapshot(): BatchValidationReport {
    return {
      rejected: { ...rejected },
      warnings: { ...warnings },
      rejectedItems,
      warnedItems,
      droppedItems,
      diagnostics: [...diagnostics],
      diagnosticsDropped,
    };
  }

  function checkAttributes(concept: string, spec: ConceptSpec, item: ConceptItem): { reject: boolean; warned: boolean } {
    let reject = false;
    let warned = false;
    const attrs = item.attributes;
    for (const key of Object.keys(attrs)) {
      if (CORE_ATTRIBUTES.has(key)) continue;
      const attr = spec.attributes.get(key);
      if (!attr) {
        if (rules['unknown-attribute'] !== 'off') {
          if (finding('unknown-attribute', () => `${concept} '${item.stablePath}' has undeclared attribute '${key}'`)) reject = true;
          else warned = true;
        }
        continue;
      }
      if (attr.kind === 'any') continue;
      const value = attrs[key];
      if (value === undefined || value === null) continue;
      const ok = attr.multivalued && Array.isArray(value)
        ? value.every((v) => v === null || kindMatches(attr.kind, v))
        : kindMatches(attr.kind, value);
      if (!ok && rules['attribute-kind'] !== 'off') {
        if (finding('attribute-kind', () => `${concept} '${item.stablePath}' attribute '${key}' is ${describeValue(value)}, declared ${attr.multivalued ? `a list of ${attr.kind}` : attr.kind}`)) reject = true;
        else warned = true;
      }
    }
    if (rules['missing-required-attribute'] !== 'off') {
      for (const [key, attr] of spec.attributes) {
        if (!attr.required || CORE_ATTRIBUTES.has(key)) continue;
        const value = attrs[key];
        if (value === undefined || value === null || value === '') {
          if (finding('missing-required-attribute', () => `${concept} '${item.stablePath}' lacks required attribute '${key}'`)) reject = true;
          else warned = true;
        }
      }
    }
    return { reject, warned };
  }

  return {
    acceptConcepts(batch) {
      const concept = batch.concept;
      const spec = index.concepts.get(concept);
      const accepted: ConceptItem[] = [];
      // A concept-level finding applies to every item of the batch.
      const conceptRule: BatchRule | null = !spec ? 'unknown-concept' : spec.abstract ? 'abstract-concept' : null;

      for (const item of batch.items) {
        let reject = false;
        let warned = false;
        const stablePath = typeof item.stablePath === 'string' ? item.stablePath : '';
        if (conceptRule) {
          const r = finding(conceptRule, () => conceptRule === 'unknown-concept'
            ? `concept '${concept}' is not in the metamodel ('${stablePath}')`
            : `concept '${concept}' is abstract ('${stablePath}')`);
          if (r) reject = true;
          else if (rules[conceptRule] !== 'off') warned = true;
        }
        if (stablePath.length === 0) {
          if (finding('empty-stable-path', () => `a ${concept} item has an empty stable path`)) reject = true;
          else if (rules['empty-stable-path'] !== 'off') warned = true;
        } else if (conceptOf.has(stablePath)) {
          if (finding('duplicate-stable-path', () => `stable path '${stablePath}' (${concept}) was already written as ${conceptOf.get(stablePath)}`)) reject = true;
          else if (rules['duplicate-stable-path'] !== 'off') warned = true;
        }
        const attributes = item.attributes && typeof item.attributes === 'object' && !Array.isArray(item.attributes)
          ? item.attributes
          : {};
        if (spec && !reject) {
          const checked = checkAttributes(concept, spec, { stablePath, attributes });
          reject ||= checked.reject;
          warned ||= checked.warned;
        }
        if (reject) {
          rejectItem();
          continue;
        }
        if (warned) warnedItems += 1;
        // A duplicate that is only warned keeps the first concept for endpoint checks.
        if (!conceptOf.has(stablePath)) conceptOf.set(stablePath, concept);
        accepted.push({ stablePath, attributes });
      }
      return accepted;
    },

    acceptRelationships(batch) {
      const relationship = batch.relationship;
      const slot = index.relationships.get(relationship);
      const accepted: RelationshipItem[] = [];
      for (const item of batch.items) {
        let reject = false;
        let warned = false;
        const src = typeof item.sourceStablePath === 'string' ? item.sourceStablePath : '';
        const tgt = typeof item.targetStablePath === 'string' ? item.targetStablePath : '';
        if (!slot) {
          if (finding('unknown-relationship', () => `relationship '${relationship}' is not in the metamodel ('${src}' → '${tgt}')`)) reject = true;
          else if (rules['unknown-relationship'] !== 'off') warned = true;
        }
        const srcConcept = conceptOf.get(src);
        const tgtConcept = conceptOf.get(tgt);
        if (srcConcept === undefined || tgtConcept === undefined) {
          // Without both endpoints there is nothing to write: the item is
          // dropped whatever the rule says, as before WP8. Only `reject`
          // (of this rule, or of an unknown relationship above) counts it
          // towards the threshold.
          const missing = srcConcept === undefined ? src : tgt;
          const rejectedHere = finding('dangling-endpoint', () => `${relationship} '${src}' → '${tgt}': endpoint '${missing}' was not written in this run`);
          if (rejectedHere || reject) {
            rejectItem();
          } else {
            droppedItems += 1;
          }
          continue;
        }
        if (slot && !reject) {
          if (slot.domain && !index.concepts.get(srcConcept)?.selfAndAncestors.has(slot.domain)) {
            if (finding('domain-mismatch', () => `${relationship} '${src}' → '${tgt}': source is ${srcConcept}, domain is ${slot.domain}`)) reject = true;
            else if (rules['domain-mismatch'] !== 'off') warned = true;
          }
          if (slot.range && !index.concepts.get(tgtConcept)?.selfAndAncestors.has(slot.range)) {
            if (finding('range-mismatch', () => `${relationship} '${src}' → '${tgt}': target is ${tgtConcept}, range is ${slot.range}`)) reject = true;
            else if (rules['range-mismatch'] !== 'off') warned = true;
          }
        }
        if (reject) {
          rejectItem();
          continue;
        }
        if (warned) warnedItems += 1;
        accepted.push({ sourceStablePath: src, targetStablePath: tgt, attributes: item.attributes });
      }
      return accepted;
    },

    report: snapshot,
  };
}
