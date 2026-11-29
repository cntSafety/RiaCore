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
 * Import-source readiness: whether each import source has its mandatory
 * configuration filled in before a run is allowed.
 *
 * Readiness is derived from the importer's property schema — its `required`
 * properties and its `constraints` — through the shared validator in
 * app-contracts (importer plug-in plan WP2). The renderer no longer knows any
 * importer's fields; a source whose importer is unknown, or whose schema has
 * not loaded yet, is never blocked.
 */
import { useQueries } from '@tanstack/react-query';
import { propertyValuesForValidation, validateImporterProperties } from '@riacore/app-contracts';
import type { ImportConfigView, ImportSourceInfo, ImporterDescription, ImporterPropertySchema } from '@riacore/app-contracts';
import { api } from '../api/riacore';

// ── Pure predicate ────────────────────────────────────────────────────────────

/**
 * `true` when `config` satisfies the schema's required properties and
 * constraints. Without a schema (unknown importer) the source is treated as
 * configured, so a type the renderer cannot describe is never blocked.
 */
export function isImportSourceConfigured(config: ImportConfigView, schema: ImporterPropertySchema | undefined): boolean {
  if (!schema) return true;
  const values = propertyValuesForValidation(schema, config.properties);
  return validateImporterProperties(schema, values).ready;
}

// ── Hook ─────────────────────────────────────────────────────────────────────

/**
 * For each import source, fetches (or reuses from cache) its `ImportConfigView`
 * and its importer's description, and evaluates `isImportSourceConfigured`.
 * Returns a `Map<sourceId, boolean>`:
 *   - `true`      → configured and can be run
 *   - `false`     → a required property or a constraint is not satisfied
 *   - not present → still loading (treat as runnable — don't block)
 *
 * Both queries use `staleTime: Infinity`, matching the configuration modal, so
 * they are fetched once per source and importer per workspace session unless
 * invalidated (e.g. after saving the configuration).
 */
export function useImportSourcesReadiness(
  sources: ImportSourceInfo[],
  workingDir: string,
  enabled: boolean,
): Map<string, boolean> {
  const configs = useQueries({
    queries: sources.map((source) => ({
      queryKey: ['imports.getConfig', workingDir || 'no-workspace', source.sourceId] as const,
      queryFn: (): Promise<ImportConfigView> => api.imports.getConfig(source.sourceId),
      enabled,
      staleTime: Infinity,
      gcTime: Infinity,
    })),
  });

  const bindingKey = (config: ImportConfigView) => JSON.stringify([config.importerId ?? config.sourceType, config.importerVersion ?? null]);
  const bindings = [...new Map(configs.flatMap((result) => result.data && !result.data.readOnlyReason ? [[bindingKey(result.data), result.data] as const] : [])).entries()];
  const descriptions = useQueries({
    queries: bindings.map(([, config]) => ({
      queryKey: ['importers.describe', workingDir || 'no-workspace', config.importerId ?? config.sourceType, config.importerVersion ?? null] as const,
      queryFn: (): Promise<ImporterDescription> => api.importers.describe(config.importerId ?? config.sourceType, config.importerVersion),
      enabled,
      staleTime: Infinity,
      gcTime: Infinity,
      retry: false,
    })),
  });
  const schemaByBinding = new Map<string, { schema?: ImporterPropertySchema; settled: boolean }>();
  bindings.forEach(([key], i) => {
    const result = descriptions[i];
    schemaByBinding.set(key, { schema: result?.data?.schema, settled: !!result && (result.isSuccess || result.isError) });
  });

  const readinessMap = new Map<string, boolean>();
  for (let i = 0; i < sources.length; i++) {
    const config = configs[i]?.data;
    if (config === undefined) continue;
    if (config.readOnlyReason) {
      readinessMap.set(sources[i].sourceId, isImportSourceConfigured(config, config.propertySchema));
      continue;
    }
    const described = schemaByBinding.get(bindingKey(config));
    if (!described?.settled) continue;
    readinessMap.set(sources[i].sourceId, isImportSourceConfigured(config, described.schema));
  }
  return readinessMap;
}
