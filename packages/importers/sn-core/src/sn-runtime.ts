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
import { defineImporter } from '@riacore/importer-sdk';
import type { ImportDiagnostic } from '@riacore/importer-sdk';
import type { SnImportConfig } from './config-loader.js';
import { configFromLegacyDocument, resolveNeedsFile } from './config-loader.js';
import { parseNeedsFile } from './sn-parser.js';
import { mapModelToConceptBatches, mapModelToRelationshipBatches } from './sn-mapper.js';
import { buildSchemaFromModel } from './schema-generator.js';

/**
 * The Sphinx-Needs importer definition (`ria-importer/1`). Its metamodel is
 * `kind: generated`: the run parses the needs file, declares the schema
 * generated from it as a `metamodelExtension`, and sends batches only after
 * the host accepted that schema.
 */
export const snImporter = defineImporter({
  async run(context) {
    // A run started from a flat legacy YAML file keeps that file's former defaults.
    const config = context.legacyConfig
      ? configFromLegacyDocument(context.legacyConfig)
      : context.config as unknown as SnImportConfig;
    const diagnostics: ImportDiagnostic[] = [];
    const t0 = Date.now();

    context.progress({ phase: 'parsing', message: 'Resolving needs.json file...' });
    // Already absolute — resolved against the workspace root upstream.
    const scanDir = context.projectDir;

    // needs_file arrives resolved by the core (context.resolvedPaths).
    const needsFilePath = resolveNeedsFile(config, scanDir, context.resolvedPaths.needs_file);

    context.progress({ phase: 'parsing', message: `Parsing needs file: ${needsFilePath}` });
    const model = parseNeedsFile(needsFilePath, config.version);

    // The workspace root is passed so the generated schema description names
    // the needs file relative to the workspace: the description is persisted
    // into ria-data/meta/ and hashed there.
    context.progress({ phase: 'metamodel', message: 'Declaring the generated metamodel...' });
    const { schema } = buildSchemaFromModel(model, config.namespace, context.workspaceRoot);
    await context.declareMetamodelExtension(schema as unknown as Record<string, unknown>);

    const conceptBatches = mapModelToConceptBatches(model);
    const totalConcepts = conceptBatches.reduce((sum, b) => sum + b.items.length, 0);
    context.progress({
      phase: 'concepts',
      message: `Creating ${totalConcepts} concept instances...`,
      current: 0,
      total: totalConcepts,
    });
    for (const batch of conceptBatches) await context.emitConcepts(batch);
    const conceptsWritten = (await context.drain()).concepts.written;

    const relResult = mapModelToRelationshipBatches(model);
    diagnostics.push(...relResult.diagnostics);
    const totalRels = relResult.batches.reduce((sum, b) => sum + b.items.length, 0);
    context.progress({
      phase: 'relationships',
      message: `Creating ${totalRels} relationship instances...`,
      current: 0,
      total: totalRels,
    });
    for (const batch of relResult.batches) await context.emitRelationships(batch);
    const relsCreated = (await context.drain()).relationships.written;

    context.progress({ phase: 'finalizing', message: 'Sphinx-Needs import complete.' });

    const skipped = new Map<string, number>(model.skippedElements);
    for (const [k, v] of relResult.skippedElements) skipped.set(k, (skipped.get(k) ?? 0) + v);

    return {
      stats: {
        conceptsCreated: conceptsWritten,
        relationshipsCreated: relsCreated,
        errors: diagnostics.filter((d) => d.level === 'error').length,
        filesProcessed: 1,
        durationMs: Date.now() - t0,
      },
      diagnostics,
      parsedFiles: [needsFilePath],
      ...(skipped.size > 0 ? { skippedElements: Object.fromEntries([...skipped.entries()]) } : {}),
    };
  },
});
