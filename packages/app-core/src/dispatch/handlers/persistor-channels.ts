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
import * as path from 'node:path';
import { createPersistorService, createImportLogger, createPersistorLoadLogger } from '../../index.js';
import { DbGenerationChangedError } from '../../db/db-module.js';
import type { StoreResult } from '../../persistor/persistor-types.js';
import { runStoreCommitHook } from '../../git/store-commit-hook.js';
import type { createRegistry } from '../channel-registry.js';
import { runInStoreChain, storeInChain } from '../../persistor/persistor-store.js';
import { assertNoSnapshotDrift } from '../../workspace/snapshot-baseline.js';
import { activeRunsRefusal } from '../../importers/active-runs.js';

function errorContext(error: unknown): Record<string, unknown> {
  if (!(error instanceof Error)) return { error: String(error) };

  return {
    error: error.message,
    errorType: error.name,
    stack: error.stack,
    ...(error.cause !== undefined ? { cause: String(error.cause) } : {}),
  };
}

/**
 * Register persistor channels: store, load, repairManifest.
 *
 * Each operation creates a per-operation logger via `deps.createLogger`
 * (falling back to `createImportLogger` / `createPersistorLoadLogger`)
 * and a fresh `PersistorService` instance, matching the existing
 * worker-dispatch.ts behaviour.
 *
 * Persistor service failures emit a terminal error record before rethrowing,
 * and every created logger is closed in a `finally` block. Workspace-open
 * failures are handled by the worker request boundary before a logger is made,
 * preserving the rule that an invalid path must not be created as a side effect.
 */
export function registerPersistorChannels(
  registry: ReturnType<typeof createRegistry>,
): void {
  registry.register('persistor.store', async (payload, deps, _ctx) => {
    const startedAt = Date.now();
    const scopedNamespace = (payload as { namespace?: string }).namespace ?? '(full store)';
    const wsResult = await deps.workspaceService.open({ workingDir: payload.workingDir });
    if (!wsResult.ok) throw new Error(wsResult.error);

    const logger = deps.loggers.workspace(payload.workingDir);

    try {
      const { joinAutoSave, ...params } = payload;
      const { workingDir, namespace } = params;
      const coordinator = deps.autoSave;
      let storeResult: StoreResult;
      if (joinAutoSave && namespace && !params.scope && !params.allowSnapshotMismatch && coordinator) {
        // Flush before taking the store chain: the coordinator needs that chain
        // to publish. This also joins a timer-driven store already in flight.
        const generation = deps.dbModule.getGeneration?.();
        await coordinator.flush({ requireSuccess: true });
        storeResult = await runInStoreChain(workingDir, async () => {
          const currentGeneration = deps.dbModule.getGeneration?.();
          if (generation !== undefined && currentGeneration !== undefined && currentGeneration !== generation) {
            throw new DbGenerationChangedError(generation, currentGeneration);
          }
          const stored = coordinator.storedNamespace(workingDir, namespace);
          if (!stored) return storeInChain(params, deps.dbModule, logger);
          // Even an already-published edit must pass the drift fence before
          // the explicit caller can report success or run its Git hook.
          assertNoSnapshotDrift(workingDir, false, logger);
          return stored;
        });
      } else {
        storeResult = await createPersistorService(deps.dbModule, logger).store(params);
      }

      // Update workspace lifecycle badge: "New workspace" / "Loaded from ria-data"
      // → "Exported to ria-data" so the UI reflects the current state without
      // requiring the user to close and reopen the workspace.
      deps.workspaceService.notifyStoreCompleted();

      // Phase 5: optional auto-commit hook (normally never throws).
      if (deps.gitService) {
        await runStoreCommitHook(payload.workingDir, storeResult, deps.gitService, logger).catch((error) =>
          logger.warn('[git] Auto-commit hook threw unexpectedly', errorContext(error)),
        );
      }

      return storeResult;
    } catch (error) {
      logger.error('Persistor store failed', {
        workingDir: payload.workingDir,
        scopedNamespace,
        durationMs: Date.now() - startedAt,
        ...errorContext(error),
      });
      throw error;
    } finally {
      logger.close();
    }
  }, {
    mutates: 'self', requiresWorkspace: true,
    category: 'persistor',
  });

  registry.register('persistor.load', async (payload, deps, _ctx) => {
    const startedAt = Date.now();
    // A load replaces the metamodel and source layers a running import has
    // already written to, and removes namespaces the snapshot does not list,
    // its staging namespace included. It is refused while a run is in
    // progress or awaits confirmation (plan WP13), instead of failing that run.
    const refusal = activeRunsRefusal(deps.dbModule, 'Loading the snapshot');
    if (refusal) throw new Error(refusal);
    const wsResult = await deps.workspaceService.open({ workingDir: payload.workingDir });
    if (!wsResult.ok) throw new Error(wsResult.error);

    // persistorLoad, unconditionally. The previous ternary handed back the
    // *workspace* logger when a host had injected one and the persistor-load
    // logger otherwise, so whether a load was traced into its own
    // persistor-load-*.log depended on the host rather than on the operation.
    const logger = deps.loggers.persistorLoad(payload.workingDir);

    try {
      const svc = createPersistorService(deps.dbModule, logger);
      return await svc.load(payload);
    } catch (error) {
      logger.error('Persistor load failed', {
        workingDir: payload.workingDir,
        durationMs: Date.now() - startedAt,
        ...errorContext(error),
      });
      throw error;
    } finally {
      logger.close();
    }
  }, {
    mutates: 'self', requiresWorkspace: true,
    category: 'persistor',
  });

  registry.register('persistor.repairManifest', async (payload, deps, _ctx) => {
    // repairManifest operates purely on the filesystem (ria-data/ JSON files and
    // manifest.json). It does NOT need an open DB — in fact, the primary use case
    // is recovering from a hash mismatch that prevents workspace.open() from
    // succeeding. Opening the workspace here would fail for the same reason.
    const logger = deps.loggers.workspace(payload.workingDir);
    const startedAt = Date.now();

    try {
      const svc = createPersistorService(deps.dbModule, logger);
      return await svc.repairManifest(payload);
    } catch (error) {
      logger.error('Persistor manifest repair failed', {
        workingDir: payload.workingDir,
        durationMs: Date.now() - startedAt,
        ...errorContext(error),
      });
      throw error;
    } finally {
      logger.close();
    }
  }, {
    mutates: 'self', requiresWorkspace: false,
    category: 'persistor',
  });
}
