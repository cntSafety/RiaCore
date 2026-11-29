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
 * @riacore/importer-sn
 *
 * Sphinx-Needs Source Importer — dynamically generates a metamodel from needs.json.
 */

import { importerAssetPath } from '@riacore/importer-sdk';
import type { ImporterDescriptor } from '@riacore/importer-sdk';
import { snImporter } from './sn-runtime.js';
import type { SnImportConfig } from './config-loader.js';
import { resolveNeedsFile } from './config-loader.js';
import { parseNeedsFile } from './sn-parser.js';
import { buildSchemaFromModel, computeDynamicMetamodelName } from './schema-generator.js';

const metamodelPath = importerAssetPath('@riacore/importer-sn', 'importer-data/metamodel/sphinx-needs-dynamic.linkml.yaml', __dirname);

const configTemplatePath = importerAssetPath('@riacore/importer-sn', 'importer-data/config-template/sn-import-config.yaml', __dirname);

export const snImporterDescriptor: ImporterDescriptor = {
  name: 'sphinx_needs',
  version: '0.1.0',
  sourceType: 'sphinx_needs_json',
  metamodelPath,
  configTemplatePath,
};

export function buildDynamicSchemaForConfig(
  config: SnImportConfig,
  projectDir: string,
  workspaceRoot: string,
  /** `needs_file`, already resolved to an absolute path by the core. */
  needsFile?: string,
): ReturnType<typeof buildSchemaFromModel> {
  const needsFilePath = resolveNeedsFile(config, projectDir, needsFile);
  const model = parseNeedsFile(needsFilePath, config.version);
  // workspaceRoot is forwarded so the generated schema description names the
  // needs file relative to the workspace. The description is persisted into
  // ria-data/meta/ and hashed there, so an absolute path would make the export
  // non-portable and meta_hash machine-dependent.
  return buildSchemaFromModel(model, config.namespace, workspaceRoot);
}

export { computeDynamicMetamodelName };

export type { ImporterDescriptor } from '@riacore/importer-sdk';

/** The importer definition (`ria-importer/1`), served by the SDK harness. */
export { snImporter };
export { loadSchema, registerMetamodelFromSchema } from './metamodel-loader.js';
export type { LinkMLSchema, LinkMLClass, LinkMLSlot, RegisterMetamodelFn } from './metamodel-loader.js';
export { loadImportConfig, resolveFiles, resolveNeedsFile } from './config-loader.js';
export type { SnImportConfig, SnEnabledCategories, FileSelection } from './config-loader.js';
