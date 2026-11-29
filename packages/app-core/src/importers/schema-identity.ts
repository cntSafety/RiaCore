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
 * schema-identity.ts — linear metamodel versions and immutable schema
 * identities (importer plug-in proposal §5, plan WP9).
 *
 * An importer owns one metamodel *family*. Each family numbers its versions
 * 1, 2, 3, …; version *n* of a family has exactly one canonical semantic
 * descriptor everywhere. A `schemaId` is computed from a versioned canonical
 * encoding of:
 *
 *   - the owner importer ID, the family and the metamodel version;
 *   - the digest of the canonical semantic descriptor;
 *   - for generated schemas, the stable source ID and the extension digest.
 *
 * The importer's own version is deliberately **not** an input: a newer
 * importer that keeps the metamodel version binds the same `schemaId` and
 * rewrites nothing.
 *
 * The canonical descriptor keeps what decides which instances are valid —
 * classes, inheritance, abstractness, identity attributes, attribute ranges,
 * requiredness, multiplicity, defaults, relationship slots with domain, range
 * and containment, and enum values — and drops presentation and prose:
 * descriptions, `rendering`, display-label hints, the schema's own name and
 * its free-form `version` string. Presentation is snapshotted separately (the
 * metamodel and concept rows keep it). Lists that carry no order in LinkML
 * (classes, attributes, slots, enum values) are sorted, so YAML key order,
 * formatting and line endings never change an identity.
 */

import { createHash } from 'node:crypto';
import type { LinkMLSchema } from './import-write-service.js';

/** Encoding tag of {@link CanonicalMetamodelDescriptor}; part of every digest. */
export const DESCRIPTOR_ENCODING = 'ria-metamodel-descriptor/1';
/** Encoding tag of the `schemaId` inputs; the `rsid1-` prefix names it. */
export const SCHEMA_ID_ENCODING = 'ria-schema-id/1';
/** Encoding tag of the registered-rows digest used to recognize legacy rows. */
export const REGISTERED_ROWS_ENCODING = 'ria-registered-rows/1';

const SCHEMA_ID_PREFIX = 'rsid1-';

export interface CanonicalAttribute {
  name: string;
  range: string;
  required: boolean;
  multivalued: boolean;
  identifier: boolean;
  default_value?: string;
}

export interface CanonicalClass {
  name: string;
  is_a?: string;
  abstract: boolean;
  identity_attribute?: string;
  attributes: CanonicalAttribute[];
}

export interface CanonicalSlot {
  name: string;
  domain?: string;
  range?: string;
  required: boolean;
  multivalued: boolean;
  identifier: boolean;
  is_containment: boolean;
  default_value?: string;
}

export interface CanonicalEnum {
  name: string;
  values: string[];
}

export interface CanonicalMetamodelDescriptor {
  encoding: typeof DESCRIPTOR_ENCODING;
  classes: CanonicalClass[];
  slots: CanonicalSlot[];
  enums: CanonicalEnum[];
}

const byName = <T extends { name: string }>(a: T, b: T): number => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0);

function optionalString(value: unknown): string | undefined {
  return typeof value === 'string' && value !== '' ? value : undefined;
}

/** JSON with object keys sorted at every depth and `undefined` members dropped. */
export function canonicalJson(value: unknown): string {
  return JSON.stringify(sortDeep(value));
}

function sortDeep(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortDeep);
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(value as Record<string, unknown>).sort()) {
      const inner = (value as Record<string, unknown>)[key];
      if (inner !== undefined) out[key] = sortDeep(inner);
    }
    return out;
  }
  return value;
}

function sha256(text: string): string {
  return createHash('sha256').update(text, 'utf-8').digest('hex');
}

/** The semantic part of a parsed LinkML schema, in canonical order. */
export function canonicalMetamodelDescriptor(schema: LinkMLSchema): CanonicalMetamodelDescriptor {
  const classes: CanonicalClass[] = Object.values(schema.classes ?? {}).map((cls) => ({
    name: cls.name,
    is_a: optionalString(cls.is_a),
    abstract: cls.is_abstract === true,
    identity_attribute: optionalString(cls.identity_attribute),
    attributes: Object.entries(cls.attributes ?? {}).map(([name, attr]) => ({
      name,
      range: optionalString(attr.range) ?? 'string',
      required: attr.required === true,
      multivalued: attr.multivalued === true,
      identifier: attr.identifier === true,
      default_value: attr.default_value === undefined || attr.default_value === null ? undefined : String(attr.default_value),
    })).sort(byName),
  })).sort(byName);

  const slots: CanonicalSlot[] = Object.values(schema.slots ?? {}).map((slot) => ({
    name: slot.name,
    domain: optionalString(slot.domain),
    range: optionalString(slot.range),
    required: slot.required === true,
    multivalued: slot.multivalued === true,
    identifier: slot.identifier === true,
    is_containment: slot.is_containment === true,
    default_value: slot.default_value === undefined || slot.default_value === null ? undefined : String(slot.default_value),
  })).sort(byName);

  const enums: CanonicalEnum[] = Object.values(schema.enums ?? {}).map((en) => ({
    name: en.name,
    values: [...new Set((en.permissible_values ?? []).map((v) => String(v.value)))].sort(),
  })).sort(byName);

  return { encoding: DESCRIPTOR_ENCODING, classes, slots, enums };
}

/** SHA-256 (hex) of the canonical encoding of a descriptor. */
export function descriptorDigest(descriptor: CanonicalMetamodelDescriptor): string {
  return sha256(canonicalJson(descriptor));
}

/** Convenience: the descriptor digest of a parsed schema. */
export function schemaDescriptorDigest(schema: LinkMLSchema): string {
  return descriptorDigest(canonicalMetamodelDescriptor(schema));
}

export interface SchemaIdInputs {
  ownerImporterId: string;
  family: string;
  familyVersion: number;
  /** {@link descriptorDigest} of the complete effective descriptor. */
  descriptorDigest: string;
  /** Generated schemas only: the stable source ID. */
  sourceId?: string;
  /** Generated schemas only: the digest of the accepted extension. */
  extensionDigest?: string;
}

function assertFamilyVersion(version: number): void {
  if (!Number.isInteger(version) || version < 1) {
    throw new Error(`metamodel version must be a positive integer, got ${String(version)}`);
  }
}

/** The immutable schema identity of {@link SchemaIdInputs}. */
export function computeSchemaId(inputs: SchemaIdInputs): string {
  assertFamilyVersion(inputs.familyVersion);
  if (!inputs.ownerImporterId || !inputs.family || !/^[0-9a-f]{64}$/.test(inputs.descriptorDigest)) {
    throw new Error('computeSchemaId needs an owner importer ID, a family and a descriptor digest');
  }
  const generated = inputs.sourceId !== undefined || inputs.extensionDigest !== undefined;
  if (generated && (!inputs.sourceId || !inputs.extensionDigest)) {
    throw new Error('a generated schema identity needs both the source ID and the extension digest');
  }
  return SCHEMA_ID_PREFIX + sha256(canonicalJson({
    encoding: SCHEMA_ID_ENCODING,
    owner: inputs.ownerImporterId,
    family: inputs.family,
    version: inputs.familyVersion,
    descriptor: inputs.descriptorDigest,
    ...(generated ? { source: inputs.sourceId, extension: inputs.extensionDigest } : {}),
  }));
}

export interface LegacySchemaIdInputs {
  ownerImporterId: string;
  family: string;
  familyVersion: number;
  /** The registered name the stored rows belong to. */
  registeredName: string;
  /** {@link registeredRowsDigest} of the stored rows. */
  rowsDigest: string;
}

/**
 * The identity of a registration stored before schema 1.7.0 whose descriptor
 * is unknown (proposal §5: legacy bare-name bindings are converted
 * explicitly). Distinct from every {@link computeSchemaId} result because its
 * inputs carry `legacy: true`; the registered name keeps two such rows apart.
 */
export function computeLegacySchemaId(inputs: LegacySchemaIdInputs): string {
  assertFamilyVersion(inputs.familyVersion);
  return SCHEMA_ID_PREFIX + sha256(canonicalJson({
    encoding: SCHEMA_ID_ENCODING,
    legacy: true,
    owner: inputs.ownerImporterId,
    family: inputs.family,
    version: inputs.familyVersion,
    name: inputs.registeredName,
    rows: inputs.rowsDigest,
  }));
}

/** `true` for a value shaped like a {@link computeSchemaId} result. */
export function isSchemaId(value: unknown): value is string {
  return typeof value === 'string' && /^rsid1-[0-9a-f]{64}$/.test(value);
}

/**
 * Registration key of family version `familyVersion` in a workspace.
 *
 * Version 1 keeps today's registered name (the family name, or the legacy
 * per-namespace name of a generated schema),
 * so the concept and relationship IDs (`<key>__<name>`) and the `metamodel`
 * value of every stored instance stay unchanged. A later version registers
 * beside it as `<name>@<n>`; family names cannot contain `@`. The key is a
 * storage key only: consumers resolve the family and version from the
 * metamodel row, never by parsing the key.
 */
export function registeredMetamodelKey(baseName: string, familyVersion: number): string {
  assertFamilyVersion(familyVersion);
  if (!baseName || baseName.includes('@')) throw new Error(`invalid registered metamodel name '${baseName}'`);
  return familyVersion === 1 ? baseName : `${baseName}@${familyVersion}`;
}

// ---------------------------------------------------------------------------
// Registered rows (legacy recognition)

/** The semantic columns of the meta rows one registration writes. */
export interface RegisteredMetamodelRows {
  concepts: Array<{ name: string; is_abstract: boolean }>;
  /** `child -> parent` concept names. */
  subtypes: Array<{ child: string; parent: string }>;
  attributes: Array<{
    concept: string;
    name: string;
    required: boolean;
    attribute_type: string;
    multiplicity: string;
    is_identity: boolean;
  }>;
  relationships: Array<{
    name: string;
    source_concept: string;
    target_concept: string;
    is_containment: boolean;
  }>;
}

/**
 * Digest of registered meta rows, independent of the registration key and of
 * presentation columns. Two registrations of the same descriptor produce the
 * same digest under any name, which is how a stored workspace from before WP9
 * is recognized as version 1 of its family.
 */
export function registeredRowsDigest(rows: RegisteredMetamodelRows): string {
  const cmp = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);
  const line = (value: unknown): string => canonicalJson(value);
  return sha256(canonicalJson({
    encoding: REGISTERED_ROWS_ENCODING,
    concepts: rows.concepts.map((c) => line({ n: c.name, a: c.is_abstract === true })).sort(cmp),
    subtypes: rows.subtypes.map((s) => line({ c: s.child, p: s.parent })).sort(cmp),
    attributes: rows.attributes.map((a) => line({
      c: a.concept, n: a.name, r: a.required === true, t: a.attribute_type ?? '', m: a.multiplicity ?? '', i: a.is_identity === true,
    })).sort(cmp),
    relationships: rows.relationships.map((r) => line({
      n: r.name, s: r.source_concept ?? '', t: r.target_concept ?? '', k: r.is_containment === true,
    })).sort(cmp),
  }));
}
