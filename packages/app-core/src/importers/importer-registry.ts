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
 * importer-registry.ts — importer descriptors resolved through the catalog.
 *
 * The catalog (`importer-catalog.ts`) decides which importers exist and which
 * one serves a configuration, from `riaimporter.json` package data only. This
 * registry presents each catalog entry as the `ImporterDescriptor` the
 * orchestration, provisioning and CLI layers consume. It loads no importer
 * code: operations run in importer host processes (plan WP7).
 *
 * Resolution (importer plug-in plan WP1):
 *   - `findById` / `findBySourceType` / `findByName` resolve exactly; a source's
 *     stored importer ID or source type is authoritative;
 *   - `resolve(configPath)` honours an `importer:` or `sourceType:` key, and
 *     otherwise returns the catalog's detection *suggestion*.
 */

import type { ImporterDescriptor } from '@riacore/importer-sdk';
import { createImporterCatalog, type IImporterCatalog, type ImporterCatalogEntry } from './importer-catalog.js';

export interface IImporterRegistry {
  resolve(configPath: string): ImporterDescriptor | null;
  listAvailable(): ImporterDescriptor[];
  /** Legacy descriptor name, manifest ID or source type. */
  findByName(name: string): ImporterDescriptor | null;
  findBySourceType(sourceType: string): ImporterDescriptor | null;
  /**
   * Catalog-backed members. Optional in the interface so hosts and tests can
   * supply a minimal registry; `createImporterRegistry` always provides them.
   */
  findById?(id: string): ImporterDescriptor | null;
  /** One exact version (plan WP16). */
  findVersion?(id: string, version: string): ImporterDescriptor | null;
  /** The catalog entry behind a descriptor. */
  entryFor?(descriptor: ImporterDescriptor): ImporterCatalogEntry | null;
  readonly catalog?: IImporterCatalog;
}

/** The registry `createImporterRegistry` returns: every member present. */
export type CatalogImporterRegistry = Required<IImporterRegistry>;

export function createImporterRegistry(catalog: IImporterCatalog = createImporterCatalog()): CatalogImporterRegistry {
  const descriptors = new Map<ImporterCatalogEntry, ImporterDescriptor>();
  const entries = new Map<ImporterDescriptor, ImporterCatalogEntry>();

  for (const entry of catalog.list()) {
    const descriptor: ImporterDescriptor = {
      // The legacy descriptor name: the first alias, else the source type
      // (the names the in-process descriptors carried until WP7).
      name: entry.manifest.aliases?.[0] ?? entry.manifest.sourceType,
      id: entry.manifest.id,
      version: entry.manifest.version,
      sourceType: entry.manifest.sourceType,
      metamodelPath: entry.metamodelPath,
      configTemplatePath: entry.configTemplatePath,
    };
    descriptors.set(entry, descriptor);
    entries.set(descriptor, entry);
  }

  const forEntry = (entry: ImporterCatalogEntry | null): ImporterDescriptor | null =>
    entry ? descriptors.get(entry) ?? null : null;

  return {
    catalog,

    resolve(configPath: string): ImporterDescriptor | null {
      return forEntry(catalog.resolveConfigFile(configPath)?.entry ?? null);
    },

    // One descriptor per importer ID: its newest installed version, the
    // default for a new source (proposal §2).
    listAvailable(): ImporterDescriptor[] {
      const ids = [...new Set(catalog.list().map((entry) => entry.manifest.id))];
      return ids.map((id) => forEntry(catalog.findById(id))).filter((d): d is ImporterDescriptor => !!d);
    },

    findByName(name: string): ImporterDescriptor | null {
      const byLegacyName = [...descriptors.values()].filter((d) => d.name === name);
      return (byLegacyName.length ? forEntry(catalog.findById(byLegacyName[0].id ?? '')) ?? byLegacyName[0] : null)
        ?? forEntry(catalog.findByAnyName(name));
    },

    findBySourceType(sourceType: string): ImporterDescriptor | null {
      return forEntry(catalog.findBySourceType(sourceType));
    },

    findById(id: string): ImporterDescriptor | null {
      return forEntry(catalog.findById(id));
    },

    findVersion(id: string, version: string): ImporterDescriptor | null {
      return forEntry(catalog.findVersion(id, version));
    },

    entryFor(descriptor: ImporterDescriptor): ImporterCatalogEntry | null {
      return entries.get(descriptor)
        ?? (descriptor.id ? (descriptor.version ? catalog.findVersion(descriptor.id, descriptor.version) : null) ?? catalog.findById(descriptor.id) : null);
    },
  };
}
