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
 * importer-properties.ts — typed importer configuration properties (G9).
 *
 * An importer declares its configuration as a constrained, UI-oriented
 * property schema (importer plug-in proposal §4). It is not full JSON Schema,
 * so the core can validate it and the renderer can build the configuration
 * form from it deterministically. This module is the **one validator** shared
 * by the core (CLI, YAML import, runs) and the renderer (form, readiness). It
 * has no Node or DOM dependencies.
 *
 * The core always owns `namespace` and `source_name`; an importer never
 * declares them.
 */

export type ImporterPropertyType =
  | 'string'
  | 'text'
  | 'boolean'
  | 'integer'
  | 'number'
  | 'enum'
  | 'multiEnum'
  | 'path'
  | 'globList'
  | 'stringList'
  | 'secret';

export interface ImporterPropertyOption {
  value: string;
  label: string;
  description?: string;
  /** multiEnum closure: choosing this option needs these options too. */
  requires?: string[];
}

/** Visibility condition. `set`: the property has a non-empty value. */
export type ImporterPropertyCondition =
  | { set: string }
  | { unset: string }
  | { equals: { key: string; value: unknown } }
  | { all: ImporterPropertyCondition[] }
  | { any: ImporterPropertyCondition[] };

export interface ImporterPropertyDef {
  /** Stable snake_case key. */
  key: string;
  label: string;
  description?: string;
  type: ImporterPropertyType;
  default?: unknown;
  required?: boolean;
  group?: string;
  order?: number;
  advanced?: boolean;
  visibleWhen?: ImporterPropertyCondition;
  /** Earlier keys of this property, for declarative configuration migration. */
  renamedFrom?: string[];
  /**
   * Declarative value migration: an earlier stored value (key) becomes the new
   * value. Applies to `enum` values, list entries and `multiEnum` options.
   */
  valueMap?: Record<string, string>;
  placeholder?: string;
  /** Message shown when a required value is missing. */
  requiredMessage?: string;
  // string / text
  pattern?: string;
  minLength?: number;
  maxLength?: number;
  // integer / number
  min?: number;
  max?: number;
  step?: number;
  // enum / multiEnum
  options?: ImporterPropertyOption[];
  // path
  kind?: 'directory' | 'file';
  /** Generic preflight: the path must exist (and be of `kind`) before a run. */
  mustExist?: boolean;
  /**
   * `path` with `kind: file`: accepted file extensions. `globList`: only files
   * with one of these extensions are matched, and an empty pattern list
   * matches every such file.
   */
  extensions?: string[];
  // globList
  /** The `path` property the patterns are relative to (the workspace root when unset). */
  matchUnder?: string;
  /** Generic preflight: at least one file must match before a run. */
  mustMatch?: boolean;
  /** Another `globList` whose patterns exclude files from this one. */
  excludedBy?: string;
}

export interface ImporterPropertyGroup {
  id: string;
  title: string;
  description?: string;
}

/**
 * A rule spanning properties. `oneOf` follows the proposal's example: at least
 * one of the listed properties must be set ("`needs_file` or `project_dir`").
 * `exactlyOne` requires exactly one.
 */
export type ImporterPropertyConstraint =
  | { oneOf: string[]; message: string }
  | { exactlyOne: string[]; message: string }
  | { requires: { if: string; then: string[] }; message: string };

export interface ImporterPropertySchema {
  configVersion: number;
  groups?: ImporterPropertyGroup[];
  properties: ImporterPropertyDef[];
  constraints?: ImporterPropertyConstraint[];
  /**
   * Keys earlier configuration versions stored and this one drops. Migrating a
   * stored configuration to this `configVersion` removes them.
   */
  removed?: string[];
}

export type ImporterPropertyValues = Record<string, unknown>;

export interface ImporterPropertyError {
  /** The offending property; absent for a constraint spanning several. */
  key?: string;
  /** Every property a constraint names, for highlighting. */
  keys?: string[];
  message: string;
  /** `required` and `constraint` errors decide readiness. */
  kind: 'schema' | 'required' | 'constraint' | 'type' | 'range' | 'pattern' | 'option';
}

export interface ImporterPropertyValidation {
  /** No error of any kind. */
  ok: boolean;
  /** Required values and constraints hold: the source can run. */
  ready: boolean;
  errors: ImporterPropertyError[];
}

const KEY = /^[a-z][a-z0-9_]*$/;
const CORE_KEYS = new Set(['namespace', 'source_name']);
const TYPES = new Set<ImporterPropertyType>([
  'string', 'text', 'boolean', 'integer', 'number', 'enum', 'multiEnum', 'path', 'globList', 'stringList', 'secret',
]);
/** Patterns are user-controlled data; bound their size. */
const MAX_PATTERN_LENGTH = 256;

/**
 * The options a `multiEnum` value selects. Two stored forms are accepted: a
 * list of option values, and the boolean map earlier configurations stored
 * (`{ swc_types: true, ecuc: false }`). The map keeps explicit `false`
 * entries, which a list cannot express, so stored maps are kept as they are.
 */
export function multiEnumSelection(value: unknown): string[] {
  if (Array.isArray(value)) return value.filter((v): v is string => typeof v === 'string');
  if (value && typeof value === 'object') {
    return Object.entries(value as Record<string, unknown>).filter(([, v]) => v === true).map(([k]) => k);
  }
  return [];
}

function isBooleanMap(value: unknown): value is Record<string, boolean> {
  return !!value && typeof value === 'object' && !Array.isArray(value)
    && Object.values(value as Record<string, unknown>).every((v) => typeof v === 'boolean');
}

/** A value counts as set when it is not empty. `false` and `0` are set. */
export function isPropertySet(value: unknown): boolean {
  if (value === undefined || value === null) return false;
  if (typeof value === 'string') return value.trim().length > 0;
  if (Array.isArray(value)) return value.length > 0;
  return true;
}

export function evaluatePropertyCondition(condition: ImporterPropertyCondition | undefined, values: ImporterPropertyValues): boolean {
  if (!condition) return true;
  if ('set' in condition) return isPropertySet(values[condition.set]);
  if ('unset' in condition) return !isPropertySet(values[condition.unset]);
  if ('equals' in condition) return values[condition.equals.key] === condition.equals.value;
  if ('all' in condition) return condition.all.every((c) => evaluatePropertyCondition(c, values));
  if ('any' in condition) return condition.any.some((c) => evaluatePropertyCondition(c, values));
  return true;
}

/** Visible properties of a schema for the given values, in display order. */
export function visibleProperties(schema: ImporterPropertySchema, values: ImporterPropertyValues): ImporterPropertyDef[] {
  return orderedProperties(schema).filter((p) => evaluatePropertyCondition(p.visibleWhen, values));
}

/** Properties ordered by group (schema order), then `order`, then declaration. */
export function orderedProperties(schema: ImporterPropertySchema): ImporterPropertyDef[] {
  const groupIndex = new Map((schema.groups ?? []).map((g, i) => [g.id, i]));
  return schema.properties
    .map((p, i) => ({ p, i }))
    .sort((a, b) =>
      (groupIndex.get(a.p.group ?? '') ?? Number.MAX_SAFE_INTEGER) - (groupIndex.get(b.p.group ?? '') ?? Number.MAX_SAFE_INTEGER)
      || (a.p.order ?? 0) - (b.p.order ?? 0)
      || a.i - b.i)
    .map(({ p }) => p);
}

/** Check the schema itself. Returns problems; an empty list is a valid schema. */
export function propertySchemaProblems(schema: ImporterPropertySchema): string[] {
  const problems: string[] = [];
  if (!schema || typeof schema !== 'object') return ['property schema is not an object'];
  if (!Number.isInteger(schema.configVersion) || schema.configVersion < 1) problems.push('configVersion must be a positive integer');
  if (!Array.isArray(schema.properties)) return [...problems, 'properties must be an array'];
  const keys = new Set<string>();
  const groups = new Set((schema.groups ?? []).map((g) => g.id));
  for (const p of schema.properties) {
    if (!p || typeof p.key !== 'string' || !KEY.test(p.key)) { problems.push(`property key ${JSON.stringify(p?.key)} is not snake_case`); continue; }
    if (CORE_KEYS.has(p.key)) problems.push(`property ${p.key} is owned by the core`);
    if (keys.has(p.key)) problems.push(`property ${p.key} is declared twice`);
    keys.add(p.key);
    if (!TYPES.has(p.type)) problems.push(`property ${p.key} has unknown type ${JSON.stringify(p.type)}`);
    if (typeof p.label !== 'string' || !p.label) problems.push(`property ${p.key} needs a label`);
    if (p.group && !groups.has(p.group)) problems.push(`property ${p.key} names unknown group ${p.group}`);
    if ((p.type === 'enum' || p.type === 'multiEnum') && (!Array.isArray(p.options) || p.options.length === 0)) {
      problems.push(`property ${p.key} needs options`);
    }
    if (p.pattern !== undefined) {
      if (typeof p.pattern !== 'string' || p.pattern.length > MAX_PATTERN_LENGTH) problems.push(`property ${p.key} pattern is too long`);
      else {
        try { new RegExp(p.pattern, 'u'); } catch { problems.push(`property ${p.key} pattern is not a valid regular expression`); }
      }
    }
    if (p.type === 'multiEnum') {
      const values = new Set((p.options ?? []).map((o) => o.value));
      for (const o of p.options ?? []) {
        for (const r of o.requires ?? []) if (!values.has(r)) problems.push(`property ${p.key} option ${o.value} requires unknown option ${r}`);
      }
    }
    if (p.type === 'path' && p.kind !== undefined && p.kind !== 'directory' && p.kind !== 'file') problems.push(`property ${p.key} path kind must be directory or file`);
    for (const old of p.renamedFrom ?? []) {
      if (typeof old !== 'string' || !KEY.test(old)) problems.push(`property ${p.key} renamedFrom ${JSON.stringify(old)} is not snake_case`);
      else if (CORE_KEYS.has(old)) problems.push(`property ${p.key} cannot be renamed from the core key ${old}`);
    }
    if (p.valueMap !== undefined) {
      if (!p.valueMap || typeof p.valueMap !== 'object' || Array.isArray(p.valueMap)
        || Object.values(p.valueMap).some((v) => typeof v !== 'string')) problems.push(`property ${p.key} valueMap must map text to text`);
    }
  }
  const renamed = new Map<string, string>();
  for (const p of schema.properties) {
    for (const old of p.renamedFrom ?? []) {
      if (keys.has(old)) problems.push(`property ${p.key} is renamed from ${old}, which is still declared`);
      else if (renamed.has(old)) problems.push(`${old} is renamed to both ${renamed.get(old)} and ${p.key}`);
      else renamed.set(old, p.key);
    }
  }
  if (schema.removed !== undefined && !Array.isArray(schema.removed)) problems.push('removed must be a list of keys');
  for (const k of Array.isArray(schema.removed) ? schema.removed : []) {
    if (typeof k !== 'string' || !KEY.test(k)) problems.push(`removed key ${JSON.stringify(k)} is not snake_case`);
    else if (keys.has(k)) problems.push(`removed key ${k} is still declared`);
    else if (renamed.has(k)) problems.push(`removed key ${k} is also renamed to ${renamed.get(k)}`);
  }
  for (const p of schema.properties) {
    if (p.type === 'globList' && p.matchUnder && !keys.has(p.matchUnder)) problems.push(`property ${p.key} matchUnder names unknown property ${p.matchUnder}`);
    if (p.excludedBy !== undefined) {
      const other = schema.properties.find((q) => q.key === p.excludedBy);
      if (p.type !== 'globList') problems.push(`property ${p.key} excludedBy applies to globList properties only`);
      else if (!other || other.type !== 'globList') problems.push(`property ${p.key} excludedBy must name another globList property`);
      else if (other.key === p.key) problems.push(`property ${p.key} cannot exclude itself`);
    }
    if (p.extensions !== undefined && (!Array.isArray(p.extensions) || p.extensions.some((x) => typeof x !== 'string' || !x.startsWith('.')))) {
      problems.push(`property ${p.key} extensions must be a list of ".ext" values`);
    }
  }
  for (const c of schema.constraints ?? []) {
    const named = 'oneOf' in c ? c.oneOf : 'exactlyOne' in c ? c.exactlyOne : 'requires' in c ? [c.requires.if, ...c.requires.then] : [];
    if (named.length === 0) problems.push('a constraint names no property');
    for (const k of named) if (!keys.has(k)) problems.push(`a constraint names unknown property ${k}`);
    if (typeof c.message !== 'string' || !c.message) problems.push('a constraint needs a message');
  }
  return problems;
}

function typeError(p: ImporterPropertyDef, value: unknown): ImporterPropertyError | null {
  const fail = (message: string): ImporterPropertyError => ({ key: p.key, message: `${p.label}: ${message}`, kind: 'type' });
  switch (p.type) {
    case 'string': case 'text': case 'path': case 'secret':
      return typeof value === 'string' ? null : fail('must be text');
    case 'boolean':
      return typeof value === 'boolean' ? null : fail('must be true or false');
    case 'integer':
      return typeof value === 'number' && Number.isInteger(value) ? null : fail('must be a whole number');
    case 'number':
      return typeof value === 'number' && Number.isFinite(value) ? null : fail('must be a number');
    case 'enum':
      return typeof value === 'string' ? null : fail('must be one of the options');
    case 'multiEnum':
      return (Array.isArray(value) && value.every((v) => typeof v === 'string')) || isBooleanMap(value)
        ? null : fail('must be a list of options');
    case 'globList': case 'stringList':
      return Array.isArray(value) && value.every((v) => typeof v === 'string') ? null : fail('must be a list of text values');
    default:
      return null;
  }
}

/**
 * Validate configuration values against a schema. Hidden properties are not
 * required. Readiness is derived from `required` and `constraints` only, so a
 * source with a malformed optional field can still be reported as configured
 * while the form shows the field error.
 */
export function validateImporterProperties(schema: ImporterPropertySchema, values: ImporterPropertyValues): ImporterPropertyValidation {
  const errors: ImporterPropertyError[] = [];
  for (const problem of propertySchemaProblems(schema)) errors.push({ message: problem, kind: 'schema' });
  if (errors.length > 0) return { ok: false, ready: false, errors };

  for (const p of schema.properties) {
    const visible = evaluatePropertyCondition(p.visibleWhen, values);
    const value = values[p.key];
    if (!isPropertySet(value)) {
      if (p.required && visible) {
        errors.push({ key: p.key, message: p.requiredMessage ?? `${p.label} is required`, kind: 'required' });
      }
      continue;
    }
    const wrongType = typeError(p, value);
    if (wrongType) { errors.push(wrongType); continue; }

    if (typeof value === 'string') {
      if (p.minLength !== undefined && value.length < p.minLength) errors.push({ key: p.key, message: `${p.label} needs at least ${p.minLength} characters`, kind: 'range' });
      if (p.maxLength !== undefined && value.length > p.maxLength) errors.push({ key: p.key, message: `${p.label} allows at most ${p.maxLength} characters`, kind: 'range' });
      if (p.pattern && !new RegExp(p.pattern, 'u').test(value)) errors.push({ key: p.key, message: `${p.label} has an invalid format`, kind: 'pattern' });
      if (p.type === 'enum' && !(p.options ?? []).some((o) => o.value === value)) errors.push({ key: p.key, message: `${p.label}: ${JSON.stringify(value)} is not an option`, kind: 'option' });
      if (p.type === 'path' && p.extensions && p.extensions.length > 0) {
        const lower = value.toLowerCase();
        if (!p.extensions.some((ext) => lower.endsWith(ext.toLowerCase()))) {
          errors.push({ key: p.key, message: `${p.label} must end with ${p.extensions.join(' or ')}`, kind: 'pattern' });
        }
      }
    }
    if (typeof value === 'number') {
      if (p.min !== undefined && value < p.min) errors.push({ key: p.key, message: `${p.label} must be at least ${p.min}`, kind: 'range' });
      if (p.max !== undefined && value > p.max) errors.push({ key: p.key, message: `${p.label} must be at most ${p.max}`, kind: 'range' });
    }
    if (p.type === 'multiEnum') {
      const chosen = new Set(multiEnumSelection(value));
      const options = new Map((p.options ?? []).map((o) => [o.value, o]));
      for (const v of chosen) {
        const option = options.get(v);
        if (!option) { if (!Array.isArray(value)) continue; errors.push({ key: p.key, message: `${p.label}: ${JSON.stringify(v)} is not an option`, kind: 'option' }); continue; }
        for (const r of option.requires ?? []) {
          if (!chosen.has(r)) errors.push({ key: p.key, message: `${p.label}: ${option.label} needs ${options.get(r)?.label ?? r}`, kind: 'option' });
        }
      }
    }
  }

  for (const c of schema.constraints ?? []) {
    if ('oneOf' in c) {
      if (!c.oneOf.some((k) => isPropertySet(values[k]))) errors.push({ keys: c.oneOf, message: c.message, kind: 'constraint' });
    } else if ('exactlyOne' in c) {
      if (c.exactlyOne.filter((k) => isPropertySet(values[k])).length !== 1) errors.push({ keys: c.exactlyOne, message: c.message, kind: 'constraint' });
    } else if ('requires' in c) {
      if (isPropertySet(values[c.requires.if]) && !c.requires.then.every((k) => isPropertySet(values[k]))) {
        errors.push({ keys: [c.requires.if, ...c.requires.then], message: c.message, kind: 'constraint' });
      }
    }
  }

  const ready = !errors.some((e) => e.kind === 'required' || e.kind === 'constraint' || e.kind === 'schema');
  return { ok: errors.length === 0, ready, errors };
}

/** Values with every unset property filled from its `default`. */
export function withPropertyDefaults(schema: ImporterPropertySchema, values: ImporterPropertyValues): ImporterPropertyValues {
  const out: ImporterPropertyValues = { ...values };
  for (const p of schema.properties) {
    if (out[p.key] === undefined && p.default !== undefined) out[p.key] = structuredCloneSafe(p.default);
  }
  return out;
}

function structuredCloneSafe<T>(value: T): T {
  return value === null || typeof value !== 'object' ? value : JSON.parse(JSON.stringify(value)) as T;
}

/** Keys of the `path` properties: the core resolves each to an absolute path. */
export function pathPropertyKeys(schema: ImporterPropertySchema): string[] {
  return schema.properties.filter((p) => p.type === 'path').map((p) => p.key);
}

/** What `importers.describe` returns for one importer. */
export interface ImporterDescription {
  importerId: string;
  version: string;
  displayName: string;
  sourceType: string;
  configVersion: number;
  schema: ImporterPropertySchema;
  presentation: { label: string; icon?: string; color?: string };
}

export interface DescribeImporterParams {
  /** Manifest ID, source type or legacy name. */
  importer: string;
  /** Exact package version for an existing source; omitted selects the newest installed version. */
  version?: string;
}

// ── Stored values for validation ──────────────────────────────────────────

/**
 * Property values as the validator and readiness read them. A `multiEnum`
 * stored as a boolean map (WP3 keeps that form, because it records explicit
 * `false` entries) becomes the list of enabled options; every other value is
 * taken by key unchanged.
 */
export function propertyValuesForValidation(schema: ImporterPropertySchema, properties: ImporterPropertyValues | undefined): ImporterPropertyValues {
  const values: ImporterPropertyValues = { ...(properties ?? {}) };
  for (const p of schema.properties) {
    const raw = values[p.key];
    if (p.type === 'multiEnum' && raw && typeof raw === 'object' && !Array.isArray(raw)) {
      values[p.key] = (p.options ?? []).map((o) => o.value).filter((v) => (raw as Record<string, unknown>)[v] === true);
    }
  }
  return values;
}
