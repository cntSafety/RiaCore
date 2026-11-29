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
 * importer-config-envelope.ts — the stored and exchanged form of a source's
 * importer configuration (importer plug-in proposal §4, plan WP3).
 *
 * ```json
 * { "importer": { "id": "com.example.importer.sample", "version": "0.1.0" },
 *   "configVersion": 1,
 *   "core": { "namespace": "SW_REQ", "source_name": "Software requirements" },
 *   "properties": { "needs_file": "docs/_build/needs.json" } }
 * ```
 *
 * The envelope replaces the former `ImportConfigData` field union. It is stored
 * as `RIA_SRC_Source.config_data`, and the YAML mirror is a direct
 * serialization of it, so save, export and import carry every property without
 * a per-field adapter. `properties` holds values by property key exactly as
 * they were saved, including keys the current schema does not declare.
 *
 * Earlier stored forms (the flat `config_data` blob and the flat YAML file) are
 * converted by the `envelopeFrom…` functions. Configuration-version migration
 * uses only the declarative `renamedFrom`, `valueMap` and `removed` entries of
 * the property schema, so it never needs importer code.
 *
 * No Node or DOM dependencies: core, CLI and renderer share this module.
 */

import type { ImporterPropertySchema, ImporterPropertyValues } from './importer-properties.js';

/** The importer a configuration is written for. */
export interface ImporterConfigBinding {
  /** Manifest ID, e.g. `com.example.importer.sample`. */
  id: string;
  /** Importer package version the configuration was written with. */
  version: string;
}

/** Core-owned configuration; an importer never declares these keys. */
export interface ImporterConfigCore {
  namespace: string;
  source_name: string;
}

export interface ImporterConfigEnvelope {
  importer: ImporterConfigBinding;
  /** The property schema's `configVersion` the properties follow. */
  configVersion: number;
  core: ImporterConfigCore;
  properties: ImporterPropertyValues;
}

/**
 * The flat configuration blob stored before the envelope. Read only by the
 * conversion below; nothing writes it any more.
 */
export interface LegacyImportConfigData {
  namespace?: string;
  source_name?: string;
  project_dir?: string;
  scan_result_dir?: string;
  needs_file?: string;
  files_include?: string[];
  files_exclude?: string[];
  elements?: Record<string, boolean>;
  sourceType?: string;
  [key: string]: unknown;
}

/** Legacy configurations follow the first property layout. */
export const LEGACY_CONFIG_VERSION = 1;

/**
 * Keys of the flat forms that selected an importer instead of configuring it.
 * The envelope's `importer` replaces them, so the conversion drops them.
 */
export const LEGACY_ROUTING_KEYS: readonly string[] = ['sourceType', 'importerId', 'importer', 'format', 'configVersion'];

const CORE_KEYS = new Set(['namespace', 'source_name']);

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function cloneValue<T>(value: T): T {
  return value === null || typeof value !== 'object' ? value : JSON.parse(JSON.stringify(value)) as T;
}

/** Problems with an envelope's shape; an empty list is a valid envelope. */
export function importerConfigEnvelopeProblems(value: unknown): string[] {
  if (!isPlainObject(value)) return ['configuration is not an object'];
  const problems: string[] = [];
  const importer = value.importer;
  if (!isPlainObject(importer)) problems.push('importer must be an object with id and version');
  else {
    if (typeof importer.id !== 'string' || importer.id.length === 0) problems.push('importer.id must be a non-empty text');
    if (typeof importer.version !== 'string') problems.push('importer.version must be text');
  }
  if (!Number.isInteger(value.configVersion) || (value.configVersion as number) < 1) problems.push('configVersion must be a positive integer');
  const core = value.core;
  if (!isPlainObject(core)) problems.push('core must be an object with namespace and source_name');
  else {
    if (typeof core.namespace !== 'string') problems.push('core.namespace must be text');
    if (core.source_name !== undefined && typeof core.source_name !== 'string') problems.push('core.source_name must be text');
    for (const key of Object.keys(core)) if (!CORE_KEYS.has(key)) problems.push(`core.${key} is not a core key`);
  }
  if (!isPlainObject(value.properties)) problems.push('properties must be an object');
  else for (const key of Object.keys(value.properties)) if (CORE_KEYS.has(key)) problems.push(`properties.${key} is owned by the core`);
  return problems;
}

export function isImporterConfigEnvelope(value: unknown): value is ImporterConfigEnvelope {
  return importerConfigEnvelopeProblems(value).length === 0;
}

/**
 * True when a parsed document claims to be an envelope (it has `properties` or
 * `core` objects, or an `importer` object). Such a document is validated as an
 * envelope and never silently read as a flat legacy file.
 */
export function looksLikeImporterConfigEnvelope(value: unknown): boolean {
  return isPlainObject(value) && (isPlainObject(value.properties) || isPlainObject(value.core) || isPlainObject(value.importer));
}

/** A deep copy with keys in the canonical order, for storage and YAML. */
export function canonicalImporterConfigEnvelope(envelope: ImporterConfigEnvelope): ImporterConfigEnvelope {
  const properties: ImporterPropertyValues = {};
  for (const [key, value] of Object.entries(envelope.properties)) {
    if (value !== undefined) properties[key] = cloneValue(value);
  }
  return {
    importer: { id: envelope.importer.id, version: envelope.importer.version },
    configVersion: envelope.configVersion,
    core: { namespace: envelope.core.namespace, source_name: envelope.core.source_name ?? envelope.core.namespace },
    properties,
  };
}

interface LegacyFallback {
  namespace?: string;
  sourceName?: string;
}

function coreFrom(raw: Record<string, unknown>, fallback: LegacyFallback | undefined): ImporterConfigCore {
  const namespace = typeof raw.namespace === 'string' && raw.namespace.length > 0
    ? raw.namespace
    : (fallback?.namespace ?? '');
  const sourceName = typeof raw.source_name === 'string' && raw.source_name.length > 0
    ? raw.source_name
    : (fallback?.sourceName || namespace);
  return { namespace, source_name: sourceName };
}

/**
 * Convert the flat `config_data` blob stored before the envelope. Every key
 * except the core and routing keys becomes a property, value for value.
 */
export function envelopeFromLegacyConfigData(
  legacy: LegacyImportConfigData | Record<string, unknown>,
  importer: ImporterConfigBinding,
  fallback?: LegacyFallback,
): ImporterConfigEnvelope {
  const raw = legacy as Record<string, unknown>;
  const properties: ImporterPropertyValues = {};
  for (const [key, value] of Object.entries(raw)) {
    if (CORE_KEYS.has(key) || LEGACY_ROUTING_KEYS.includes(key)) continue;
    if (value === undefined || value === null) continue;
    properties[key] = cloneValue(value);
  }
  return {
    importer: { ...importer },
    configVersion: LEGACY_CONFIG_VERSION,
    core: coreFrom(raw, fallback),
    properties,
  };
}

/**
 * Convert a flat YAML configuration file, the format before the envelope.
 *
 * `files.include` / `files.exclude` become `files_include` / `files_exclude`,
 * defaulting to the schema's `default` (else an empty list); `elements`
 * defaults to an empty map. These defaults are the ones every former YAML
 * adapter applied. Every other top-level key except the core and routing keys
 * is carried verbatim, so a key that today's adapters dropped (`needs_file` in
 * the run path, RIA-GAP-028) is kept.
 */
export function envelopeFromLegacyYaml(
  doc: Record<string, unknown>,
  importer: ImporterConfigBinding,
  options: { fallback?: LegacyFallback; schema?: ImporterPropertySchema } = {},
): ImporterConfigEnvelope {
  const properties: ImporterPropertyValues = {};
  for (const [key, value] of Object.entries(doc)) {
    if (CORE_KEYS.has(key) || LEGACY_ROUTING_KEYS.includes(key) || key === 'files') continue;
    if (value === undefined || value === null) continue;
    properties[key] = cloneValue(value);
  }
  const files = isPlainObject(doc.files) ? doc.files : {};
  const schemaDefault = (key: string): string[] => {
    const declared = options.schema?.properties.find((p) => p.key === key)?.default;
    return Array.isArray(declared) ? declared.map(String) : [];
  };
  properties.files_include = Array.isArray(files.include)
    ? files.include.map(String)
    : Array.isArray(properties.files_include) ? (properties.files_include as unknown[]).map(String) : schemaDefault('files_include');
  properties.files_exclude = Array.isArray(files.exclude)
    ? files.exclude.map(String)
    : Array.isArray(properties.files_exclude) ? (properties.files_exclude as unknown[]).map(String) : schemaDefault('files_exclude');
  if (!isPlainObject(properties.elements) && !Array.isArray(properties.elements)) properties.elements = {};
  return {
    importer: { ...importer },
    configVersion: LEGACY_CONFIG_VERSION,
    core: coreFrom(doc, options.fallback),
    properties,
  };
}

export interface ReadImporterConfigResult {
  envelope: ImporterConfigEnvelope;
  /** `legacy` when the document was a flat file or blob and was converted. */
  format: 'envelope' | 'legacy';
}

/**
 * Read a parsed configuration document — an envelope, or a flat legacy YAML
 * file or blob — as an envelope. A document that claims to be an envelope but
 * is malformed throws with its problems instead of being read as legacy.
 */
export function readImporterConfigDocument(
  doc: unknown,
  importer: ImporterConfigBinding,
  options: { fallback?: LegacyFallback; schema?: ImporterPropertySchema; legacyForm?: 'yaml' | 'stored' } = {},
): ReadImporterConfigResult {
  if (looksLikeImporterConfigEnvelope(doc)) {
    const problems = importerConfigEnvelopeProblems(doc);
    if (problems.length > 0) throw new Error(`Invalid importer configuration: ${problems.join('; ')}`);
    return { envelope: canonicalImporterConfigEnvelope(doc as ImporterConfigEnvelope), format: 'envelope' };
  }
  if (!isPlainObject(doc)) throw new Error('Invalid importer configuration: not an object');
  const envelope = options.legacyForm === 'stored'
    ? envelopeFromLegacyConfigData(doc, importer, options.fallback)
    : envelopeFromLegacyYaml(doc, importer, options);
  return { envelope, format: 'legacy' };
}

export interface ImporterConfigMigration {
  envelope: ImporterConfigEnvelope;
  /** Human-readable list of the declarative steps that were applied. */
  applied: string[];
  /** Set when the configuration cannot be migrated to the schema. */
  problems: string[];
}

function mapValue(value: unknown, map: Record<string, string>): unknown {
  if (typeof value === 'string') return Object.prototype.hasOwnProperty.call(map, value) ? map[value] : value;
  if (Array.isArray(value)) return value.map((v) => mapValue(v, map));
  if (isPlainObject(value)) {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) {
      const key = Object.prototype.hasOwnProperty.call(map, k) ? map[k] : k;
      if (!(key in out) || key === k) out[key] = v;
    }
    return out;
  }
  return value;
}

/**
 * Migrate an envelope to the schema's `configVersion` with its declarative
 * entries: `renamedFrom` moves a value to its new key (an existing value under
 * the new key wins), `valueMap` rewrites old values, and `removed` drops keys.
 * A configuration newer than the schema is left unchanged and reported.
 */
export function migrateImporterConfigEnvelope(
  envelope: ImporterConfigEnvelope,
  schema: ImporterPropertySchema,
): ImporterConfigMigration {
  const current = canonicalImporterConfigEnvelope(envelope);
  if (current.configVersion === schema.configVersion) return { envelope: current, applied: [], problems: [] };
  if (current.configVersion > schema.configVersion) {
    return {
      envelope: current,
      applied: [],
      problems: [
        `The configuration has configVersion ${current.configVersion}, but importer ${current.importer.id} ` +
        `supports configVersion ${schema.configVersion}. It was saved by a newer importer version.`,
      ],
    };
  }
  const applied: string[] = [];
  const properties = current.properties;
  for (const p of schema.properties) {
    for (const old of p.renamedFrom ?? []) {
      if (!(old in properties)) continue;
      if (!(p.key in properties)) {
        properties[p.key] = properties[old];
        applied.push(`renamed ${old} to ${p.key}`);
      } else {
        applied.push(`dropped ${old}; ${p.key} is already set`);
      }
      delete properties[old];
    }
  }
  for (const p of schema.properties) {
    if (!p.valueMap || !(p.key in properties)) continue;
    const before = JSON.stringify(properties[p.key]);
    properties[p.key] = mapValue(properties[p.key], p.valueMap);
    if (JSON.stringify(properties[p.key]) !== before) applied.push(`mapped values of ${p.key}`);
  }
  for (const key of schema.removed ?? []) {
    if (key in properties) {
      delete properties[key];
      applied.push(`removed ${key}`);
    }
  }
  return { envelope: { ...current, configVersion: schema.configVersion, properties }, applied, problems: [] };
}
