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
/** Portable, self-contained rule snapshots: loading never needs the importer package. */
import { z } from 'zod';
import type { LinkMLSchema } from '../importers/import-write-service.js';
import { canonicalMetamodelDescriptor, descriptorDigest, type CanonicalMetamodelDescriptor } from '../importers/schema-identity.js';
import { applyUcmOverlay, assertBoundedRuleData, parseUcmRuleOverlay, parseUcmRuleSet, ruleDigest, type UcmRuleOverlay, type UcmRuleSet } from './rules.js';
import { compileUcmRules, validateUcmRuleSet } from './rule-engine.js';
import { UCM_VERSION, isUcmRelationshipTerm } from './vocabulary.js';

const text = z.string().min(1).max(1024);
const digest = z.string().regex(/^[0-9a-f]{64}$/);
const attribute = z.object({ name: text, range: text, required: z.boolean(), multivalued: z.boolean(), identifier: z.boolean(), default_value: z.string().optional() }).strict();
const descriptor = z.object({
  encoding: z.literal('ria-metamodel-descriptor/1'),
  classes: z.array(z.object({ name: text, is_a: text.optional(), abstract: z.boolean(), identity_attribute: text.optional(), attributes: z.array(attribute).max(4096) }).strict()).max(8192),
  slots: z.array(z.object({ name: text, domain: text.optional(), range: text.optional(), required: z.boolean(), multivalued: z.boolean(), identifier: z.boolean(), is_containment: z.boolean(), default_value: z.string().optional() }).strict()).max(8192),
  enums: z.array(z.object({ name: text, values: z.array(z.string()).max(65536) }).strict()).max(4096),
}).strict();
const shape = z.object({
  format: z.literal('ria-ucm-rules/1'), namespace: text.optional(),
  importerId: text, importerVersion: text, metamodelVersion: z.number().int().positive().safe(),
  schemaId: z.string().regex(/^rsid1-[0-9a-f]{64}$/), generationId: text,
  ucmVersion: z.literal(UCM_VERSION), termMaps: z.array(z.object({ from: text, to: text, digest }).strict()).max(64),
  importerRuleDigest: digest, overlayDigest: digest.nullable(), effectiveRuleDigest: digest,
  importerRules: z.unknown(), overlay: z.unknown().nullable(),
  declaredSchemas: z.array(z.object({ version: z.number().int().positive().safe(), descriptor, generatedAttributeTargets: z.array(text).max(4096).optional() }).strict()).min(1).max(256),
  effectiveRules: z.unknown(), effectiveSchema: descriptor, schemaDescriptorDigest: digest,
  relationshipSignatures: z.array(z.object({ relationship: text, sourceConcept: text, targetConcept: text, count: z.number().int().positive().safe(), categories: z.array(text).max(32) }).strict()).max(1_000_000),
  materializationDigest: digest,
}).strict();

/** UCM categories of the relationships with one (relationship, source concept, target concept) signature. */
export interface UcmRelationshipSignature { relationship: string; sourceConcept: string; targetConcept: string; count: number; categories: string[] }
/** Signature order: relationship, then source concept, then target concept (code-unit order). */
export function compareRelationshipSignatures(a: Pick<UcmRelationshipSignature, 'relationship' | 'sourceConcept' | 'targetConcept'>, b: Pick<UcmRelationshipSignature, 'relationship' | 'sourceConcept' | 'targetConcept'>): number {
  for (const key of ['relationship', 'sourceConcept', 'targetConcept'] as const) if (a[key] !== b[key]) return a[key] < b[key] ? -1 : 1;
  return 0;
}

export interface CategorizationRuleSnapshot extends Record<string, unknown> {
  format: 'ria-ucm-rules/1'; namespace?: string;
  importerId: string; importerVersion: string; metamodelVersion: number;
  schemaId: string; generationId: string; ucmVersion: typeof UCM_VERSION;
  termMaps: { from: string; to: string; digest: string }[];
  importerRuleDigest: string; overlayDigest: string | null; effectiveRuleDigest: string;
  importerRules: UcmRuleSet; overlay: UcmRuleOverlay | null;
  declaredSchemas: { version: number; descriptor: CanonicalMetamodelDescriptor; generatedAttributeTargets?: string[] }[];
  effectiveRules: UcmRuleSet; effectiveSchema: CanonicalMetamodelDescriptor;
  schemaDescriptorDigest: string;
  /** Sorted by relationship, source and target concept; every signature present in the generation. */
  relationshipSignatures: UcmRelationshipSignature[];
  materializationDigest: string;
}

export function schemaFromRuleSnapshot(snapshot: Pick<CategorizationRuleSnapshot, 'effectiveRules' | 'effectiveSchema'>): LinkMLSchema {
  const descriptor = snapshot.effectiveSchema;
  const object = <T extends { name: string }>(entries: T[]): Record<string, T> => Object.fromEntries(entries.map(entry => [entry.name, entry]));
  return {
    name: snapshot.effectiveRules.metamodel.name,
    classes: object(descriptor.classes.map(({ abstract, attributes, ...entry }) => ({ ...entry, is_abstract: abstract, attributes: object(attributes) }))),
    slots: object(descriptor.slots),
    enums: object(descriptor.enums.map(({ name, values }) => ({ name, permissible_values: values.map(value => ({ value })) }))),
  };
}

/** Called by persistence before any shared-state mutation. No persistence imports or hooks. */
export function validateCategorizationRuleSnapshot(input: Record<string, unknown>): void { parseCategorizationRuleSnapshot(input); }

export function parseCategorizationRuleSnapshot(input: unknown): CategorizationRuleSnapshot {
  assertBoundedRuleData(input, { nodes: 1048576, depth: 32, string: 16 * 1024 * 1024 });
  // JSON persistence has a finite file budget; reject programmatic oversized/cyclic input too.
  let encoded: string;
  try { encoded = JSON.stringify(input); } catch { throw new Error('Invalid categorization rule snapshot JSON.'); }
  if (!encoded || Buffer.byteLength(encoded) > 16 * 1024 * 1024) throw new Error('Categorization snapshot exceeds 16 MiB.');
  const parsed = shape.parse(JSON.parse(encoded));
  const rules = parseUcmRuleSet(parsed.effectiveRules, { effective: true });
  const importerRules = parseUcmRuleSet(parsed.importerRules);
  const overlay = parsed.overlay === null ? null : parseUcmRuleOverlay(parsed.overlay);
  if (ruleDigest(importerRules) !== parsed.importerRuleDigest) throw new Error('Categorization snapshot importer rule digest mismatch.');
  if ((overlay ? ruleDigest(overlay) : null) !== parsed.overlayDigest) throw new Error('Categorization snapshot overlay digest mismatch.');
  const reproduced = overlay ? applyUcmOverlay(importerRules, overlay, parsed.importerId, parsed.metamodelVersion).rules : importerRules;
  if (ruleDigest(reproduced) !== parsed.effectiveRuleDigest) throw new Error('Categorization snapshot effective rule digest does not reproduce from its saved inputs.');
  if (!rules.metamodel.versions.includes(parsed.metamodelVersion)) throw new Error('Categorization snapshot does not cover its metamodel version.');
  if (ruleDigest(rules) !== parsed.effectiveRuleDigest) throw new Error('Categorization snapshot rule digest mismatch.');
  if (descriptorDigest(parsed.effectiveSchema) !== parsed.schemaDescriptorDigest) throw new Error('Categorization snapshot schema digest mismatch.');
  const result = { ...parsed, importerRules, overlay, effectiveRules: rules } as CategorizationRuleSnapshot;
  if (new Set(parsed.declaredSchemas.map(item => item.version)).size !== parsed.declaredSchemas.length) throw new Error('Duplicate categorization snapshot schema versions.');
  if (parsed.declaredSchemas.find(item => item.version === parsed.metamodelVersion)?.generatedAttributeTargets?.length) throw new Error('The published effective schema cannot defer generated-attribute validation.');
  if (parsed.declaredSchemas.find(item => item.version === parsed.metamodelVersion)?.descriptor && descriptorDigest(parsed.declaredSchemas.find(item => item.version === parsed.metamodelVersion)!.descriptor) !== parsed.schemaDescriptorDigest) throw new Error('Current categorization schema differs from its declared descriptor.');
  const schema = schemaFromRuleSnapshot(result);
  if (descriptorDigest(canonicalMetamodelDescriptor(schema)) !== parsed.schemaDescriptorDigest) throw new Error('Categorization snapshot has duplicate or invalid schema names.');
  // A snapshot validates the exact effective version; other declared descriptors were checked at catalog admission.
  const validation = validateUcmRuleSet({ ...rules, metamodel: { ...rules.metamodel, versions: [parsed.metamodelVersion] } }, [{ version: parsed.metamodelVersion, schema }]);
  if (!validation.ok) throw new Error(`Invalid categorization rule snapshot: ${validation.diagnostics.filter(item => item.level === 'error').map(item => item.message).join('; ')}`);
  // Signatures must be sorted, unique and exactly what the saved rules assign to them.
  const program = compileUcmRules(rules, schema);
  parsed.relationshipSignatures.forEach((signature, index) => {
    if (index > 0 && compareRelationshipSignatures(parsed.relationshipSignatures[index - 1], signature) >= 0) throw new Error('Categorization snapshot relationship signatures must be sorted and unique.');
    if (signature.categories.some(category => !isUcmRelationshipTerm(category))) throw new Error('Categorization snapshot relationship signature has an unknown UCM relationship category.');
    const expected = program.relationship(signature.relationship, signature.sourceConcept, signature.targetConcept).categories;
    if (JSON.stringify(expected) !== JSON.stringify(signature.categories)) throw new Error(`Categorization snapshot relationship signature '${signature.relationship}' does not reproduce from its rules.`);
  });
  const baseSchemas = parsed.declaredSchemas.map(item => ({ version: item.version, schema: schemaFromRuleSnapshot({ effectiveRules: importerRules, effectiveSchema: item.descriptor }), generatedAttributeTargets: item.generatedAttributeTargets }));
  for (const item of baseSchemas) {
    if (descriptorDigest(canonicalMetamodelDescriptor(item.schema)) !== descriptorDigest(parsed.declaredSchemas.find(entry => entry.version === item.version)!.descriptor)) throw new Error('Saved categorization descriptor has duplicate or invalid schema names.');
  }
  const baseValidation = validateUcmRuleSet(importerRules, baseSchemas);
  if (!baseValidation.ok) throw new Error(`Invalid saved importer rules: ${baseValidation.diagnostics.filter(item => item.level === 'error').map(item => item.message).join('; ')}`);
  if (overlay) for (const version of overlay.metamodelVersions) {
    const saved = baseSchemas.find(item => item.version === version);
    if (!saved) throw new Error(`No saved descriptor for overlay metamodel version ${version}.`);
    const applied = applyUcmOverlay(importerRules, overlay, parsed.importerId, version).rules;
    const checked = validateUcmRuleSet({ ...applied, metamodel: { ...applied.metamodel, versions: [version] } }, [saved]);
    if (!checked.ok) throw new Error(`Invalid saved categorization overlay: ${checked.diagnostics.filter(item => item.level === 'error').map(item => item.message).join('; ')}`);
  }
  return result;
}
