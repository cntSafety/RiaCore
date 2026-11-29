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
 * version-change.ts — exact version binding, the version-change preview and
 * the workspace importer summary (importer plug-in plan WP17, proposal §2
 * "Versions in parallel" and "Workspace importer record").
 *
 * - A source is bound to one exact `{ importerId, version }` (its envelope's
 *   `importer`). Installing another version changes no source; the source
 *   then reports `newer-version-available` and the user moves it explicitly.
 * - `previewVersionChange` compares the declared data of the bound and the
 *   target package before anything changes: the property schema (types,
 *   defaults, requiredness, options and constraints) and the configuration
 *   migration it implies, the metamodel versions each one writes and whether
 *   the namespace's current version can be kept, the capabilities, and
 *   whether the target still needs the user's approval. Categorization rules
 *   (UCM, plan P3) and Level 1 views (P5) do not exist yet, so the preview
 *   says so. Code can differ arbitrarily; every run still stages, validates
 *   and assesses boundary impact.
 * - Moving to an older version is allowed only when it writes the
 *   namespace's current metamodel version; a namespace never moves back.
 * - `writeImportersLock` writes `ria-config/importers.lock.yaml`: every
 *   `id@version` that produced current content, with its digest, from the
 *   sources' last published provenance.
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import { stringify as stringifyYaml } from 'yaml';
import type { ImportRunProvenance, ImporterEffectiveState, ImporterPropertySchema, PropertySchemaChange, VersionChangePreview } from '@riacore/app-contracts';
export type { PropertySchemaChange, VersionChangePreview };
import { isReservedNamespaceName, migrateImporterConfigEnvelope as migrateEnvelope } from '@riacore/app-contracts';
import type { IDbModule } from '../db/db-module.js';
import type { ImporterCatalogEntry } from './importer-catalog.js';
import { compareImporterVersions, importerVersionKey } from './importer-version.js';

export const IMPORTERS_LOCK_FILE = path.join('ria-config', 'importers.lock.yaml');
export const IMPORTERS_LOCK_ENCODING = 'ria-importers-lock/1';

/** Presentation-only fields a property may change without it being a schema change. */
const COSMETIC_FIELDS = new Set(['label', 'description', 'help', 'group', 'order', 'placeholder']);

function capabilities(entry: ImporterCatalogEntry | null): string[] {
  return Object.entries(entry?.manifest.capabilities ?? {})
    .filter(([key, value]) => value === true && key !== 'maxHeapMb')
    .map(([key]) => key)
    .sort();
}

function writes(entry: ImporterCatalogEntry | null): number[] {
  return entry ? Object.keys(entry.manifest.metamodel.writes).map(Number).sort((a, b) => a - b) : [];
}

function show(value: unknown): string {
  return value === undefined ? 'unset' : JSON.stringify(value);
}

/** Differences between two property schemas, by property key. */
export function diffPropertySchemas(from: ImporterPropertySchema | null, to: ImporterPropertySchema): VersionChangePreview['properties'] {
  const before = new Map((from?.properties ?? []).map((p) => [p.key, p as unknown as Record<string, unknown>]));
  const after = new Map(to.properties.map((p) => [p.key, p as unknown as Record<string, unknown>]));
  const added = [...after.keys()].filter((k) => !before.has(k)).sort();
  const removed = [...before.keys()].filter((k) => !after.has(k)).sort();
  const changed: PropertySchemaChange[] = [];
  for (const [key, next] of after) {
    const prev = before.get(key);
    if (!prev) continue;
    const fields = [...new Set([...Object.keys(prev), ...Object.keys(next)])].filter((f) => f !== 'key' && !COSMETIC_FIELDS.has(f)).sort();
    const changes = fields
      .filter((f) => JSON.stringify(prev[f]) !== JSON.stringify(next[f]))
      .map((f) => `${f}: ${show(prev[f])} → ${show(next[f])}`);
    if (changes.length) changed.push({ key, changes });
  }
  return {
    configVersion: { from: from?.configVersion ?? null, to: to.configVersion },
    added, removed, changed, migration: [], migrationProblems: [],
  };
}

/**
 * The preview of moving a source from its bound package to `to`. Pure:
 * the caller supplies the namespace's current family version, the stored
 * envelope and the target's effective state.
 */
export function previewVersionChange(input: {
  sourceId: string;
  namespace: string;
  from: ImporterCatalogEntry | null;
  /** The bound version when its package is not installed. */
  fromKey?: { importerId: string; version: string } | null;
  to: ImporterCatalogEntry;
  currentMetamodelVersion: number | null;
  storedEnvelope: unknown;
  targetState: ImporterEffectiveState;
}): VersionChangePreview {
  const { from, to } = input;
  const properties = diffPropertySchemas(from?.propertySchema ?? null, to.propertySchema);
  if (input.storedEnvelope && typeof input.storedEnvelope === 'object') {
    const migration = migrateEnvelope(input.storedEnvelope as never, to.propertySchema);
    properties.migration = migration.applied;
    properties.migrationProblems = migration.problems;
  }
  const toWrites = writes(to);
  const current = input.currentMetamodelVersion;
  const canKeep = current === null || toWrites.includes(current);
  const fromCaps = capabilities(from);
  const toCaps = capabilities(to);
  const fromKey = from ? { importerId: from.manifest.id, version: from.manifest.version } : input.fromKey ?? null;
  let refusal: string | undefined;
  if (fromKey && fromKey.importerId !== to.manifest.id) {
    refusal = `the source uses importer ${fromKey.importerId}, not ${to.manifest.id}`;
  } else if (!canKeep && current !== null && current > Math.max(...toWrites)) {
    refusal = `${importerVersionKey(to.manifest.id, to.manifest.version)} writes ${to.manifest.metamodel.name} version ${toWrites.join(', ')}, ` +
      `but namespace '${input.namespace}' is at version ${current}; a namespace never moves back to an older metamodel version`;
  } else if (!canKeep) {
    refusal = `${importerVersionKey(to.manifest.id, to.manifest.version)} cannot write ${to.manifest.metamodel.name} version ${current}, ` +
      `the version of namespace '${input.namespace}'; the namespace's metamodel version must be updated first (plan WP26)`;
  } else if (properties.migrationProblems.length > 0) {
    refusal = `the stored configuration cannot be migrated: ${properties.migrationProblems.join(' ')}`;
  } else if (!input.targetState.enabled && input.targetState.reason !== 'awaiting-approval' && input.targetState.reason !== 'not-default') {
    refusal = input.targetState.message ?? `${importerVersionKey(to.manifest.id, to.manifest.version)} cannot be used`;
  }
  return {
    sourceId: input.sourceId,
    namespace: input.namespace,
    from: fromKey,
    to: {
      importerId: to.manifest.id, version: to.manifest.version, folder: to.origin.folder,
      builtIn: to.origin.builtIn, digest: to.origin.digest ?? null,
    },
    allowed: refusal === undefined,
    ...(refusal ? { refusal } : {}),
    properties,
    metamodel: {
      family: to.manifest.metamodel.name, current, fromWrites: writes(from), toWrites, canKeep,
      toNewest: Math.max(...toWrites),
    },
    capabilities: { added: toCaps.filter((c) => !fromCaps.includes(c)), removed: fromCaps.filter((c) => !toCaps.includes(c)) },
    targetState: input.targetState,
    categorization: 'No categorization rules yet (UCM, plan P3): nothing to compare.',
    views: 'No Level 1 views yet (plan P5): nothing to compare.',
    note: 'The importer code can differ arbitrarily between versions; every run still stages, validates and assesses boundary impact.',
  };
}

/** Newer installed versions of `entry`'s importer whose state is enabled, newest first. */
export function newerEnabledVersions(
  versions: readonly ImporterCatalogEntry[],
  bound: string,
  enabled: (entry: ImporterCatalogEntry) => boolean,
): ImporterCatalogEntry[] {
  return versions
    .filter((e) => compareImporterVersions(e.manifest.version, bound) > 0 && enabled(e))
    .sort((a, b) => compareImporterVersions(b.manifest.version, a.manifest.version));
}

// ---------------------------------------------------------------------------
// ria-config/importers.lock.yaml
// ---------------------------------------------------------------------------

export interface ImportersLockEntry {
  importer: string;
  digest: string | null;
  folder: 'installation' | 'workspace';
  builtIn: boolean;
  sources: Array<{ sourceId: string; namespace: string; metamodelVersion: number; schemaId: string }>;
}

/** The lock document from the sources' last published provenance. */
export async function importersLock(db: Pick<IDbModule, 'runQuery'>): Promise<{ encoding: string; importers: ImportersLockEntry[] }> {
  const rows = await db.runQuery(`MATCH (s:RIA_SRC_Source) RETURN s.source_id AS id, s.target_namespace AS ns, s.config AS config ORDER BY id`);
  const byKey = new Map<string, ImportersLockEntry>();
  for (const row of rows) {
    const namespace = String(row.ns ?? '');
    if (isReservedNamespaceName(namespace)) continue;
    let meta: { lastPublished?: ImportRunProvenance } = {};
    try { meta = JSON.parse(String(row.config ?? '{}')) as typeof meta; } catch { continue; }
    const p = meta.lastPublished;
    if (!p || typeof p.importerId !== 'string') continue;
    const key = `${importerVersionKey(p.importerId, p.version)}#${p.digest ?? ''}`;
    const entry = byKey.get(key) ?? { importer: importerVersionKey(p.importerId, p.version), digest: p.digest ?? null, folder: p.folder, builtIn: p.builtIn, sources: [] };
    entry.sources.push({ sourceId: String(row.id ?? ''), namespace, metamodelVersion: p.metamodelVersion, schemaId: p.schemaId });
    byKey.set(key, entry);
  }
  const importers = [...byKey.values()].sort((a, b) => a.importer.localeCompare(b.importer) || String(a.digest).localeCompare(String(b.digest)));
  return { encoding: IMPORTERS_LOCK_ENCODING, importers };
}

/**
 * Write `ria-config/importers.lock.yaml`, so a reviewer sees what produced
 * the workspace without opening the database. Written only when its content
 * changes; nothing is written for a workspace without published provenance
 * unless a lock file exists already.
 */
export async function writeImportersLock(db: Pick<IDbModule, 'runQuery'>, workingDir: string): Promise<boolean> {
  const lock = await importersLock(db);
  const file = path.join(workingDir, IMPORTERS_LOCK_FILE);
  const text = `# Importers that produced the current content of this workspace (written by RiaCore).\n${stringifyYaml(lock)}`;
  const existing = fs.existsSync(file) ? fs.readFileSync(file, 'utf-8') : null;
  if (existing === text) return false;
  if (existing === null && lock.importers.length === 0) return false;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, text, 'utf-8');
  fs.renameSync(tmp, file);
  return true;
}
