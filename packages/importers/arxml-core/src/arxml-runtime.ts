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
 * arxml-runtime.ts — the ARXML importer definition (`ria-importer/1`).
 *
 * config → file resolution → parsing → mapping → concept and relationship
 * batches, sent to the host through the SDK harness. The host writes them and
 * counts what it wrote.
 */

import { defineImporter } from '@riacore/importer-sdk';
import type { ImportDiagnostic } from '@riacore/importer-sdk';
import { configFromLegacyDocument, resolveFiles, type ImportConfig } from './config-loader.js';
import { parseArxmlProject } from './arxml-parser.js';
import { mapModelToConceptBatches, mapModelToRelationshipBatches } from './arxml-mapper.js';

export const arxmlImporter = defineImporter({
  async run(context) {
    // A run started from a flat legacy YAML file keeps that file's former defaults.
    const config = context.legacyConfig
      ? configFromLegacyDocument(context.legacyConfig)
      : context.config as unknown as ImportConfig;
    const diagnostics: ImportDiagnostic[] = [];
    const t0 = Date.now();

    // Phase 1: Resolve files. `projectDir` is already absolute — resolved
    // from config.project_dir against the workspace root by the core.
    context.progress({ phase: 'parsing', message: 'Resolving ARXML files...' });
    const scanDir = context.projectDir;
    const files = resolveFiles(scanDir, config.files);

    if (files.length === 0) {
      return {
        stats: { conceptsCreated: 0, relationshipsCreated: 0, errors: 0, filesProcessed: 0, durationMs: Date.now() - t0 },
        diagnostics: [{ level: 'warning', message: 'No ARXML files found' }],
      };
    }

    // Phase 2: Parse all ARXML files
    context.progress({ phase: 'parsing', message: `Parsing ${files.length} ARXML files...`, current: 0, total: files.length });
    const model = parseArxmlProject(scanDir, config.elements, files, context.logger);

    // Phase 3: Map model to concept batches and send them
    const conceptBatches = mapModelToConceptBatches(model);
    const totalConcepts = conceptBatches.reduce((s, b) => s + b.items.length, 0);
    context.progress({ phase: 'concepts', message: `Creating ${totalConcepts} concept instances...`, current: 0, total: totalConcepts });
    for (const batch of conceptBatches) await context.emitConcepts(batch);
    const afterConcepts = await context.drain();
    const conceptsWritten = afterConcepts.concepts.written;
    context.progress({ phase: 'concepts', message: `Created ${conceptsWritten} concept instances`, current: conceptsWritten, total: totalConcepts });

    // Phase 4: Map model to relationship batches and send them
    const relBatches = mapModelToRelationshipBatches(model);
    const totalRels = relBatches.reduce((s, b) => s + b.items.length, 0);
    context.progress({ phase: 'relationships', message: `Creating ${totalRels} relationship instances...`, current: 0, total: totalRels });
    for (const batch of relBatches) await context.emitRelationships(batch);
    const relsCreated = (await context.drain()).relationships.written;
    context.progress({ phase: 'relationships', message: `Created ${relsCreated} relationship instances`, current: relsCreated, total: totalRels });

    // Phase 5: Finalizing
    context.progress({ phase: 'finalizing', message: 'Import complete.' });

    return {
      stats: {
        conceptsCreated: conceptsWritten,
        relationshipsCreated: relsCreated,
        errors: diagnostics.filter((d) => d.level === 'error').length,
        filesProcessed: files.length,
        durationMs: Date.now() - t0,
      },
      diagnostics,
      parsedFiles: files,
      ...(model.skippedElements.size > 0 ? {
        skippedElements: Object.fromEntries([...model.skippedElements.entries()]),
      } : {}),
    };
  },
});
