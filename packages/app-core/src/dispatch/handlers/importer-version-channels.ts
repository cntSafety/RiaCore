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
 * Exact version binding channels (importer plug-in plan WP17, proposal §2
 * "Versions in parallel"):
 *
 * - `imports.previewVersionChange { sourceId, version }` compares the
 *   source's bound importer package with another installed version of the
 *   same importer and returns the preview; nothing changes.
 * - `imports.setVersion { sourceId, version }` binds the source to that exact
 *   version when the preview allows it: the stored configuration is migrated
 *   to the target's property schema and written with the new
 *   `importer.version` (database record and YAML mirror). The next run uses
 *   that version; nothing is imported here. Moving back to an older version
 *   is allowed only when it writes the namespace's current metamodel version.
 *
 * No importer code runs.
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import type { ImporterConfigEnvelope, SetImporterVersionResult, VersionChangePreview } from '@riacore/app-contracts';
import { migrateImporterConfigEnvelope } from '@riacore/app-contracts';
import type { createRegistry } from '../channel-registry.js';
import type { ServiceDependencies } from '../types.js';
import { boundVersionOf, configDataJson, configYaml } from '../../importers/source-config.js';
import { namespaceFamilyVersion } from '../../importers/orchestration-service.js';
import { previewVersionChange } from '../../importers/version-change.js';
import { updateSourceConfigMeta } from '../../importers/import-write-service.js';
import { resolveWorkspacePath } from '@riacore/importer-sdk';

async function openWorkingDir(deps: ServiceDependencies): Promise<string> {
  const status = await deps.workspaceService.getStatus();
  if (status.state !== 'open') throw new Error('No workspace is open');
  return status.info.workingDir;
}

function params(payload: unknown, channel: string): { sourceId: string; version: string } {
  const p = payload as { sourceId?: unknown; version?: unknown } | undefined;
  if (typeof p?.sourceId !== 'string' || p.sourceId === '' || typeof p.version !== 'string' || p.version === '') {
    throw new Error(`${channel} needs { sourceId: string, version: string }`);
  }
  return { sourceId: p.sourceId, version: p.version };
}

async function previewFor(deps: ServiceDependencies, sourceId: string, version: string) {
  const workingDir = await openWorkingDir(deps);
  const rows = await deps.dbModule.runQuery(
    `MATCH (s:RIA_SRC_Source) WHERE s.source_id = $sourceId
     RETURN s.source_type AS sourceType, s.config_data AS configData, s.config AS config,
            s.target_namespace AS namespace, s.importer_version AS importerVersion`,
    { sourceId },
  );
  if (!rows.length) throw new Error(`No source found: ${sourceId}`);
  const row = rows[0];
  const registry = deps.importerEnablement?.registryFor?.(workingDir) ?? deps.registry;
  if (!registry?.catalog) throw new Error('Importer registry not configured');
  const catalog = registry.catalog;
  const sourceType = String(row.sourceType ?? '');
  let stored: unknown;
  try { stored = JSON.parse(String(row.configData ?? '')); } catch { stored = null; }
  const storedId = (stored as { importer?: { id?: unknown } } | null)?.importer?.id;
  const importerId = typeof storedId === 'string' && storedId ? storedId : catalog.findBySourceType(sourceType)?.manifest.id;
  if (!importerId) throw new Error(`No installed importer serves source type '${sourceType}'`);
  const boundVersion = boundVersionOf(stored) ?? String(row.importerVersion ?? '');
  const from = boundVersion ? catalog.findVersion(importerId, boundVersion) : null;
  const to = catalog.findVersion(importerId, version);
  if (!to) {
    const installed = catalog.versionsOf(importerId).map((e) => e.manifest.version);
    throw new Error(`Importer ${importerId}@${version} is not installed${installed.length ? ` (installed: ${installed.join(', ')})` : ''}`);
  }
  const namespace = String(row.namespace ?? '');
  const preview = previewVersionChange({
    sourceId,
    namespace,
    from,
    fromKey: boundVersion ? { importerId, version: boundVersion } : null,
    to,
    currentMetamodelVersion: await namespaceFamilyVersion(deps.dbModule, to, namespace),
    storedEnvelope: stored,
    targetState: deps.importerEnablement ? await deps.importerEnablement.stateOf(to, { workingDir }) : { enabled: true },
  });
  return { preview, stored, row, to, workingDir };
}

export function registerImporterVersionChannels(registry: ReturnType<typeof createRegistry>): void {
  registry.register('imports.previewVersionChange', async (payload, deps, _ctx): Promise<VersionChangePreview> => {
    const { sourceId, version } = params(payload, 'imports.previewVersionChange');
    return (await previewFor(deps, sourceId, version)).preview;
  }, { requiresWorkspace: true, category: 'imports' });

  registry.register('imports.setVersion', async (payload, deps, _ctx): Promise<SetImporterVersionResult> => {
    const { sourceId, version } = params(payload, 'imports.setVersion');
    const { preview, stored, row, to, workingDir } = await previewFor(deps, sourceId, version);
    if (!preview.allowed) throw new Error(`The source cannot use importer ${to.manifest.id}@${version}: ${preview.refusal}`);
    if (!stored || typeof stored !== 'object') throw new Error(`Source ${sourceId} has no stored configuration to rebind`);
    const migrated = migrateImporterConfigEnvelope(stored as ImporterConfigEnvelope, to.propertySchema);
    const envelope: ImporterConfigEnvelope = { ...migrated.envelope, importer: { id: to.manifest.id, version: to.manifest.version } };
    await deps.dbModule.runQuery(
      `MATCH (s:RIA_SRC_Source) WHERE s.source_id = $sourceId SET s.config_data = $configData`,
      { sourceId, configData: configDataJson(envelope) },
    );
    // The configuration changed; the next run applies it.
    await updateSourceConfigMeta(deps.dbModule, sourceId, { configDirty: true });
    let meta: { configPath?: unknown } = {};
    try { meta = JSON.parse(String(row.config ?? '{}')) as typeof meta; } catch { /* no meta */ }
    if (typeof meta.configPath === 'string' && meta.configPath) {
      const yamlPath = resolveWorkspacePath(workingDir, meta.configPath);
      try {
        if (fs.existsSync(yamlPath)) {
          fs.mkdirSync(path.dirname(yamlPath), { recursive: true });
          fs.writeFileSync(yamlPath, configYaml(envelope), 'utf-8');
        }
      } catch (err) {
        // The database record is the primary artifact, as for imports.saveConfig.
        console.warn(`[imports.setVersion] Could not write config file '${yamlPath}': ${String(err)}`);
      }
    }
    return { preview, applied: true };
  }, { mutates: 'full', requiresWorkspace: true, category: 'imports' });
}
