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
import { configFromLegacyDocument, resolveFiles, DEFAULT_ENABLED_CATEGORIES, type SysmlImportConfig } from './config-loader.js';
import { parseSysmlProject } from './sysml-v2-parser.js';
import { mapModelToConceptBatches, mapModelToRelationshipBatches } from './sysml-v2-mapper.js';
import { materializeConnectorEndpoints } from './sysml-v2-endpoints.js';
import { resolvePortDirections } from './sysml-v2-port-directions.js';

/** The importer definition (`ria-importer/1`), served by the SDK harness. */
export const sysmlV2Importer = defineImporter({
    async run(context) {
      // A run started from a flat legacy YAML file keeps that file's former defaults.
      const config = context.legacyConfig
        ? configFromLegacyDocument(context.legacyConfig)
        : context.config as unknown as SysmlImportConfig;
      const diagnostics: ImportDiagnostic[] = [];
      const t0 = Date.now();

      context.progress({ phase: 'parsing', message: 'Resolving SysML JSON files...' });
      // Already absolute — resolved against the workspace root upstream.
      const scanDir = context.projectDir;
      const files = resolveFiles(scanDir, config.files);

      if (files.length === 0) {
        return {
          stats: {
            conceptsCreated: 0,
            relationshipsCreated: 0,
            errors: 0,
            filesProcessed: 0,
            durationMs: Date.now() - t0,
          },
          diagnostics: [{ level: 'warning', message: 'No SysML JSON files found' }],
        };
      }

      context.progress({
        phase: 'parsing',
        message: `Parsing ${files.length} SysML JSON files...`,
        current: 0,
        total: files.length,
      });
      const model = parseSysmlProject({ ...DEFAULT_ENABLED_CATEGORIES, ...config.elements }, files);
      // Before endpoint synthesis, so the ports the connectors resolve to already
      // carry their effective direction rather than being back-filled afterwards.
      const directedPorts = resolvePortDirections(model);
      if (directedPorts > 0) {
        diagnostics.push({
          level: 'info',
          message: `Resolved the direction of ${directedPorts} port(s) from the features their ` +
            'definitions carry. A port declares no direction of its own, so without this every ' +
            'typed port would project as bidirectional.',
        });
      }
      // Before the batches are built, so the synthetic endpoint features are
      // written as ordinary concepts and relationships rather than needing a
      // second pass over the graph.
      const rewrittenEndpoints = materializeConnectorEndpoints(model);
      if (rewrittenEndpoints > 0) {
        diagnostics.push({
          level: 'info',
          message: `Resolved ${rewrittenEndpoints} flow/binding endpoint(s) to a (container, pin) pair. ` +
            'The pilot export names only the containing usage on these, so without this they carry no pin.',
        });
      }

      const conceptBatches = mapModelToConceptBatches(model);
      const totalConcepts = conceptBatches.reduce((sum, batch) => sum + batch.items.length, 0);
      context.progress({
        phase: 'concepts',
        message: `Creating ${totalConcepts} SysML concept instances...`,
        current: 0,
        total: totalConcepts,
      });
      for (const batch of conceptBatches) await context.emitConcepts(batch);
      const conceptsWritten = (await context.drain()).concepts.written;
      context.progress({
        phase: 'concepts',
        message: `Created ${conceptsWritten} SysML concept instances`,
        current: conceptsWritten,
        total: totalConcepts,
      });

      const relationshipBatches = mapModelToRelationshipBatches(model);
      const totalRelationships = relationshipBatches.reduce((sum, batch) => sum + batch.items.length, 0);
      context.progress({
        phase: 'relationships',
        message: `Creating ${totalRelationships} SysML relationship instances...`,
        current: 0,
        total: totalRelationships,
      });
      for (const batch of relationshipBatches) await context.emitRelationships(batch);
      const relationshipsCreated = (await context.drain()).relationships.written;
      context.progress({
        phase: 'relationships',
        message: `Created ${relationshipsCreated} SysML relationship instances`,
        current: relationshipsCreated,
        total: totalRelationships,
      });

      context.progress({ phase: 'finalizing', message: 'SysML import complete.' });

      return {
        stats: {
          conceptsCreated: conceptsWritten,
          relationshipsCreated,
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
