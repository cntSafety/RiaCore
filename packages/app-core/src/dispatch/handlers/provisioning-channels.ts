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
import type { ImporterDescription, ImporterInfo, ProfileInfo } from '@riacore/app-contracts';
import type { createRegistry } from '../channel-registry.js';

/**
 * Register provisioning and profile channels.
 *
 * - `importers.provisionConfig` requires a workspace (opens DB before provisioning).
 * - `importers.listAvailable` and `profiles.listAvailable` do NOT require a workspace —
 *   they enumerate built-in importers/profiles from the registry.
 */
export function registerProvisioningChannels(
  registry: ReturnType<typeof createRegistry>,
): void {
  registry.register('importers.provisionConfig', async (payload, deps, _ctx) => {
    if (!deps.provisioningService) throw new Error('Provisioning service not configured');

    // Ensure the workspace (and DB) is open before provisioning.
    const wsResult = await deps.workspaceService.open({ workingDir: payload.workingDir });
    if (!wsResult.ok) throw new Error(wsResult.error);

    const result = await deps.provisioningService.provisionConfig(payload);
    if (!result.ok) throw new Error(result.error);

    const { sourceId } = result.data;
    return sourceId;
  }, {
    mutates: 'full', requiresWorkspace: true,
    category: 'provisioning',
  });

  registry.register('importers.listAvailable', async (_payload, deps, _ctx) => {
    if (!deps.registry) throw new Error('Importer registry not configured');
    // Labels, presentation and metamodel naming come from each package's
    // manifest, not a table of importer names in the core or the renderer.
    const importers = deps.registry.listAvailable();
    return importers.map((d): ImporterInfo => {
      const entry = deps.registry?.entryFor?.(d) ?? null;
      const manifest = entry?.manifest;
      const concepts = entry?.conceptPresentation ?? {};
      return {
        id:                d.id,
        name:              d.name,
        label:             manifest?.displayName ?? d.name,
        version:           d.version,
        sourceType:        d.sourceType,
        hasConfigTemplate: !!d.configTemplatePath,
        ...(manifest ? {
          presentation: {
            label: manifest.presentation.label,
            ...(manifest.presentation.icon ? { icon: manifest.presentation.icon } : {}),
            ...(manifest.presentation.color ? { color: manifest.presentation.color } : {}),
            ...(Object.keys(concepts).length > 0 ? { concepts } : {}),
          },
          metamodel: {
            family: manifest.metamodel.name,
            registeredName: manifest.metamodel.registeredName,
            ...(manifest.metamodel.aliases?.length ? { aliases: manifest.metamodel.aliases } : {}),
          },
        } : {}),
      };
    });
  }, {
    requiresWorkspace: false,
    category: 'provisioning',
  });

  // Property schema and presentation for the generated configuration form and
  // readiness (importer plug-in plan WP2). Read from package data only; no
  // importer code runs.
  registry.register('importers.describe', async (payload, deps, _ctx) => {
    if (!deps.registry) throw new Error('Importer registry not configured');
    const { importer: name, version } = (payload ?? {}) as { importer?: unknown; version?: unknown };
    if (typeof name !== 'string' || name.trim() === '') throw new Error('importers.describe needs an importer ID or source type');
    if (version !== undefined && (typeof version !== 'string' || version.trim() === '')) {
      throw new Error('importers.describe version must be a non-empty exact importer version');
    }
    const newest = deps.registry.findById?.(name) ?? deps.registry.findBySourceType(name) ?? deps.registry.findByName(name);
    const descriptor = version === undefined ? newest : deps.registry.findVersion?.(newest?.id ?? name, version);
    const entry = descriptor ? deps.registry.entryFor?.(descriptor) : null;
    if (!descriptor || !entry || (version !== undefined && entry.manifest.version !== version)) {
      throw new Error(`Unknown importer: ${name}${version !== undefined ? `@${version} (exact version is not available)` : ''}`);
    }
    const description: ImporterDescription = {
      importerId: entry.manifest.id,
      version: entry.manifest.version,
      displayName: entry.manifest.displayName,
      sourceType: entry.manifest.sourceType,
      configVersion: entry.manifest.configVersion,
      schema: entry.propertySchema,
      presentation: entry.manifest.presentation,
    };
    return description;
  }, {
    requiresWorkspace: false,
    category: 'provisioning',
  });

  registry.register('profiles.listAvailable', async (_payload, deps, _ctx) => {
    if (!deps.profileRegistry) throw new Error('Profile registry not configured');
    return deps.profileRegistry.listAvailable().map((profile): ProfileInfo => ({
      profileId: profile.profileId,
      label: profile.label,
      version: profile.version,
      description: profile.description,
      metamodelName: profile.metamodelName,
      owningApplication: profile.owningApplication,
      namespaceRole: profile.namespaceRole,
    }));
  }, {
    requiresWorkspace: false,
    category: 'provisioning',
  });
}
