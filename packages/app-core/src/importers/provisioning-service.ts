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
 * provisioning-service.ts — Creates a new import source from an importer's
 * bundled config template. Stores the configuration envelope as config_data on
 * the Source node in the DB as the primary artifact, and writes its YAML mirror
 * (a direct serialization of the envelope, plan WP3).
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import { toWorkspaceRelative } from '@riacore/importer-sdk';
import type { ProvisionConfigParams, ProvisionConfigResult, ImporterConfigEnvelope } from '@riacore/app-contracts';
import { configDataJson as toConfigDataJson, configYaml, mergeSchemaSnapshot, readConfigYamlText, sourceConfigBinding } from './source-config.js';
import type { Result } from '@riacore/app-contracts';
import type { IImporterRegistry } from './importer-registry.js';
import type { IDbModule } from '../db/db-module.js';
import { createNamespaceRecord, type NamespaceQueryRunner } from '../namespaces/engine-namespaces.js';

/** Escape single quotes for inline Cypher string literals. */
function esc(s: string): string {
  return s.replace(/\\/g, '\\\\').replace(/'/g, "\\'");
}

/**
 * Ensure a `RIA_UNIV_Namespace` stub named `name` exists. A new stub is a
 * namespace like any other: a row that points to its own, empty engine
 * namespace (docs/knowledge/persistence/native-namespaces.md), with role
 * 'imported' and no content hash (it is not unsaved content). An existing row
 * only gets the role when it has none. With transactions available, the check
 * and the creation run in one transaction.
 */
export async function ensureNamespaceStub(dbModule: IDbModule, name: string): Promise<void> {
  const ensure = async (runner: NamespaceQueryRunner): Promise<void> => {
    const existing = await runner.runQuery(
      `MATCH (ns:RIA_UNIV_Namespace {name: $name}) RETURN count(ns) AS cnt`,
      { name },
    );
    if (Number(existing[0]?.cnt ?? 0) === 0) {
      await createNamespaceRecord(runner, { name, metamodel: '', role: 'imported', owningApplication: '' });
      await runner.runQuery(`MATCH (ns:RIA_UNIV_Namespace {name: $name}) SET ns.content_hash = NULL`, { name });
    } else {
      await runner.runQuery(
        `MATCH (ns:RIA_UNIV_Namespace {name: $name})
         SET ns.namespace_role = coalesce(ns.namespace_role, 'imported')`,
        { name },
      );
    }
  };
  if (!dbModule.beginTransaction) {
    await ensure(dbModule);
    return;
  }
  const tx = await dbModule.beginTransaction();
  try {
    await ensure(tx);
    await tx.commit();
  } catch (err) {
    await tx.rollback().catch(() => undefined);
    throw err;
  }
}

export interface IProvisioningService {
  provisionConfig(params: ProvisionConfigParams): Promise<Result<ProvisionConfigResult>>;
}

export function createProvisioningService(registry: IImporterRegistry, dbModule?: IDbModule): IProvisioningService {
  return {
    async provisionConfig(params: ProvisionConfigParams): Promise<Result<ProvisionConfigResult>> {
      const { importerName, workingDir, overwrite = false } = params;

      // 1. Resolve descriptor
      const descriptor = registry.findByName(importerName);
      if (!descriptor) {
        return { ok: false, error: `No importer found with name '${importerName}'` };
      }

      // 2. Check template path exists on descriptor
      if (!descriptor.configTemplatePath) {
        return { ok: false, error: `Importer '${importerName}' does not support config provisioning` };
      }

      // 3. Read template
      let templateContent: string;
      try {
        templateContent = fs.readFileSync(descriptor.configTemplatePath, 'utf-8');
      } catch {
        return { ok: false, error: `Config template not found: ${descriptor.configTemplatePath}` };
      }

      // 4. Substitute common placeholders where present (normalise to forward slashes)
      const normalizedDir = workingDir.replace(/\\/g, '/');
      // Only inject workingDir into project_dir when the template has a non-empty
      // placeholder value ("." means "use workspace dir as starting point").
      // Templates that leave project_dir blank ("") intentionally require the user
      // to set it themselves (e.g. via the Config UI browse button).
      const projectDirMatch = templateContent.match(/^project_dir:\s*"?([^"\n]*)"?\s*$/m);
      const templateProjectDir = projectDirMatch ? projectDirMatch[1].trim() : '';
      let substituted = templateProjectDir && templateProjectDir !== ''
        ? templateContent.replace(
            /^project_dir:.*$/m,
            `project_dir: "${normalizedDir}"`,
          )
        : templateContent;
      if (params.namespace) {
        substituted = substituted.replace(
          /^namespace:.*$/m,
          `namespace: ${params.namespace}`,
        );
      }

      // 5. Convert the substituted template (a flat legacy file in package
      //    data) into the configuration envelope.
      const binding = sourceConfigBinding(registry, descriptor.id ?? descriptor.sourceType);
      if (!binding) {
        return { ok: false, error: `Importer '${importerName}' has no property schema` };
      }
      let configData: ImporterConfigEnvelope;
      try {
        ({ envelope: configData } = readConfigYamlText(substituted, binding, {
          namespace: params.namespace ?? '',
          sourceName: params.namespace ?? importerName,
        }));
      } catch {
        configData = {
          importer: { ...binding.importer },
          configVersion: binding.configVersion,
          core: { namespace: params.namespace ?? '', source_name: params.namespace ?? importerName },
          properties: {},
        };
      }
      configData = { ...configData, importer: { ...binding.importer }, configVersion: binding.configVersion };

      // 6. Create Source node in DB with config_data
      const sourceId = `${descriptor.sourceType}::${configData.core.namespace}`;
      let configPath: string | undefined;

      if (dbModule) {
        const now = new Date().toISOString();
        const configDataJson = toConfigDataJson(configData);
        const sourceMetaJson = mergeSchemaSnapshot(JSON.stringify({ configDirty: true }), binding.schema);

        const existing = await dbModule.runQuery(
          `MATCH (s:RIA_SRC_Source) WHERE s.source_id = $sourceId RETURN count(s) AS cnt`,
          { sourceId },
        );

        if (Number(existing[0]?.cnt ?? 0) === 0) {
          await dbModule.runQuery(
            `CREATE (:RIA_SRC_Source {
              source_id: '${esc(sourceId)}',
              name: '${esc(configData.core.source_name)}',
              source_type: '${esc(descriptor.sourceType)}',
              target_namespace: '${esc(configData.core.namespace)}',
              target_metamodel: '',
              importer_version: '',
              config_data: '${esc(configDataJson)}',
              config: '${esc(sourceMetaJson)}',
              created_at: '${esc(now)}',
              updated_at: '${esc(now)}'
            })`,
          );
        } else if (!overwrite) {
          return {
            ok: false,
            error: `Source already exists: ${sourceId}. Use overwrite: true to replace it.`,
          };
        } else {
          await dbModule.runQuery(
            `MATCH (s:RIA_SRC_Source) WHERE s.source_id = '${esc(sourceId)}'
             SET s.config_data = '${esc(configDataJson)}',
                 s.config = '${esc(sourceMetaJson)}',
                 s.name = '${esc(configData.core.source_name)}',
                 s.updated_at = '${esc(now)}'`,
          );
        }
      }

      // 7. Optionally write YAML file for reference
      const outputDir = path.join(workingDir, 'ria-config', 'importer-config', importerName);
      fs.mkdirSync(outputDir, { recursive: true });

      const safeName = params.namespace
        ? params.namespace.replace(/[^a-zA-Z0-9_-]/g, '_')
        : null;
      const configFileName = safeName
        ? `${importerName}-${safeName}-import-config.yaml`
        : `${importerName}-import-config.yaml`;
      const yamlPath = path.join(outputDir, configFileName);

      if (overwrite || !fs.existsSync(yamlPath)) {
        try {
          // The YAML mirror is a direct serialization of the envelope.
          fs.writeFileSync(yamlPath, configYaml(configData), 'utf-8');
          configPath = yamlPath;
        } catch {
          // YAML write is optional — DB record is the primary artifact
        }
      } else {
        configPath = yamlPath;
      }

      if (dbModule && configPath) {
        // Persist the workspace-relative form. This is the source's first
        // config_path, and it ends up in ria-data/sourcemaster/, which is
        // committed — an absolute path here does not survive a clone, a
        // different checkout location, or another OS. The YAML always lands
        // under <workingDir>/ria-config/, so a relative form always exists.
        const storedConfigPath = toWorkspaceRelative(workingDir, configPath);
        const sourceMetaWithPath = mergeSchemaSnapshot(JSON.stringify({ configPath: storedConfigPath, configDirty: true }), binding.schema);
        await dbModule.runQuery(
          `MATCH (s:RIA_SRC_Source) WHERE s.source_id = '${esc(sourceId)}'
           SET s.config_path = '${esc(storedConfigPath)}',
               s.config = '${esc(sourceMetaWithPath)}'`,
        );
      }

      // 9. Ensure a stub RIA_UNIV_Namespace node exists for this import so that
      //    the user can create connections before running the first import (#52).
      //    The stub carries role='imported'; the real import will MERGE/SET its
      //    properties when it runs, so this is fully idempotent. A new stub
      //    is a namespace like any other: a row that points to its own, empty
      //    engine namespace (docs/knowledge/persistence/native-namespaces.md),
      //    so the first publication can rename it. Its content hash stays
      //    unset, as the stub always had it: it is not unsaved content.
      if (dbModule) {
        // Check and create run in one transaction, so the stub is created
        // whole or not at all, and the write lock the transaction holds keeps
        // a concurrent provisioning of the same name from adding a second row
        // (invariant I2).
        await ensureNamespaceStub(dbModule, configData.core.namespace);
      }

      // 10. Return success with sourceId
      return { ok: true, data: { ok: true, sourceId, configPath } };
    },
  };
}
