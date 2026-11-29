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
 * Post-store steps after an import's publication persisted the snapshot.
 *
 * Publication phase 5 (importer plug-in plan WP12) is the import's only store,
 * so the steps a `persistor.store` call takes after its store run here: the
 * workspace lifecycle state ("Exported to ria-data") and the optional Git
 * auto-commit hook. They run once the run has returned, after the
 * post-publication writes to `ria-config/` (importer summary, Git
 * provenance mirror), which the auto-commit stages too.
 */
import type { ImportRunSummary } from '@riacore/app-contracts';
import type { ServiceDependencies } from '../types.js';
import { runStoreCommitHook } from '../../git/store-commit-hook.js';

export async function afterImportPersisted(
  deps: ServiceDependencies,
  workingDir: string | undefined,
  summary: ImportRunSummary,
): Promise<void> {
  const stored = summary.publication?.stored;
  if (summary.status !== 'completed' || !stored) return;
  deps.workspaceService.notifyStoreCompleted?.();
  if (!deps.gitService || !workingDir) return;
  const logger = deps.loggers.workspace(workingDir);
  try {
    await runStoreCommitHook(workingDir, stored, deps.gitService, logger).catch((error) =>
      logger.warn(`[git] Auto-commit hook threw unexpectedly: ${error instanceof Error ? error.message : String(error)}`),
    );
  } finally {
    logger.close();
  }
}
