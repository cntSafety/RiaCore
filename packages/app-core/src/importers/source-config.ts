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
 * source-config.ts — reading, converting and writing a source's configuration
 * envelope (importer plug-in plan WP3, proposal §4 "Storage and interchange").
 *
 * Every path that stores or exchanges a source configuration goes through this
 * module: the dispatch channels (get/save/export/import, runs), provisioning,
 * the orchestration's YAML path, the CLI and the load-time conversion. The
 * envelope type and its pure conversions live in `@riacore/app-contracts`; this
 * module adds the importer catalog lookup, YAML text and DB access.
 *
 * Stored forms:
 *   - `RIA_SRC_Source.config_data` holds the envelope as JSON;
 *   - `RIA_SRC_Source.config` (the source metadata blob) holds
 *     `propertySchema`, the snapshot of the property schema the configuration
 *     was saved against;
 *   - the YAML mirror is `stringify(envelope)`.
 *
 * Earlier flat forms are converted where they are read, and once per workspace
 * open by `convertLegacySourceConfigurations`.
 */

import * as fs from 'node:fs';
import { parse as parseYaml, stringify as stringifyYaml } from 'yaml';
import {
  canonicalImporterConfigEnvelope,
  migrateImporterConfigEnvelope,
  multiEnumSelection,
  readImporterConfigDocument,
} from '@riacore/app-contracts';
import type {
  ImporterConfigBinding,
  ImporterConfigEnvelope,
  ImporterPropertySchema,
  ImporterPropertyValues,
} from '@riacore/app-contracts';
import type { IDbModule } from '../db/db-module.js';
import { createImporterRegistry, type IImporterRegistry } from './importer-registry.js';
import type { ImporterCatalogEntry } from './importer-catalog.js';

/** The installed importer a configuration is read and written for. */
export interface SourceConfigBinding {
  importer: ImporterConfigBinding;
  sourceType: string;
  configVersion: number;
  schema: ImporterPropertySchema;
}

let defaultRegistry: IImporterRegistry | null = null;

/** The shared default registry, for hosts and tests that supply none. */
function fallbackRegistry(): IImporterRegistry {
  if (!defaultRegistry) defaultRegistry = createImporterRegistry();
  return defaultRegistry;
}

/** The binding of one catalog entry. */
export function bindingFromEntry(entry: Pick<ImporterCatalogEntry, 'manifest' | 'propertySchema'>): SourceConfigBinding {
  return {
    importer: { id: entry.manifest.id, version: entry.manifest.version },
    sourceType: entry.manifest.sourceType,
    configVersion: entry.propertySchema.configVersion,
    schema: entry.propertySchema,
  };
}

/**
 * The installed importer for a stored source type, manifest ID or legacy
 * name, with its property schema. Null when no installed importer matches.
 */
export function sourceConfigBinding(
  registry: IImporterRegistry | undefined,
  importer: string,
  /** The exact version a source is bound to (plan WP17); unavailable means no binding. */
  version?: string,
): SourceConfigBinding | null {
  if (!importer) return null;
  const lookup = (r: IImporterRegistry): SourceConfigBinding | null => {
    const any = r.findById?.(importer) ?? r.findBySourceType(importer) ?? r.findByName(importer);
    const descriptor = version
      ? r.findVersion?.(any?.id ?? importer, version)
        ?? (!r.findVersion && any?.version === version ? any : null)
      : any;
    const entry = descriptor ? r.entryFor?.(descriptor) : null;
    if (!descriptor || !entry || (version && entry.manifest.version !== version)) return null;
    return bindingFromEntry(entry);
  };
  // A catalog-backed registry is authoritative, including packages it refuses
  // or no longer contains. Only minimal legacy registries use the default.
  if (registry?.entryFor) return lookup(registry);
  return (registry ? lookup(registry) : null) ?? lookup(fallbackRegistry());
}

/** The exact importer version a stored envelope (JSON text or object) is bound to, if any (plan WP17). */
export function boundVersionOf(stored: unknown): string | undefined {
  let value = stored;
  if (typeof value === 'string') {
    try { value = JSON.parse(value); } catch { return undefined; }
  }
  const importer = (value as { importer?: { version?: unknown } } | null)?.importer;
  return typeof importer?.version === 'string' && importer.version ? importer.version : undefined;
}

/** Thrown when a source names an importer that is not installed. */
export function unknownImporterError(importer: string): Error {
  return new Error(`No installed importer matches '${importer}'; its configuration cannot be read.`);
}

export interface StoredConfigRead {
  envelope: ImporterConfigEnvelope;
  /** True when the stored value was a flat legacy blob and was converted. */
  converted: boolean;
}

/**
 * Parse a stored `config_data` value. Throws on invalid JSON, so the caller
 * can treat a corrupt record as a defect; a legacy flat blob is converted.
 */
export function readStoredConfigData(
  raw: string,
  binding: SourceConfigBinding,
  fallback?: { namespace?: string; sourceName?: string },
): StoredConfigRead {
  const parsed = JSON.parse(raw) as unknown;
  const { envelope, format } = readImporterConfigDocument(parsed, binding.importer, {
    fallback, schema: binding.schema, legacyForm: 'stored',
  });
  return { envelope, converted: format === 'legacy' };
}

/** Parse YAML text, an envelope or a flat legacy file, as an envelope. */
export function readConfigYamlText(
  text: string,
  binding: SourceConfigBinding,
  fallback?: { namespace?: string; sourceName?: string },
): StoredConfigRead {
  const parsed = parseYaml(text) as unknown;
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('YAML did not parse to an object');
  const { envelope, format } = readImporterConfigDocument(parsed, binding.importer, {
    fallback, schema: binding.schema, legacyForm: 'yaml',
  });
  return { envelope, converted: format === 'legacy' };
}

export function readConfigYamlFile(
  filePath: string,
  binding: SourceConfigBinding,
  fallback?: { namespace?: string; sourceName?: string },
): StoredConfigRead {
  return readConfigYamlText(fs.readFileSync(filePath, 'utf-8'), binding, fallback);
}

/** The importer a YAML document names, if any: `importer.id`, `importer`, or `sourceType`. */
export function importerNamedByDocument(doc: unknown): string | null {
  if (!doc || typeof doc !== 'object') return null;
  const d = doc as Record<string, unknown>;
  if (d.importer && typeof d.importer === 'object' && typeof (d.importer as Record<string, unknown>).id === 'string') {
    return (d.importer as Record<string, string>).id;
  }
  if (typeof d.importer === 'string' && d.importer) return d.importer;
  if (typeof d.sourceType === 'string' && d.sourceType) return d.sourceType;
  return null;
}

/**
 * Migrate to the supplied binding's configVersion and stamp that exact
 * importer version. Ordinary configuration operations resolve the stored
 * binding first; explicit version changes supply their reviewed target.
 * Refuses another importer or a configVersion newer than the target schema.
 */
export function envelopeForInstalledImporter(
  envelope: ImporterConfigEnvelope,
  binding: SourceConfigBinding,
): { envelope: ImporterConfigEnvelope; applied: string[] } {
  if (envelope.importer.id !== binding.importer.id) {
    throw new Error(
      `The configuration is for importer '${envelope.importer.id}', but the source uses '${binding.importer.id}'.`,
    );
  }
  const migration = migrateImporterConfigEnvelope(envelope, binding.schema);
  if (migration.problems.length > 0) throw new Error(migration.problems.join(' '));
  return {
    envelope: { ...migration.envelope, importer: { ...binding.importer } },
    applied: migration.applied,
  };
}

/** The YAML mirror: a direct serialization of the envelope. */
export function configYaml(envelope: ImporterConfigEnvelope): string {
  return stringifyYaml(canonicalImporterConfigEnvelope(envelope));
}

/** The `config_data` column value. */
export function configDataJson(envelope: ImporterConfigEnvelope): string {
  return JSON.stringify(canonicalImporterConfigEnvelope(envelope));
}

/** A string property value, or undefined when unset or not text. */
export function stringProperty(envelope: ImporterConfigEnvelope, key: string): string | undefined {
  const value = envelope.properties[key];
  return typeof value === 'string' ? value : undefined;
}

/**
 * The values a schema property shows in a form: a stored `multiEnum` boolean
 * map is completed with the property's `default` options, so an option the
 * stored map never mentions shows its default.
 */
export function multiEnumMapWithDefaults(value: unknown, def: ImporterPropertySchema['properties'][number]): Record<string, boolean> {
  const map: Record<string, boolean> = {};
  if (Array.isArray(def.default)) {
    for (const option of def.options ?? []) map[option.value] = (def.default as unknown[]).includes(option.value);
  }
  if (Array.isArray(value)) {
    for (const option of def.options ?? []) map[option.value] = (value as unknown[]).includes(option.value);
  } else if (value && typeof value === 'object') {
    Object.assign(map, value as Record<string, boolean>);
  }
  return map;
}

/**
 * The configuration object the in-process importer runtimes read (the
 * transitional adapter's flat shape): core keys, every stored property by
 * key, and the legacy `files` / `elements` fields. A `multiEnum` stored as an
 * option list is handed over as the boolean map the runtimes expect.
 */
export function runtimeConfigFromEnvelope(
  envelope: ImporterConfigEnvelope,
  schema: ImporterPropertySchema,
): Record<string, unknown> & { namespace: string; source_name: string } {
  const properties: ImporterPropertyValues = { ...envelope.properties };
  for (const p of schema.properties) {
    if (p.type !== 'multiEnum' || !Array.isArray(properties[p.key])) continue;
    const chosen = new Set(multiEnumSelection(properties[p.key]));
    properties[p.key] = Object.fromEntries((p.options ?? []).map((o) => [o.value, chosen.has(o.value)]));
  }
  const list = (value: unknown): string[] => (Array.isArray(value) ? value.map(String) : []);
  return {
    base_url: 'http://localhost:8080',
    ...properties,
    namespace: envelope.core.namespace,
    source_name: envelope.core.source_name,
    files: { include: list(properties.files_include), exclude: list(properties.files_exclude) },
    elements: properties.elements && typeof properties.elements === 'object' ? properties.elements : {},
  };
}

// ── Load-time conversion ──────────────────────────────────────────────────────

export interface LegacySourceConfigConversion {
  converted: string[];
  skipped: Array<{ sourceId: string; reason: string }>;
}

/**
 * Convert every stored flat `config_data` blob to an envelope, once, at
 * workspace open. Idempotent: an envelope is left as it is. Only the DB is
 * written; the converted records reach `ria-data/` with the next store, and
 * every reader also converts on read, so a workspace loaded later from
 * unconverted files behaves the same.
 *
 * A source whose importer is not installed, or whose record is not valid JSON,
 * is skipped and reported: there is no importer ID to write, and a corrupt
 * record must stay visible (see `ensureSourceConfigData`).
 */
export async function convertLegacySourceConfigurations(
  db: Pick<IDbModule, 'runQuery'>,
  registry?: IImporterRegistry,
): Promise<LegacySourceConfigConversion> {
  const result: LegacySourceConfigConversion = { converted: [], skipped: [] };
  const rows = await db.runQuery(
    `MATCH (s:RIA_SRC_Source)
     RETURN s.source_id AS sourceId, s.source_type AS sourceType, s.config_data AS configData,
            s.config AS config, s.target_namespace AS namespace, s.name AS name`,
  );
  for (const row of rows) {
    const sourceId = String(row.sourceId ?? '');
    const raw = row.configData === null || row.configData === undefined ? '' : String(row.configData);
    if (!sourceId || !raw) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      result.skipped.push({ sourceId, reason: 'config_data is not valid JSON' });
      continue;
    }
    if (parsed && typeof parsed === 'object' && 'properties' in (parsed as object)) continue;
    const binding = sourceConfigBinding(registry, String(row.sourceType ?? ''));
    if (!binding) {
      result.skipped.push({ sourceId, reason: `no installed importer for source type '${String(row.sourceType ?? '')}'` });
      continue;
    }
    let envelope: ImporterConfigEnvelope;
    try {
      ({ envelope } = readStoredConfigData(raw, binding, {
        namespace: String(row.namespace ?? ''), sourceName: String(row.name ?? ''),
      }));
    } catch (err) {
      result.skipped.push({ sourceId, reason: err instanceof Error ? err.message : String(err) });
      continue;
    }
    const meta = mergeSchemaSnapshot(row.config, binding.schema);
    await db.runQuery(
      `MATCH (s:RIA_SRC_Source) WHERE s.source_id = $sourceId
       SET s.config_data = $configData, s.config = $config`,
      { sourceId, configData: configDataJson(envelope), config: meta },
    );
    result.converted.push(sourceId);
  }
  return result;
}

/** The source metadata blob with `propertySchema` set to the given snapshot. */
export function mergeSchemaSnapshot(rawMeta: unknown, schema: ImporterPropertySchema): string {
  let meta: Record<string, unknown> = {};
  try {
    const parsed = JSON.parse(String(rawMeta ?? '{}')) as unknown;
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) meta = parsed as Record<string, unknown>;
  } catch { /* an unreadable blob is replaced, as every metadata writer does */ }
  meta.propertySchema = schema;
  delete meta.metamodelPath;
  return JSON.stringify(meta);
}
