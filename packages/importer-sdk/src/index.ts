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
 * Importer SDK — the contract between importers and the RiaCore host.
 *
 * An importer is a `defineImporter({ preflight, run, options, migrate, view })`
 * definition that speaks `ria-importer/1` (plan WP6). It receives validated
 * configuration and resolved paths, and sends batches addressed by stable
 * path; it never receives a database handle or node IDs. Shared batch types
 * are re-exported from @riacore/app-contracts (type-only), so importers need
 * only this package.
 */

// Re-export shared types so consumers only need @riacore/importer-sdk
export type {
  ConceptBatch,
  RelationshipBatch,
  ImportStats,
  ImportProgress,
  ImportDiagnostic,
} from '@riacore/app-contracts';

// The single anchor rule for every path inside an import config.
export {
  resolveWorkspacePath,
  toWorkspaceRelative,
  normalizeStoredPath,
  resolvePathProperties,
} from './config-paths.js';

export { packagedAssetPath, importerAssetPath } from './runtime-assets.js';

// The importer package manifest (riaimporter.json) and its validation.
export {
  IMPORTER_PROTOCOL,
  MANIFEST_FILE_NAME,
  ImporterManifestSchema,
  importerIdProblem,
  importerVersionProblem,
  packagePathProblem,
  parseImporterManifest,
  registeredMetamodelName,
} from './manifest.js';
export type { ImporterManifest, ImporterDetectRule, ManifestParseResult } from './manifest.js';

// The protocol `ria-importer/1`, the importer harness and the host session.
export * from './protocol/index.js';

// The conformance kit with its fake host.
export * from './conformance/index.js';

// ---------------------------------------------------------------------------
// ImporterDescriptor — metadata the core builds from the catalog
// ---------------------------------------------------------------------------

export interface ImporterDescriptor {
  /** Manifest ID (`riaimporter.json`); set by the core catalog. */
  id?: string;
  /** Legacy descriptor name, kept as an alias of the manifest ID. */
  name: string;
  version: string;
  sourceType: string;
  metamodelPath: string;
  rulesPath?: string;
  configSchema?: unknown;
  configTemplatePath?: string;
}

// The importer side of an importer host process (plan WP7).
export * from './process/index.js';
