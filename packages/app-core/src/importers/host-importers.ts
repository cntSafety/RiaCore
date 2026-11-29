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
 * host-importers.ts — the importer registry and enablement a host process
 * uses (desktop worker, browser development server, CLI; importer plug-in
 * plans WP13, WP15, WP16).
 *
 * The shared state resolver gives this installation's importer state and
 * cache directories and its `plugins` directory; the enablement service
 * scans the built-in packages and both plug-in folders, and the registry
 * follows the open workspace (its plug-in folder adds packages).
 */

import type { IDbModule } from '../db/db-module.js';
import { hostRiacoreState } from '../settings/state-resolver.js';
import { createImporterEnablementService, type ImporterEnablementService } from './importer-enablement.js';
import type { CatalogImporterRegistry } from './importer-registry.js';
import { createLiveImporterRegistry, openWorkspaceRoot } from './live-registry.js';

export interface HostImporterServices {
  registry: CatalogImporterRegistry;
  importerEnablement: ImporterEnablementService;
}

export function createHostImporterServices(
  dbModule: IDbModule,
  opts: { userDataDir?: string; installationDir?: string } = {},
): HostImporterServices {
  // Resolved on every use: the CLI's options are fixed, the worker's
  // environment is set before it starts.
  const state = () => hostRiacoreState(opts);
  const importerEnablement = createImporterEnablementService({
    userDataDir: () => state().importerStateDir,
    plugins: {
      pluginsDir: () => state().pluginsDir,
      cacheDir: () => state().importerCacheDir,
    },
    db: dbModule,
    workspaceRoot: () => openWorkspaceRoot(dbModule),
  });
  const registry = createLiveImporterRegistry(
    (workingDir) => importerEnablement.scan(workingDir).registry,
    () => openWorkspaceRoot(dbModule),
  );
  return { registry, importerEnablement };
}
