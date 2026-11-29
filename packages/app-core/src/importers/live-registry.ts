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
 * live-registry.ts — a registry that follows the open workspace (importer
 * plug-in plan WP16).
 *
 * Hosts hand one registry to the channels at start-up (`deps.registry`), but
 * since WP16 which importers exist depends on the open workspace: its
 * `ria-plugins/importers/` folder adds packages. This registry delegates
 * every call to the registry of the current workspace's plug-in scan. A scan
 * is reused for a short time so one channel call does not verify every
 * archive several times; the orchestration's spawn-time check does not use
 * this cache, it scans again.
 */

import * as path from 'node:path';
import type { IDbModule } from '../db/db-module.js';
import type { CatalogImporterRegistry } from './importer-registry.js';

/** The open workspace's root from the DB module (`<workspace>/db`), or null. */
export function openWorkspaceRoot(db: Pick<IDbModule, 'getStatus'>): string | null {
  const status = db.getStatus();
  return status.state === 'open' && status.path ? path.dirname(path.resolve(status.path)) : null;
}

export function createLiveImporterRegistry(
  registryFor: (workingDir: string | null) => CatalogImporterRegistry,
  workingDir: () => string | null,
  reuseMs = 2_000,
): CatalogImporterRegistry {
  let cached: { dir: string | null; at: number; registry: CatalogImporterRegistry } | null = null;
  const current = (): CatalogImporterRegistry => {
    const dir = workingDir();
    const now = Date.now();
    if (!cached || cached.dir !== dir || now - cached.at > reuseMs) cached = { dir, at: now, registry: registryFor(dir) };
    return cached.registry;
  };
  return {
    get catalog() { return current().catalog; },
    resolve: (configPath) => current().resolve(configPath),
    listAvailable: () => current().listAvailable(),
    findByName: (name) => current().findByName(name),
    findBySourceType: (sourceType) => current().findBySourceType(sourceType),
    findById: (id) => current().findById(id),
    findVersion: (id, version) => current().findVersion(id, version),
    entryFor: (descriptor) => current().entryFor(descriptor),
  };
}
