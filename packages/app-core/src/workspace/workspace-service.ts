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
import * as fs from 'node:fs';
import * as path from 'node:path';
import { recoverAtomicPublication } from '../persistor/atomic-publication.js';
import type { Result, WorkspaceConfig, WorkspaceInfo, WorkspaceStatus, DbStatus } from '@riacore/app-contracts';
import { WorkspaceConfigSchema } from '@riacore/app-contracts';
import type { LoadProgressPushEvent } from '@riacore/app-contracts';
import type { IDbModule } from '../db/db-module.js';
import type { AppCoreLogger } from '../db/db-module.js';
import type { IPersistorService } from '../persistor/persistor-types.js';
import type { PendingSyncDecision } from '@riacore/app-contracts';
import { clearBaseline, setPendingSyncDecision, stampBaseline } from './snapshot-baseline.js';
import {
  classifyRiaData,
  describeUnusableManifest,
  evaluateSyncStates,
  repairStaleManifestBeforeLoad,
  type RiaDataClassification,
  type SyncEvaluation,
} from './sync-evaluation.js';
import { migrateLegacyConnections } from './connection-migration.js';
import { createLayoutService } from '../namespaces/layout-service.js';
import { DB_LAYOUT_VERSION, SCHEMA_VERSION } from '../db/schema.js';
import { describeIncompatibleSchema, MIN_READABLE_SCHEMA_VERSION } from '../db/schema-compat.js';
import { detectUnreplayableWal, walPathFor } from '../db/wal-recovery.js';
import { assertGraphEngineUsableInProcess, graphDbExists, graphEngineConfigError, primaryDbPath, removeGraphDbFiles } from '../db/graph-engine.js';
import { runAllCleanups } from '../infra/cleanup-service.js';
import { DEFAULT_CHECKS } from './default-checks.js';
import { createBuiltInMetamodelRegistry } from '../profiles/builtin-metamodel-registry.js';
import { seedDefaultViews } from '../views/view-service.js';
import { createImportWriteService } from '../importers/import-write-service.js';
import { parseLinkMLSchema } from '../importers/linkml-parser.js';
import { convertLegacySourceConfigurations } from '../importers/source-config.js';
import { convertLegacyMetamodelBindings } from '../importers/metamodel-identity-conversion.js';
import { advanceWorkspaceRevision } from './workspace-revision.js';
import { recoverPublication } from '../importers/publication.js';
import { bindCategoryLinkPolicyWorkspace } from '../ucm/link-policy.js';
import type { IAutoSaveCoordinator } from '../persistor/auto-save-coordinator.js';

// Serialized content written verbatim to ria-data/checks.json for new (or
// check-less) workspaces. The source of truth is the typed DEFAULT_CHECKS
// array in ./default-checks.ts; this is just its on-disk JSON rendering.
const DEFAULT_CHECKS_FILE_CONTENT = JSON.stringify({ checks: DEFAULT_CHECKS }, null, 2);

export interface IWorkspaceService {
  open(config: WorkspaceConfig): Promise<Result<WorkspaceInfo>>;
  create(config: WorkspaceConfig): Promise<Result<WorkspaceInfo>>;
  close(): Promise<void>;
  getStatus(): Promise<WorkspaceStatus>;
  /**
   * Called after a successful persistor.store to update the in-memory
   * lifecycleAction so the UI badge transitions from "New workspace" /
   * "Loaded from ria-data" to "Exported to ria-data" without requiring
   * the user to close and reopen the workspace.
   */
  notifyStoreCompleted(): void;
  /**
   * Returns a promise that resolves when the current tracked load settles,
   * or immediately when no load is in flight.
   * Implementation lands in task 5.1.
   */
  whenLoadSettled(): Promise<void>;
  /**
   * Exposes `performFreshLoad` for direct unit-testing only.
   * Do NOT call from production code — use `open()` instead.
   *
   * The caller must set the workspace state via `open()` first so that
   * `state.config` / `state.isOpen` are correctly primed; this function
   * then operates on the shared mutable state just as the staleness branch
   * will when task 3.1 is wired.
   *
   * @internal - for testing only
   */
  _testOnly_performFreshLoad?: (config: WorkspaceConfig, dbPath: string) => Promise<void>;
}

interface WorkspaceState {
  config: WorkspaceConfig | null;
  dbPath: string | null;
  dbStatus: DbStatus;
  isOpen: boolean;
  lifecycleAction: import('@riacore/app-contracts').LifecycleAction;
  lifecycleWarning?: string;
}

/**
 * `hasValidManifest` used to answer "is there a snapshot here?" with a boolean,
 * and that boolean is what made Case C fire for a manifest that was present but
 * corrupt: open stored from the database over content a colleague had committed,
 * before any drift could be reported. The three real outcomes now live in
 * `classifyRiaData`; this is the shorthand the lifecycle cases still want.
 */
function riaDataIsReadable(classification: RiaDataClassification): boolean {
  return classification.kind === 'readable';
}

/**
 * Writes or upgrades `{workingDir}/ria-data/checks.json`.
 *
 * Strategy: compare each built-in check (by id) against what is on disk.
 * - If the file does not exist, write the full defaults.
 * - If the file exists, update only the checks whose query or metadata has
 *   changed (matched by id). User-added checks (ids not in the default set)
 *   are always preserved unchanged.
 *
 * This is intentionally id-based rather than version-based so that a user
 * manually editing the schemaVersion field cannot accidentally suppress a
 * legitimate query fix shipped in a future release.
 */
async function writeDefaultChecks(workingDir: string, logger?: AppCoreLogger): Promise<void> {
  const riaDataDir = path.join(workingDir, 'ria-data');
  await fs.promises.mkdir(riaDataDir, { recursive: true });
  const checksPath = path.join(riaDataDir, 'checks.json');

  if (!fs.existsSync(checksPath)) {
    await fs.promises.writeFile(checksPath, DEFAULT_CHECKS_FILE_CONTENT, 'utf-8');
    logger?.info?.('Created default checks.json for new workspace', { checksPath });
    return;
  }

  // File exists — merge built-in checks into it by id.
  try {
    const existing = JSON.parse(await fs.promises.readFile(checksPath, 'utf-8')) as {
      checks?: Array<Record<string, unknown>>;
    };
    const existingChecks: Array<Record<string, unknown>> = existing.checks ?? [];
    const defaultChecks = DEFAULT_CHECKS as unknown as Array<Record<string, unknown>>;

    // Index existing checks by id for fast lookup.
    const existingById = new Map<string, Record<string, unknown>>();
    for (const c of existingChecks) {
      if (typeof c.id === 'string') existingById.set(c.id, c);
    }

    // Index default checks by id.
    const defaultById = new Map<string, Record<string, unknown>>();
    for (const c of defaultChecks) {
      if (typeof c.id === 'string') defaultById.set(c.id, c);
    }

    // Determine whether any built-in check needs updating.
    // Serialise the entire check object so that changes to any field
    // (query, attributes, name, description, severity, category, metamodel,
    // active, or any future field) are detected automatically.
    let needsUpdate = false;
    for (const [id, defaultCheck] of defaultById) {
      const existingCheck = existingById.get(id);
      if (!existingCheck || JSON.stringify(existingCheck) !== JSON.stringify(defaultCheck)) {
        needsUpdate = true;
        break;
      }
    }
    // Also update if a new built-in check id is not present at all.
    if (!needsUpdate) {
      for (const id of defaultById.keys()) {
        if (!existingById.has(id)) { needsUpdate = true; break; }
      }
    }

    if (!needsUpdate) return;

    // Build the merged list: updated built-ins first (preserving their order),
    // then any user-added checks that are not in the default set.
    const userChecks = existingChecks.filter((c) => typeof c.id === 'string' && !defaultById.has(c.id));
    const merged = [...defaultChecks, ...userChecks];

    const output = { checks: merged };
    await fs.promises.writeFile(checksPath, JSON.stringify(output, null, 2), 'utf-8');
    logger?.info?.('Updated checks.json with latest built-in check definitions', { checksPath });
  } catch (err) {
    // Unparseable file — overwrite with defaults.
    logger?.warn?.('checks.json unreadable, overwriting with defaults', {
      checksPath,
      error: err instanceof Error ? err.message : String(err),
    });
    await fs.promises.writeFile(checksPath, DEFAULT_CHECKS_FILE_CONTENT, 'utf-8');
  }
}

/**
 * The user-facing refusal for a pending decision.
 *
 * Deliberately the same shape as the old `files_corrupted` text, because it is
 * that situation generalised: the old message covered the namespace domain only,
 * this one covers every domain. The workspace stays writable and the two
 * remedies are unchanged — repair the manifest and load, or save the database
 * over the files.
 */
function describePendingDecision(decision: PendingSyncDecision): string {
  const listed = decision.domains
    .slice(0, 6)
    .map((d) => `${d.kind}:${d.id} (${d.state})`)
    .join(', ');
  const more = decision.domains.length > 6 ? ` (+${decision.domains.length - 6} more)` : '';
  const why =
    decision.reason === 'three_way'
      ? `manifest.json, the files on disk and the database all disagree, so the database is the ` +
        `only coherent authority.`
      : `the files in ria-data/ have been changed — manually edited, or restored from elsewhere — ` +
        `without updating manifest.json.`;
  return (
    `ria-data file integrity check failed — a decision is needed before anything is written: ${why} ` +
    `Affected: ${listed}${more}. ` +
    `The database is authoritative and your data is safe: nothing was loaded and nothing was saved. ` +
    `Use "Repair Manifest" to accept the file changes and update the manifest hashes, ` +
    `or use "Save" (persistor store) to overwrite the files from the database.`
  );
}

/**
 * Turn a `SyncEvaluation` outcome into the `PendingSyncDecision` the drift
 * report carries, or null when nothing is awaiting a person.
 */
function pendingDecisionFrom(evaluation: SyncEvaluation): PendingSyncDecision | null {
  if (evaluation.outcome.kind !== 'needs_decision') return null;
  return {
    reason: evaluation.outcome.reason,
    domains: evaluation.outcome.domains.map((e) => ({
      kind: e.domain.kind,
      id: e.domain.id,
      state: e.state,
    })),
  };
}

/**
 * Returns `true` when the given `DbStatus` indicates the on-disk database is
 * stale relative to the current code — either because it could not be opened
 * cleanly (`state === 'error'`) or because its stored version does not equal
 * the database layout version `DB_LAYOUT_VERSION` (`migrationNeeded === true`).
 *
 * A cleanly opened database whose `schemaVersion` equals `DB_LAYOUT_VERSION` is
 * never classified as stale.
 *
 * Exported for property-based testing only; treat as internal otherwise.
 */
export function isStaleDb(dbStatus: DbStatus): boolean {
  return dbStatus.state === 'error' || dbStatus.migrationNeeded === true;
}

/**
 * Minimal async mutex built on a promise chain. Guarantees:
 *  - mutual exclusion: at most one critical section runs at a time
 *  - FIFO: acquirers run in the order runExclusive() was called
 *  - release-on-throw: the lock is always released, even if fn() rejects
 *
 * `tail` is the promise every new acquirer chains onto. It only ever resolves;
 * rejections inside runExclusive are surfaced to the caller, not to the chain,
 * so a rejecting critical section cannot poison later acquirers.
 */
function createMutex() {
  let tail: Promise<void> = Promise.resolve();

  function runExclusive<T>(fn: () => Promise<T> | T): Promise<T> {
    // Capture the current tail, then advance it to a gate this call controls.
    const run = tail.then(() => fn());
    // The chain must never reject (that would poison later acquirers), so swallow
    // here; the real result/rejection is returned to *this* caller via `run`.
    tail = run.then(() => undefined, () => undefined);
    return run;
  }

  return { runExclusive };
}

// Load_Timeout: upper bound on how long a bounded await for a tracked load
// will wait before proceeding regardless.
const LOAD_TIMEOUT_MS = 5000;

/**
 * Wraps a promise so the returned promise resolves when `p` settles OR when
 * `ms` elapses — whichever comes first. It NEVER rejects: a rejection of `p`
 * is swallowed (the caller only cares that the load has settled, not how), and
 * the timeout path resolves cleanly. Used to bound awaits on the tracked load
 */
function withTimeout(p: Promise<void>, ms: number): Promise<void> {
  return new Promise<void>((resolve) => {
    let done = false;
    const t = setTimeout(() => { if (!done) { done = true; resolve(); } }, ms);
    void p.finally(() => { if (!done) { done = true; clearTimeout(t); resolve(); } });
  });
}

export function createWorkspaceService(
  dbModule: IDbModule,
  persistorFactory: (workingDir: string) => IPersistorService,
  onLoadProgress?: (event: LoadProgressPushEvent) => void,
  logger?: AppCoreLogger,
  getAutoSave?: () => Pick<IAutoSaveCoordinator, 'flush' | 'workspaceClosed'>,
): IWorkspaceService {
  // Lifecycle_Mutex: serialises open / create / close (and the forceRecheck
  // branch of open) so overlapping lifecycle operations cannot interleave.
  const mutex = createMutex();

  let state: WorkspaceState = {
    config: null,
    dbPath: null,
    dbStatus: { state: 'closed' },
    isOpen: false,
    lifecycleAction: 'opened_consistent',
  };

  // Serialized status snapshot. getStatus() reads
  // this snapshot WITHOUT taking the lifecycle mutex; commitStatus() recomputes
  // it from `state` in one synchronous assignment and is called at every
  // committed state transition. Initialized to a closed snapshot to match the
  // initial `state`.
  let statusSnapshot: WorkspaceStatus = { state: 'closed' };

  // Tracked-load state. `epoch` is bumped on every
  // committed transition so an in-flight load can detect it has been superseded
  // (wired in tasks 5.2/5.3). `currentLoad` holds the promise of the in-flight
  // Case B load, or null when none is running; it is read by whenLoadSettled().
  let epoch = 0; // used by tasks 5.2/5.3
  let currentLoad: Promise<void> | null = null;

  // Set by openLocked when it returns via the already-open fast path, so the
  // public open() wrapper can skip re-stamping the snapshot baseline. Safe as
  // closure state because openLocked and the wrapper run inside the same
  // mutex-held critical section.
  let lastOpenUsedFastPath = false;

  /**
   * Returns a promise that resolves when the current tracked load settles, or
   * immediately when no load is in flight.
   */
  function whenLoadSettled(): Promise<void> {
    return currentLoad ?? Promise.resolve();
  }

  const commitStatus = (): void => {
    if (!state.isOpen || !state.config) {
      statusSnapshot = { state: 'closed' };
      return;
    }
    statusSnapshot = {
      state: 'open',
      info: {
        workingDir: state.config.workingDir,
        dbPath: state.dbPath!,
        dbStatus: state.dbStatus,
        lifecycleAction: state.lifecycleAction,
        lifecycleWarning: state.lifecycleWarning,
      },
    };
  };

  const resetState = (): void => {
    state = {
      config: null,
      dbPath: null,
      dbStatus: { state: 'closed' },
      isOpen: false,
      lifecycleAction: 'opened_consistent',
    };
    commitStatus();
  };

  /**
   * Opens the DB at `dbPath`, handling the lock-retry logic.
   * Returns the DbStatus or an error result.
   */
  async function openDb(dbPath: string, workingDir: string): Promise<{ ok: true; dbStatus: DbStatus } | { ok: false; dbStatus: DbStatus; error: string }> {
    let dbStatus = await dbModule.open(dbPath);

    // The DB engine can briefly report a file lock while the native handle is being
    // released. Force one cleanup pass and retry once for a smoother switch.
    if (dbStatus.state === 'error' && /lock/i.test(dbStatus.error ?? '')) {
      logger?.warn?.('DB open reported lock; retrying workspace open once', { workingDir, dbPath, error: dbStatus.error });
      await dbModule.close();
      await new Promise((resolve) => setTimeout(resolve, 150));
      dbStatus = await dbModule.open(dbPath);
    }

    if (dbStatus.state === 'error') {
      logger?.error?.('Workspace open: DB open failed', { workingDir, dbPath, error: dbStatus.error });
      return { ok: false, dbStatus, error: `Database open failed: ${dbStatus.error}` };
    }

    // Interactive cross-namespace writes read the category link policy mode
    // of the workspace this handle belongs to (plan WP23).
    bindCategoryLinkPolicyWorkspace(dbModule, workingDir);

    // Publication recovery (importer plug-in plan WP12), before anything reads
    // the database: an interrupted publication is rolled back or completed,
    // and staging generations of interrupted runs are dropped. A database that
    // needs a schema rebuild is read-only; its rebuilt successor recovers. A
    // module without an exclusive scope cannot publish, so it has nothing to
    // recover (test doubles).
    if (!dbStatus.readOnly && typeof dbModule.runExclusive === 'function') {
      try {
        await recoverPublication(dbModule, workingDir, logger as never, { discardStale: true });
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        logger?.error?.('Workspace open: publication recovery failed', { workingDir, error: message });
        await dbModule.close();
        return { ok: false, dbStatus: { state: 'error', path: dbPath, error: message }, error: `Publication recovery failed: ${message}` };
      }
    }

    return { ok: true, dbStatus };
  }

  /**
   * Performs a Fresh_Load: closes the currently-open database, deletes the
   * Db_Directory (and Db_Wal when present), opens a new empty database, and
   * rebuilds the graph from the Ria_Data_Snapshot via Persistor `load()`.
   *
   * On success  → `state.lifecycleAction` is set to `'opened_loaded_from_ria_data'`.
   * On load()   → DB is closed, partial Db_Directory + Db_Wal are removed,
   *   failure     `state.lifecycleAction` is set to `'load_failed'`, and
   *               `state.lifecycleWarning` records the originating error message.
   *
   * The caller is responsible for setting `state` fields (`config`, `isOpen`,
   * etc.) before invoking this function so that `getStatus()` returns a
   * meaningful value throughout the operation.
   *
   * Requirements: 2.2, 2.3, 2.4, 2.5, 6.1, 6.2, 6.3
   *
   * @internal
   */
  async function performFreshLoad(config: WorkspaceConfig, dbPath: string): Promise<void> {
    const workingDir = config.workingDir;

    // close the open database before deleting the Db_Directory.
    await dbModule.close();

    // delete Db_Directory recursively, then Db_Wal when present.
    try {
      // The RiaGraph database and its WAL (db.riag, db.riag.wal).
      await removeGraphDbFiles(dbPath);
    } catch (cleanupErr) {
      logger?.warn?.('performFreshLoad: failed to remove stale DB files', {
        workingDir,
        dbPath,
        error: cleanupErr instanceof Error ? cleanupErr.message : String(cleanupErr),
      });
    }

    // open a new empty database.
    const openResult = await openDb(dbPath, workingDir);
    if (!openResult.ok) {
      // If the empty-DB open itself fails, record load_failed and surface the error.
      state.lifecycleAction = 'load_failed';
      state.lifecycleWarning = openResult.error;
      commitStatus();
      return;
    }

    // Update the in-state dbStatus to reflect the freshly opened empty DB.
    state.dbStatus = openResult.dbStatus;
    commitStatus();

    // Rebuild the graph via Persistor.load().
    const persistor = persistorFactory(workingDir);
    try {
      await persistor.load({
        workingDir,
        onNamespaceProgress: onLoadProgress ?? undefined,
      });
      // on success set lifecycleAction to 'opened_loaded_from_ria_data'.
      state.lifecycleAction = 'opened_loaded_from_ria_data';
      state.lifecycleWarning = undefined;
      commitStatus();
      logger?.info?.('performFreshLoad: load succeeded', { workingDir });
    } catch (err) {
      // on load() failure close the DB, remove
      // the partial Db_Directory + Db_Wal, set lifecycleAction = 'load_failed',
      // and record the originating error message in lifecycleWarning.
      const errMsg = err instanceof Error ? err.message : String(err);
      logger?.error?.('performFreshLoad: load failed, cleaning up partial DB', { workingDir, error: errMsg });
      await dbModule.close();
      try {
        // The RiaGraph database and its WAL (db.riag, db.riag.wal).
        await removeGraphDbFiles(dbPath);
      } catch (cleanupErr) {
        logger?.warn?.('performFreshLoad: failed to clean up partial DB after load failure', {
          workingDir,
          error: cleanupErr instanceof Error ? cleanupErr.message : String(cleanupErr),
        });
      }
      state.lifecycleAction = 'load_failed';
      state.lifecycleWarning = errMsg;
      commitStatus();
    }
  }

  /**
   * Run the per-domain evaluation, degrading a throw to a full load.
   *
   * The degradation is the point: the evaluation is a diagnostic, and a
   * diagnostic must never block an open. A full load is the only fallback that
   * cannot be too narrow — it is what the code did before this feature existed
   * whenever `checkConsistency` threw.
   */
  async function runSyncEvaluation(
    workingDir: string,
    classification: Extract<RiaDataClassification, { kind: 'readable' }>,
  ): Promise<SyncEvaluation> {
    try {
      return await evaluateSyncStates(
        workingDir, classification.manifest, classification.bytes, dbModule, logger,
      );
    } catch (err) {
      logger?.warn?.('sync evaluation threw — treating the database as stale and loading in full', {
        workingDir, error: err instanceof Error ? err.message : String(err),
      });
      return {
        entries: [],
        outcome: {
          kind: 'load',
          plan: {
            meta: true, sourcemaster: true, universe: true, crossNamespace: true,
            namespaces: (classification.manifest.namespaces ?? [])
              .map((n) => n.name).filter((n) => !!n),
          },
        },
        epochSuspended: false,
        shortCircuited: false,
      };
    }
  }

  /**
   * Repair the manifest entries of the S4 domains and report what was rewritten.
   *
   * A **non-blocking notice**, not a dialog: the app has just rewritten a file
   * the user has under version control, and an unexplained working-tree change
   * is worse than a notice — but nothing is at risk and there is no decision to
   * take, so interrupting would be wrong. The notice reaches the user through
   * the workspace log and `workspace.getSyncReport`; it is deliberately NOT put
   * on `lifecycleWarning`, which the shell renders as a failure badge.
   *
   * Goes through the persistor service wrapper to refresh the session baseline.
   * Database origin rows stay unchanged: S4 already has D=F. Non-fatal: a failed
   * repair leaves the domain in S4, so the next open retries it.
   */
  async function repairStaleManifestEntries(workingDir: string, keys: string[]): Promise<void> {
    try {
      const result = await persistorFactory(workingDir).repairManifest({ workingDir });
      logger?.info?.(
        `ria-data/manifest.json was stale for ${keys.length} domain(s) and has been repaired — ` +
        `no data moved, and the file is now a change in your working tree: ${keys.join(', ')}`,
        { repaired_domains: keys, manifest_updated: result.manifest_updated },
      );
    } catch (err) {
      logger?.warn?.('manifest repair at open failed (non-fatal)', {
        workingDir, keys, error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  /**
   * Ensure DEFINEDBY and CATEGORIZEDBY wiring is correct for all authored
   * namespaces. Called on every workspace open so that existing workspaces
   * with stale snapshots are repaired without needing a full reload.
   * Idempotent and non-fatal.
   */
  async function ensureNamespaceWiring(): Promise<void> {
    try {
      const authoredNsRows = await dbModule.runQuery(
        `MATCH (ns:RIA_UNIV_Namespace) WHERE ns.namespace_role = 'authored' RETURN ns.name AS name`,
        {},
      );
      for (const row of authoredNsRows) {
        const nsName = String(row.name ?? '');
        if (!nsName) continue;
        // Re-create DEFINEDBY from the namespace's own metamodel property if missing.
        // This repairs stale snapshots without adding any connections beyond the
        // persisted set. Auto-wiring of CATEGORIZEDBY/NamespaceConnection edges is
        // intentionally NOT performed here — load must produce exactly the persisted
        // connection set and nothing more.
        await dbModule.runQuery(
          `MATCH (ns:RIA_UNIV_Namespace {name: $nsName}), (mm:RIA_META_Metamodel {name: ns.metamodel})
           WHERE NOT EXISTS { MATCH (ns)-[:RIA_META_DEFINEDBY]->(mm) }
           CREATE (ns)-[:RIA_META_DEFINEDBY]->(mm)`,
          { nsName },
        );
      }

      // Option B best-effort migration for legacy workspaces: derive per-pair
      // RIA_UNIV_NamespaceConnection edges from legacy CATEGORIZEDBY edges when a
      // metamodel maps to exactly one analysis; surface "reconnect required" for
      // ambiguous shared-metamodel cases. Idempotent — skips imported namespaces
      // that already have per-pair edges.
      const migrationResult = await migrateLegacyConnections(
        dbModule,
        logger?.info ? (logger as import('../infra/logger.js').ImportLogger) : undefined,
      );

      // Make the migration STICKY: migrateLegacyConnections only creates the
      // edges in the DB, so without this the derived connections show in the UI
      // but never reach ria-data (RIA_UNIV_NamespaceConnection.json), and they
      // are re-derived on every open. When the migration actually created at
      // least one connection, persist the universe layer once so the edges land
      // on disk. On the next open they load from ria-data and the migration
      // skips (idempotent). Universe-scoped store writes ONLY the universe files
      // (layout + connections) and leaves every namespace hash byte-identical
      // so it does not disturb the just-loaded namespace data.
      // Non-fatal: a persist failure must not abort workspace load.
      if (migrationResult.migrated.length > 0) {
        const workingDir = state.config?.workingDir;
        if (workingDir) {
          try {
            const persistor = persistorFactory(workingDir);
            await persistor.store({ workingDir, scope: 'universe' });
            logger?.info?.(
              `Persisted ${migrationResult.migrated.length} migrated namespace connection(s) to ria-data`,
              { workingDir, migrated: migrationResult.migrated.length },
            );
          } catch (persistErr) {
            logger?.warn?.('Failed to persist migrated namespace connections (non-fatal)', {
              error: persistErr instanceof Error ? persistErr.message : String(persistErr),
            });
          }
        }
      }

      // Load-time layout reconciliation (connection-diagram-layout-persistence):
      // the bespoke persistor load step has already restored every persisted
      // Layout_Record verbatim; reconcile() prunes only the records of a resolvable
      // Element_Kind whose Canvas_Element is absent, surfacing a non-fatal warning
      // naming each skipped Layout_Record. Records of an unknown/unresolved kind are
      // never pruned. Run once here, mirroring the run-once, non-fatal load-migration
      // pattern above.
      try {
        const layoutService = createLayoutService(
          dbModule,
          logger?.info ? (logger as import('../infra/logger.js').ImportLogger) : undefined,
        );
        const reconcileResult = await layoutService.reconcile();
        if (!reconcileResult.ok) {
          // Non-fatal: a reconciliation failure must not abort workspace load.
          logger?.warn?.('Layout reconciliation failed (non-fatal)', {
            error: reconcileResult.error,
          });
        } else if (reconcileResult.data.skipped.length > 0) {
          for (const record of reconcileResult.data.skipped) {
            logger?.warn?.(
              `Skipped Layout_Record with a dangling reference: ` +
                `${record.elementKind}/${record.elementKey} — no matching Canvas_Element exists.`,
              { elementKind: record.elementKind, elementKey: record.elementKey },
            );
          }
        }
      } catch (layoutErr) {
        // Non-fatal: never abort workspace load on a layout reconciliation error.
        logger?.warn?.('Layout reconciliation threw (non-fatal)', {
          error: layoutErr instanceof Error ? layoutErr.message : String(layoutErr),
        });
      }
    } catch (err) {
      logger?.warn?.('ensureNamespaceWiring failed (non-fatal)', {
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  /**
   * Seed shipped built-in metamodels for views (COMMON_MODEL) and core
   * categorization (RIA_UCM), without creating model namespaces.
   * `registerMetamodelFromSchema` is already idempotent by metamodel name, so
   * repeated workspace opens are a no-op after the first. Registering a
   * metamodel is metamodel data, not schema, so it does not bump SCHEMA_VERSION;
   * it does change ria-data/meta/ content (and therefore meta_hash) on first
   * seed, which is expected. Non-fatal, mirroring ensureNamespaceWiring.
   */
  async function ensureBuiltInMetamodelsRegistered(): Promise<void> {
    try {
      const writeService = createImportWriteService(dbModule);
      for (const descriptor of createBuiltInMetamodelRegistry().listAvailable()) {
        const schema = parseLinkMLSchema(descriptor.metamodelPath);
        await writeService.registerMetamodelFromSchema(schema, descriptor.metamodelName);
      }
    } catch (err) {
      logger?.warn?.('ensureBuiltInMetamodelsRegistered failed (non-fatal)', {
        error: err instanceof Error ? err.message : String(err),
      });
    }

    // One-time conversion of stored flat source configurations to the
    // configuration envelope (importer plug-in plan WP3). DB only, like the
    // metamodel seed above: the converted records reach ria-data/ with the next
    // store, and every reader converts on read, so a workspace loaded later
    // from unconverted files behaves the same. Idempotent and non-fatal.
    try {
      const conversion = await convertLegacySourceConfigurations(dbModule);
      if (conversion.converted.length > 0) {
        logger?.info?.(`Converted ${conversion.converted.length} source configuration(s) to the configuration envelope`, {
          sources: conversion.converted,
        });
      }
      for (const skipped of conversion.skipped) {
        logger?.warn?.(`Source configuration not converted: ${skipped.reason}`, { sourceId: skipped.sourceId });
      }
    } catch (err) {
      logger?.warn?.('Source configuration conversion failed (non-fatal)', {
        error: err instanceof Error ? err.message : String(err),
      });
    }

    // One-time conversion of bare importer metamodel names to schema
    // identities (importer plug-in plan WP9, schema 1.7.0): version 1 of the
    // owning family, with the package descriptor's identity when the stored
    // rows match it and a legacy identity otherwise. DB only and idempotent,
    // like the configuration conversion above.
    try {
      const conversion = await convertLegacyMetamodelBindings(dbModule);
      if (conversion.converted.length > 0) {
        logger?.info?.(`Converted ${conversion.converted.length} metamodel binding(s) to schema identities`, {
          metamodels: conversion.converted,
        });
      }
      for (const skipped of conversion.skipped) {
        logger?.warn?.(`Metamodel binding not converted: ${skipped.reason}`, { metamodel: skipped.name });
      }
    } catch (err) {
      logger?.warn?.('Metamodel identity conversion failed (non-fatal)', {
        error: err instanceof Error ? err.message : String(err),
      });
    }

    // Give every imported namespace a default CommonModel view if it has none.
    // Sits here, right after the metamodel it depends on is registered, because
    // this is the one place *every* entry point passes through: the desktop
    // worker, the web dev server, and the CLI all call `workspaceService.open()`,
    // whereas only the first two go through the command dispatcher. Seeding at
    // the dispatcher missed the CLI entirely, which is how `views list` came to
    // report nothing after a CLI import. Idempotent and best-effort.
    await seedDefaultViews(dbModule, undefined, 'workspace open');
    // The registrations, conversions and seeded views above are trusted bulk
    // writes at open (plan WP11). Nothing captures a revision during open, so
    // this only keeps the counter honest for later captures.
    advanceWorkspaceRevision(dbModule, 'workspace-open');
  }

  async function openLocked(config: WorkspaceConfig): Promise<Result<WorkspaceInfo>> {
      logger?.info?.('Workspace open requested', { workingDir: config.workingDir });
      // Reset for this attempt; the already-open fast path below sets it so the
      // public open() wrapper knows not to re-stamp the snapshot baseline.
      lastOpenUsedFastPath = false;

      // Step 1: Validate input with Zod
      const parsed = WorkspaceConfigSchema.safeParse(config);
      if (!parsed.success) {
        logger?.warn?.('Workspace open rejected by validation', {
          workingDir: config.workingDir,
          error: parsed.error.message,
        });
        return { ok: false, error: parsed.error.message };
      }

      // Step 2: Validate working directory exists and is writable
      try {
        await fs.promises.access(config.workingDir, fs.constants.W_OK);
      } catch {
        logger?.warn?.('Workspace open failed writable check', { workingDir: config.workingDir });
        return { ok: false, error: `Working directory not writable: ${config.workingDir}` };
      }

      // A workspace configured for another RiaGraph binding than the one this
      // process has loaded cannot be opened here (GraphEngineProcessSwitchError).
      // Fail before anything is closed: the desktop worker restarts and repeats this.
      assertGraphEngineUsableInProcess(path.join(config.workingDir, 'db'));
      // A graph-engine.json naming the retired ladybug engine or shadow mode (or
      // an otherwise invalid one) is refused before the lifecycle runs, so no
      // database is created, rebuilt or deleted on its account.
      const engineConfigError = graphEngineConfigError(path.join(config.workingDir, 'db'));
      if (engineConfigError) {
        logger?.error?.('Workspace open refused: unusable graph engine configuration', { workingDir: config.workingDir, error: engineConfigError });
        return { ok: false, error: engineConfigError };
      }

      if (state.isOpen && state.config?.workingDir !== config.workingDir) {
        // A direct switch owns the same teardown as Close Workspace. Flush
        // against the old DB and baseline before giving the new directory the handle.
        await closeLocked();
      } else if (currentLoad) {
        // Bound the prior Case B load even on a same-directory recheck.
        epoch += 1;
        await withTimeout(currentLoad, LOAD_TIMEOUT_MS);
      }

      // Reopening the same workspace may use the existing handle.
      if (state.isOpen) {
        // If already open with the same directory AND the DB file still exists,
        // return current state immediately without re-running lifecycle detection.
        // This prevents channel handlers from triggering spurious reconciliation
        // on every dispatch.
        // When forceRecheck is true (explicit user "Open Workspace" action),
        // skip this optimisation and run the full consistency check so that
        // file-level corruption is detected even while the workspace is open.
        // If the DB file has been deleted externally, fall through to full
        // lifecycle detection so the workspace recovers (Case B: load from ria-data).
        if (state.config?.workingDir === config.workingDir && state.dbPath && graphDbExists(state.dbPath)) {
          if (!config.forceRecheck) {
            logger?.debug?.('Workspace already open with same directory — skipping re-open', { workingDir: config.workingDir });
            // No data moved, so the existing snapshot baseline is still the
            // correct one. Flag it so open() does NOT re-stamp: persistor.store
            // calls open() implicitly before every save and lands here, and
            // re-stamping would adopt drifted content as the baseline moments
            // before the write fence is supposed to catch it.
            lastOpenUsedFastPath = true;
            return {
              ok: true,
              data: {
                workingDir: state.config.workingDir,
                dbPath: state.dbPath!,
                dbStatus: state.dbStatus,
                lifecycleAction: 'opened_consistent',
              },
            };
          }

          // forceRecheck on same directory: run consistency check without closing DB.
          logger?.info?.('Workspace already open — forceRecheck requested, running consistency check', { workingDir: config.workingDir });
          const classification = await classifyRiaData(config.workingDir);

          // A recheck that discovers an out-of-range snapshot leaves the already
          // open workspace exactly as it is and reports the refusal. Nothing is
          // closed: the session was legitimate when it started, and tearing it
          // down would lose unsaved work over a file the user may have just
          // pulled. Saves are already fenced, so the snapshot stays safe.
          if (classification.kind === 'incompatible') {
            logger?.error?.('forceRecheck: ria-data schema version is out of range — nothing written', {
              workingDir: config.workingDir,
              declaredSchemaVersion: classification.compatibility.version,
              expectedSchemaVersion: SCHEMA_VERSION,
              reason: classification.compatibility.reason,
            });
            return {
              ok: false,
              error: describeIncompatibleSchema(classification.compatibility),
            };
          }

          if (classification.kind === 'unusable') {
            const warning = describeUnusableManifest(classification.reason);
            logger?.warn?.('forceRecheck: ria-data/manifest.json is unusable — nothing written', {
              workingDir: config.workingDir, reason: classification.reason,
            });
            setPendingSyncDecision(config.workingDir, {
              reason: 'manifest_unusable',
              domains: [{ kind: 'manifest', id: 'manifest.json', state: 'S5' }],
            });
            state.lifecycleAction = 'opened_manifest_unusable';
            state.lifecycleWarning = warning;
            commitStatus();
            return {
              ok: true,
              data: {
                workingDir: state.config.workingDir,
                dbPath: state.dbPath!,
                dbStatus: state.dbStatus,
                lifecycleAction: 'opened_manifest_unusable',
                lifecycleWarning: warning,
              },
            };
          }

          if (classification.kind === 'readable') {
            const evaluation = await runSyncEvaluation(config.workingDir, classification);
            const decision = pendingDecisionFrom(evaluation);
            setPendingSyncDecision(config.workingDir, decision);

            if (decision) {
              const warning = describePendingDecision(decision);
              logger?.warn?.('forceRecheck: ria-data needs a decision, DB is authoritative', {
                workingDir: config.workingDir,
                domains: decision.domains.map((d) => `${d.kind}:${d.id}:${d.state}`),
              });
              state.lifecycleAction = 'opened_db_only';
              state.lifecycleWarning = warning;
              commitStatus();
              return {
                ok: true,
                data: {
                  workingDir: state.config.workingDir,
                  dbPath: state.dbPath!,
                  dbStatus: state.dbStatus,
                  lifecycleAction: 'opened_db_only',
                  lifecycleWarning: warning,
                },
              };
            }

            if (evaluation.outcome.kind === 'repair_manifest') {
              await repairStaleManifestEntries(config.workingDir, evaluation.outcome.keys);
            }

            if (evaluation.outcome.kind !== 'load') {
              logger?.info?.('forceRecheck: workspace consistent', { workingDir: config.workingDir });
              state.lifecycleAction = 'opened_consistent';
              state.lifecycleWarning = undefined;
              commitStatus();
              return {
                ok: true,
                data: {
                  workingDir: state.config.workingDir,
                  dbPath: state.dbPath!,
                  dbStatus: state.dbStatus,
                  lifecycleAction: 'opened_consistent',
                },
              };
            }

            // Some domain is S2: load, scoped to the domains the plan names so
            // that refreshing one stale layer does not wipe another.
            logger?.info?.('forceRecheck: DB stale, reloading from ria-data', { workingDir: config.workingDir });
            const persistor = persistorFactory(config.workingDir);
            try {
              repairStaleManifestBeforeLoad(config.workingDir, evaluation, logger);
              await persistor.load({
                workingDir: config.workingDir,
                plan: evaluation.outcome.plan,
                onNamespaceProgress: onLoadProgress ?? undefined,
              });
              state.lifecycleAction = 'opened_loaded_from_ria_data';
              state.lifecycleWarning = undefined;
              commitStatus();
              return {
                ok: true,
                data: {
                  workingDir: state.config.workingDir,
                  dbPath: state.dbPath!,
                  dbStatus: state.dbStatus,
                  lifecycleAction: 'opened_loaded_from_ria_data',
                },
              };
            } catch (err) {
              const errMsg = err instanceof Error ? err.message : String(err);
              logger?.error?.('forceRecheck: reload failed', { workingDir: config.workingDir, error: errMsg });
              state.lifecycleAction = 'load_failed';
              state.lifecycleWarning = `Failed to reload workspace from ria-data: ${errMsg}`;
              commitStatus();
              return {
                ok: true,
                data: {
                  workingDir: state.config.workingDir,
                  dbPath: state.dbPath!,
                  dbStatus: state.dbStatus,
                  lifecycleAction: 'load_failed',
                  lifecycleWarning: state.lifecycleWarning,
                },
              };
            }
          }

          // No valid ria-data — nothing to check against, DB is authoritative
          logger?.info?.('forceRecheck: no valid ria-data, DB is authoritative', { workingDir: config.workingDir });
          return {
            ok: true,
            data: {
              workingDir: state.config.workingDir,
              dbPath: state.dbPath!,
              dbStatus: state.dbStatus,
              lifecycleAction: 'opened_consistent',
            },
          };
        }
        logger?.info?.('Closing previous workspace before re-open', {
          previousWorkingDir: state.config?.workingDir ?? null,
          nextWorkingDir: config.workingDir,
          dbMissing: state.dbPath ? !graphDbExists(state.dbPath) : false,
        });
        await dbModule.close();
        resetState();
      }

      const dbPath = path.join(config.workingDir, 'db');

      // Do not run recovery over an incompatible snapshot already on disk.
      // If a journal restores another snapshot, classify the restored manifest.
      let classification = await classifyRiaData(config.workingDir);
      if (classification.kind !== 'incompatible' && recoverAtomicPublication(config.workingDir)) {
        classification = await classifyRiaData(config.workingDir);
      }
      const dbExists = graphDbExists(dbPath);
      const riaDataValid = riaDataIsReadable(classification);

      logger?.info?.('Workspace lifecycle detection', {
        workingDir: config.workingDir, dbExists, riaDataValid, riaData: classification.kind,
      });

      // Start this open with no outstanding decision. Every branch below either
      // leaves it clear or sets its own; without this a decision recorded for a
      // previous open of the same directory would keep refusing saves after the
      // condition was resolved.
      setPendingSyncDecision(config.workingDir, null);

      // Refuse before WAL cleanup, database open, or any on-disk initialization.
      // The stale-DB recovery cases below can delete and rebuild the local cache.
      if (classification.kind === 'incompatible') {
        const warning = describeIncompatibleSchema(classification.compatibility);
        logger?.error?.('Lifecycle: ria-data schema version is out of range — refusing to open', {
          workingDir: config.workingDir,
          dbExists,
          declaredSchemaVersion: classification.compatibility.version,
          expectedSchemaVersion: SCHEMA_VERSION,
          minReadableSchemaVersion: MIN_READABLE_SCHEMA_VERSION,
          reason: classification.compatibility.reason,
        });

        return { ok: false, error: warning };
      }

      // A write-ahead log with no database beside it is orphaned — whatever it
      // described is gone. Cases A and B create a fresh database at this exact
      // path, and leaving the old WAL there invites a replay against a database
      // it has nothing to do with. Remove it before either case opens.
      if (!dbExists) {
        const orphanedWal = walPathFor(primaryDbPath(dbPath));
        if (fs.existsSync(orphanedWal)) {
          logger?.warn?.('Removing orphaned write-ahead log left without a database file', {
            workingDir: config.workingDir,
            walPath: orphanedWal,
          });
          try {
            await fs.promises.rm(orphanedWal, { force: true });
          } catch (err) {
            logger?.warn?.('Failed to remove orphaned write-ahead log', {
              walPath: orphanedWal,
              error: err instanceof Error ? err.message : String(err),
            });
          }
        }
      }

      // ── The manifest is unusable → OPEN, WRITE NOTHING ──────────────────────
      // Its own lifecycle case, placed ahead of A–D, because the old boolean
      // `hasValidManifest` folded it into "no snapshot yet" and Case C then
      // stored from the database over content a colleague had committed. There
      // is no M to compare and no F to compute, so the database is the sole
      // authority — and both ordinary remedies read the same unreadable file (a
      // load because the manifest IS the index of what to load, `repairManifest`
      // because it begins by parsing it).
      //
      // The workspace opens and stays writable so the user can take either
      // recovery that works; saves are refused by the existing drift fence,
      // which already reports `manifestUnreadable` and already names
      // `allowSnapshotMismatch` as the one override that works. Nothing new is
      // needed on the write side.
      //
      // `writeDefaultChecks` and `ensureNamespaceWiring` are both skipped: the
      // first writes into `ria-data/`, and the second can trigger a
      // universe-scoped store. Neither may touch the snapshot in this state.
      if (classification.kind === 'unusable') {
        const warning = describeUnusableManifest(classification.reason);
        logger?.warn?.('Lifecycle: ria-data/manifest.json is unusable — opening without writing anything', {
          workingDir: config.workingDir, dbExists, reason: classification.reason,
        });

        const openResult = await openDb(dbPath, config.workingDir);
        if (!openResult.ok) return { ok: false, error: openResult.error };

        setPendingSyncDecision(config.workingDir, {
          reason: 'manifest_unusable',
          domains: [{ kind: 'manifest', id: 'manifest.json', state: 'S5' }],
        });
        state = {
          config, dbPath, dbStatus: openResult.dbStatus, isOpen: true,
          lifecycleAction: 'opened_manifest_unusable', lifecycleWarning: warning,
        };
        commitStatus();
        await ensureBuiltInMetamodelsRegistered();

        return {
          ok: true,
          data: {
            workingDir: config.workingDir,
            dbPath,
            dbStatus: openResult.dbStatus,
            lifecycleAction: 'opened_manifest_unusable',
            lifecycleWarning: warning,
          },
        };
      }

      // ── Case A: no DB, no ria-data → CREATE ──────────────────────────────────
      if (!dbExists && !riaDataValid) {
        logger?.info?.('Lifecycle Case A: creating new workspace', { workingDir: config.workingDir });

        const openResult = await openDb(dbPath, config.workingDir);
        if (!openResult.ok) return { ok: false, error: openResult.error };

        await writeDefaultChecks(config.workingDir, logger);

        state = { config, dbPath, dbStatus: openResult.dbStatus, isOpen: true, lifecycleAction: 'created' };
        commitStatus();
        logger?.info?.('Workspace created (Case A)', { workingDir: config.workingDir });
        await ensureBuiltInMetamodelsRegistered();

        return {
          ok: true,
          data: {
            workingDir: config.workingDir,
            dbPath,
            dbStatus: openResult.dbStatus,
            lifecycleAction: 'created',
          },
        };
      }

      // ── Case B: no DB, ria-data valid → LOAD FROM RIA-DATA ───────────────────
      if (!dbExists && riaDataValid) {
        logger?.info?.('Lifecycle Case B: loading from ria-data (async)', { workingDir: config.workingDir });

        const openResult = await openDb(dbPath, config.workingDir);
        if (!openResult.ok) return { ok: false, error: openResult.error };

        // Mark workspace as open with 'loading_from_ria_data' BEFORE starting
        // the load so that:
        //  1. Concurrent dispatch calls hit the already-open optimisation and
        //     don't re-enter open() while the load is in progress.
        //  2. workspace.getStatus() can immediately return the loading state,
        //     allowing the UI to show a progress indicator without waiting for
        //     the full load to complete.
        state = { config, dbPath, dbStatus: openResult.dbStatus, isOpen: true, lifecycleAction: 'loading_from_ria_data' };
        // This transition owns a new epoch. Bumping before the
        // long load begins means any later lifecycle operation that bumps the
        // epoch again will supersede this load's completion closures.
        epoch += 1;
        // Commit the loading snapshot BEFORE the long background load begins so
        // getStatus() returns 'loading_from_ria_data' promptly.
        commitStatus();
        // Captured by the completion/failure closures so they
        // can detect at settle time whether they have been superseded.
        const loadEpoch = epoch;

        // Return immediately so the renderer can show the loading state.
        // The load runs in the background (tracked via `currentLoad`);
        // state.lifecycleAction is updated to 'opened_loaded_from_ria_data'
        // when it completes.
        const persistor = persistorFactory(config.workingDir);
        const load = persistor.load({
          workingDir: config.workingDir,
          // A full plan, stated rather than inferred: the database was created
          // empty moments ago, so there is nothing in it to preserve and every
          // domain has to come from the files. Letting the load plan for itself
          // would reach the same answer by a longer route (no origin rows, so
          // every domain is S2) and would pay for an evaluation to get there.
          plan: {
            meta: true, sourcemaster: true, universe: true, crossNamespace: true,
            namespaces: classification.kind === 'readable'
              ? classification.manifest.namespaces.map((n) => n.name).filter((n) => !!n)
              : [],
          },
          onNamespaceProgress: onLoadProgress ?? undefined,
        }).then(async () => {
          if (epoch !== loadEpoch) {
            // Superseded by a later lifecycle operation — no-op.
            logger?.info?.('Case B load completed but superseded (epoch mismatch) — skipping', { workingDir: config.workingDir });
            return;
          }
          await writeDefaultChecks(config.workingDir, logger);
          // Run post-load cleanup here, inside the background-load completion,
          // rather than in the workspace.open handler. The handler returns while
          // this load is still running (lifecycleAction === 'loading_from_ria_data'),
          // so running cleanup queries there would race against this load — and
          // against the .catch() below which closes and deletes the DB on failure.
          // That race caused a native use-after-free crash. Keeping the
          // 'loading_from_ria_data' gate up until cleanup finishes also ensures the
          // worker's load-wait queue holds other requests off the shared DB module
          // while cleanup runs.
          try {
            await runAllCleanups(dbModule, (msg) => logger?.info?.(msg));
          } catch (cleanupErr) {
            logger?.warn?.('Case B: post-load cleanup failed', {
              workingDir: config.workingDir,
              error: cleanupErr instanceof Error ? cleanupErr.message : String(cleanupErr),
            });
          }
          // Re-check after the await points above: a transition can commit while
          // cleanup runs, before or during.
          if (epoch !== loadEpoch) return;
          await ensureBuiltInMetamodelsRegistered();
          if (epoch !== loadEpoch) return;
          state.lifecycleAction = 'opened_loaded_from_ria_data';
          commitStatus();
          logger?.info?.('Workspace loaded from ria-data (Case B)', { workingDir: config.workingDir });
        }).catch(async (err) => {
          if (epoch !== loadEpoch) {
            // Superseded failure — do NOT close the DB or delete files, since a
            // later lifecycle operation now owns the handle.
            logger?.info?.('Case B load failed but superseded (epoch mismatch) — skipping cleanup', { workingDir: config.workingDir });
            return;
          }
          // clean up partially initialized DB on load failure.
          // Keep the workspace "open" in load_failed state so the UI can surface
          // the error message and offer recovery actions (e.g. repair manifest).
          const errMsg = err instanceof Error ? err.message : String(err);
          logger?.error?.('Case B: load failed, cleaning up DB', { workingDir: config.workingDir, error: errMsg });
          await dbModule.close();
          try {
            // The RiaGraph database and its WAL (db.riag, db.riag.wal).
            await removeGraphDbFiles(dbPath);
          } catch (cleanupErr) {
            logger?.warn?.('Case B: failed to clean up DB after load failure', { error: cleanupErr instanceof Error ? cleanupErr.message : String(cleanupErr) });
          }
          // Transition to load_failed — workspace stays open so getStatus() can
          // return the error to the renderer without relying on the HUD event log.
          state.lifecycleAction = 'load_failed';
          state.lifecycleWarning = errMsg;
          commitStatus();
        }).finally(() => {
          // Clear the tracked load on settle, but only if it is still this load
          // (a later lifecycle op may have already replaced it).
          if (currentLoad === load) currentLoad = null;
        });

        // Track the in-flight load so close()/open() can bound-await it.
        currentLoad = load;

        return {
          ok: true,
          data: {
            workingDir: config.workingDir,
            dbPath,
            dbStatus: openResult.dbStatus,
            lifecycleAction: 'loading_from_ria_data',
          },
        };
      }

      // ── Case C: DB exists, no ria-data → SAVE TO RIA-DATA ───────────────────
      if (dbExists && !riaDataValid) {
        logger?.info?.('Lifecycle Case C: saving to ria-data', { workingDir: config.workingDir });

        // Same unclean-shutdown hazard as Case D, but with no snapshot to rebuild
        // from, so there is nothing to recover to and the WAL must not be thrown
        // away — it may hold the only copy of the newest data. All the probe buys
        // here is a survivable, actionable failure instead of a dead worker.
        const unreplayableWal = await detectUnreplayableWal(dbPath, logger);
        if (unreplayableWal) {
          logger?.error?.('Case C: unreplayable write-ahead log and no ria-data snapshot to rebuild from', {
            workingDir: config.workingDir,
            dbPath,
            walPath: walPathFor(primaryDbPath(dbPath)),
            probeExitCode: unreplayableWal.code,
            probeSignal: unreplayableWal.signal,
          });
          return {
            ok: false,
            error:
              `The previous session did not shut down cleanly and the write-ahead log at '${walPathFor(primaryDbPath(dbPath))}' cannot be replayed. ` +
              `This workspace has no ria-data snapshot to rebuild from, so nothing has been deleted. ` +
              `Deleting the write-ahead log file will let the database open again, discarding any changes made after the last checkpoint.`,
          };
        }

        const openResult = await openDb(dbPath, config.workingDir);

        // ── Staleness branch ──────────────
        // Handle stale DB regardless of whether openDb succeeded or failed.
        // For Case C there is no ria-data snapshot, so we can never rebuild —
        // apply the no-snapshot safety guard directly.
        if (!openResult.ok || isStaleDb(openResult.dbStatus)) {
          const detectedVersion = openResult.dbStatus.schemaVersion ?? '(unknown)';
          logger?.warn?.('Case C: stale database detected — no ria-data snapshot available to rebuild from', {
            workingDir: config.workingDir,
            dbPath,
            detectedSchemaVersion: detectedVersion,
            expectedSchemaVersion: DB_LAYOUT_VERSION,
          });
          // do NOT delete the Db_Directory.
          // set lifecycleAction = 'load_failed', record warning.
          const warning = `Stale database detected (schema version: ${detectedVersion}, expected: ${DB_LAYOUT_VERSION}). No ria-data snapshot is available to rebuild from. The database has not been modified.`;
          state = { config, dbPath, dbStatus: openResult.dbStatus, isOpen: true, lifecycleAction: 'load_failed', lifecycleWarning: warning };
          commitStatus();
          return {
            ok: true,
            data: {
              workingDir: config.workingDir,
              dbPath,
              dbStatus: openResult.dbStatus,
              lifecycleAction: 'load_failed',
              lifecycleWarning: warning,
            },
          };
        }
        // ── End staleness branch ─────────────────────────────────────────────

        state = { config, dbPath, dbStatus: openResult.dbStatus, isOpen: true, lifecycleAction: 'opened_saved_to_ria_data' };
        commitStatus();

        await writeDefaultChecks(config.workingDir, logger);

        const persistor = persistorFactory(config.workingDir);
        try {
          await persistor.store({ workingDir: config.workingDir });
          logger?.info?.('Workspace saved to ria-data (Case C)', { workingDir: config.workingDir });

          return {
            ok: true,
            data: {
              workingDir: config.workingDir,
              dbPath,
              dbStatus: openResult.dbStatus,
              lifecycleAction: 'opened_saved_to_ria_data',
            },
          };
        } catch (err) {
          // non-fatal — return opened_db_only with warning
          const warning = err instanceof Error ? err.message : String(err);
          logger?.warn?.('Case C: store failed, returning opened_db_only', { workingDir: config.workingDir, error: warning });

          state.lifecycleAction = 'opened_db_only';
          state.lifecycleWarning = warning;
          commitStatus();

          return {
            ok: true,
            data: {
              workingDir: config.workingDir,
              dbPath,
              dbStatus: openResult.dbStatus,
              lifecycleAction: 'opened_db_only',
              lifecycleWarning: warning,
            },
          };
        }
      }

      // ── Case D: both DB and ria-data → CONSISTENCY CHECK ────────────────────
      logger?.info?.('Lifecycle Case D: consistency check', { workingDir: config.workingDir });

      // A write-ahead log left by an unclean shutdown is replayed by the open
      // below. Replay usually succeeds, and when it fails it usually throws —
      // both of which the staleness branch already handles. But it can also
      // abort the process outright, which no `catch` here can intercept: the
      // worker dies mid-open and the workspace becomes permanently unopenable
      // even though the snapshot next to it is complete. Probe the replay
      // out-of-process first so that outcome is survivable, then treat it like
      // any other unusable DB and rebuild from ria-data.
      const unreplayableWal = await detectUnreplayableWal(dbPath, logger);
      if (unreplayableWal) {
        const warning =
          `The previous session did not shut down cleanly and its write-ahead log cannot be replayed. ` +
          `The database was rebuilt from the ria-data snapshot; changes made after the last save may be missing.`;
        logger?.warn?.('Case D: unreplayable write-ahead log — rebuilding from ria-data snapshot', {
          workingDir: config.workingDir,
          dbPath,
          walPath: walPathFor(primaryDbPath(dbPath)),
          probeExitCode: unreplayableWal.code,
          probeSignal: unreplayableWal.signal,
        });
        // performFreshLoad deletes the db file *and* the WAL before reopening, so
        // the replay is never attempted again. Publish the loading state first so
        // getStatus() is meaningful for the duration of the rebuild.
        state = { config, dbPath, dbStatus: dbModule.getStatus(), isOpen: true, lifecycleAction: 'loading_from_ria_data' };
        commitStatus();
        await performFreshLoad(config, dbPath);
        state.dbStatus = dbModule.getStatus();
        if (state.lifecycleAction === 'opened_loaded_from_ria_data') {
          state.lifecycleWarning = warning;
          await ensureNamespaceWiring();
          await ensureBuiltInMetamodelsRegistered();
        }
        commitStatus();
        return {
          ok: true,
          data: {
            workingDir: config.workingDir,
            dbPath,
            dbStatus: state.dbStatus,
            lifecycleAction: state.lifecycleAction,
            lifecycleWarning: state.lifecycleWarning,
          },
        };
      }

      const openResult = await openDb(dbPath, config.workingDir);

      // ── Staleness branch ──────────────────
      // If the DB is stale (schema mismatch or error), and ria-data is valid,
      // perform a Fresh_Load to rebuild from the snapshot.
      if (!openResult.ok || isStaleDb(openResult.dbStatus)) {
        const detectedVersion = openResult.dbStatus.schemaVersion ?? '(unknown)';
        logger?.warn?.('Case D: stale database detected — will rebuild from ria-data snapshot', {
          workingDir: config.workingDir,
          dbPath,
          detectedSchemaVersion: detectedVersion,
          expectedSchemaVersion: DB_LAYOUT_VERSION,
        });
        // Set state so getStatus() returns meaningful info during the rebuild.
        state = { config, dbPath, dbStatus: openResult.dbStatus, isOpen: true, lifecycleAction: 'loading_from_ria_data' };
        // Commit the loading snapshot BEFORE the long Fresh_Load begins so
        // getStatus() returns 'loading_from_ria_data' promptly.
        commitStatus();
        // perform Fresh_Load (close → delete → open empty → load).
        await performFreshLoad(config, dbPath);
        // performFreshLoad updates state.lifecycleAction and state.lifecycleWarning.
        // Refresh dbStatus from the module after the fresh open.
        const postLoadDbStatus = dbModule.getStatus();
        state.dbStatus = postLoadDbStatus;
        commitStatus();
        // When the rebuild succeeded, run the same load-time repair/migration the
        // consistent path runs (DEFINEDBY repair, legacy connection migration +
        // sticky persist, layout reconciliation). Without this, a legacy workspace
        // whose DB was rebuilt due to a schema bump would skip the connection
        // migration on this open and only migrate on the next one. Guarded on a
        // successful rebuild so a load_failed rebuild does not run wiring.
        if (state.lifecycleAction === 'opened_loaded_from_ria_data') {
          await ensureNamespaceWiring();
          await ensureBuiltInMetamodelsRegistered();
        }
        return {
          ok: true,
          data: {
            workingDir: config.workingDir,
            dbPath,
            dbStatus: state.dbStatus,
            lifecycleAction: state.lifecycleAction,
            lifecycleWarning: state.lifecycleWarning,
          },
        };
      }
      // ── End staleness branch ──────────────────────────────────────────────────

      state = { config, dbPath, dbStatus: openResult.dbStatus, isOpen: true, lifecycleAction: 'opened_consistent' };
      commitStatus();

      // Ensure checks.json exists for workspaces that predate the checks feature
      await writeDefaultChecks(config.workingDir, logger);

      // One rule, applied per domain. `runSyncEvaluation` degrades a throw to a
      // full load, because a diagnostic must never block an open.
      //
      // Case D is reached only when `riaDataValid` is true, so the classification
      // is `readable`; the assertion is for the type system, which cannot carry
      // that fact across the Case A / B / C returns above.
      if (classification.kind !== 'readable') {
        throw new Error('internal: Case D reached without a readable ria-data classification');
      }
      const evaluation = await runSyncEvaluation(config.workingDir, classification);
      const decision = pendingDecisionFrom(evaluation);
      setPendingSyncDecision(config.workingDir, decision);

      logger?.info?.('Case D sync evaluation', {
        workingDir: config.workingDir,
        outcome: evaluation.outcome.kind,
        domains: evaluation.entries.length,
        epochSuspended: evaluation.epochSuspended,
        shortCircuited: evaluation.shortCircuited,
      });

      if (decision) {
        // S3 or S5 somewhere — or an unusable manifest, handled earlier. Neither
        // an automatic load nor an automatic store may run: either direction
        // would write over something nobody has agreed to lose. The workspace
        // stays writable and `assertNoSnapshotDrift` refuses the save until the
        // user chooses, which is what stops the auto-save coordinator resolving
        // it in the files' disfavour ~150 ms after the next keystroke.
        const warning = describePendingDecision(decision);
        logger?.warn?.('Case D: ria-data needs a decision, DB is authoritative', {
          workingDir: config.workingDir,
          domains: decision.domains.map((d) => `${d.kind}:${d.id}:${d.state}`),
        });

        state.lifecycleAction = 'opened_db_only';
        state.lifecycleWarning = warning;
        commitStatus();

        await ensureNamespaceWiring();
        await ensureBuiltInMetamodelsRegistered();
        return {
          ok: true,
          data: {
            workingDir: config.workingDir,
            dbPath,
            dbStatus: openResult.dbStatus,
            lifecycleAction: 'opened_db_only',
            lifecycleWarning: warning,
          },
        };
      }

      if (evaluation.outcome.kind === 'repair_manifest') {
        // S4: the files and the database agree with each other and the manifest
        // is the stale one. Rewrite its entries, move no data, and report it —
        // the domains converge to S1 with nothing having crossed.
        await repairStaleManifestEntries(config.workingDir, evaluation.outcome.keys);
      }

      if (evaluation.outcome.kind !== 'load') {
        logger?.info?.('Workspace consistent (Case D)', { workingDir: config.workingDir });
        await ensureNamespaceWiring();
        await ensureBuiltInMetamodelsRegistered();
        return {
          ok: true,
          data: {
            workingDir: config.workingDir,
            dbPath,
            dbStatus: openResult.dbStatus,
            lifecycleAction: 'opened_consistent',
          },
        };
      }

      // Some domain is S2 — reload, scoped to the domains the plan names.
      logger?.info?.('Case D: domains are stale, reloading from ria-data', {
        workingDir: config.workingDir,
        plan: {
          sourcemaster: evaluation.outcome.plan.sourcemaster,
          universe: evaluation.outcome.plan.universe,
          crossNamespace: evaluation.outcome.plan.crossNamespace,
          namespaces: evaluation.outcome.plan.namespaces,
        },
      });
      const persistor = persistorFactory(config.workingDir);
      try {
        repairStaleManifestBeforeLoad(config.workingDir, evaluation, logger);
        await persistor.load({
          workingDir: config.workingDir,
          plan: evaluation.outcome.plan,
          onNamespaceProgress: onLoadProgress ?? undefined,
        });
      } catch (err) {
        // This is an existing database, not Case B's newly-created rebuild.
        // A preflight error may have changed nothing at all; even a later load
        // failure must not delete the unsaved content of unrelated layers.
        // Close the handle, preserve the DB and WAL, and surface load_failed.
        const errMsg = err instanceof Error ? err.message : String(err);
        logger?.error?.('Case D: reload failed, preserving existing DB', { workingDir: config.workingDir, error: errMsg });
        await dbModule.close();
        // Transition to load_failed — workspace stays "open" so getStatus() can
        // return the error to the renderer and the Repair Manifest UI shows up.
        state.lifecycleAction = 'load_failed';
        state.lifecycleWarning = `Failed to reload workspace from ria-data: ${errMsg}`;
        commitStatus();
        return {
          ok: true,
          data: {
            workingDir: config.workingDir,
            dbPath,
            dbStatus: openResult.dbStatus,
            lifecycleAction: 'load_failed',
            lifecycleWarning: state.lifecycleWarning,
          },
        };
      }

      logger?.info?.('Workspace reloaded from ria-data (Case D)', { workingDir: config.workingDir });
      state.lifecycleAction = 'opened_loaded_from_ria_data';
      state.lifecycleWarning = undefined;
      commitStatus();
      return {
        ok: true,
        data: {
          workingDir: config.workingDir,
          dbPath,
          dbStatus: openResult.dbStatus,
          lifecycleAction: 'opened_loaded_from_ria_data',
        },
      };
  }

  async function createLocked(config: WorkspaceConfig): Promise<Result<WorkspaceInfo>> {
      logger?.info?.('Workspace create requested', { workingDir: config.workingDir });

      // Step 1: Validate input with Zod
      const parsed = WorkspaceConfigSchema.safeParse(config);
      if (!parsed.success) {
        logger?.warn?.('Workspace create rejected by validation', {
          workingDir: config.workingDir,
          error: parsed.error.message,
        });
        return { ok: false, error: parsed.error.message };
      }

      // Step 2: Validate working directory exists and is writable
      try {
        await fs.promises.access(config.workingDir, fs.constants.W_OK);
      } catch {
        logger?.warn?.('Workspace create failed writable check', { workingDir: config.workingDir });
        return { ok: false, error: `Working directory not writable: ${config.workingDir}` };
      }

      const dbPath = path.join(config.workingDir, 'db');
      const riaDataDir = path.join(config.workingDir, 'ria-data');
      // As in open(): before anything is written.
      assertGraphEngineUsableInProcess(dbPath);
      const engineConfigError = graphEngineConfigError(dbPath);
      if (engineConfigError) {
        logger?.error?.('Workspace create refused: unusable graph engine configuration', { workingDir: config.workingDir, error: engineConfigError });
        return { ok: false, error: engineConfigError };
      }

      // Step 3: Check for existing workspace data
      const dbExists = graphDbExists(dbPath);
      // Anything other than `absent_empty` counts as existing data here —
      // including an unusable manifest. `create` must not be the way a user
      // discovers that their snapshot is unreadable, and it certainly must not
      // overwrite one.
      const classification = await classifyRiaData(config.workingDir);
      const riaDataValid = classification.kind !== 'absent_empty';

      if (dbExists || riaDataValid) {
        logger?.warn?.('Workspace create rejected: directory already contains workspace data', { workingDir: config.workingDir, dbExists, riaDataValid });
        return {
          ok: false,
          error: 'Directory already contains workspace data. Use workspace.open instead.',
        };
      }

      // Close any previously open workspace
      if (state.isOpen) {
        await dbModule.close();
        resetState();
      }

      // Step 4: Initialize empty DB
      const openResult = await openDb(dbPath, config.workingDir);
      if (!openResult.ok) return { ok: false, error: openResult.error };

      // Step 5: Write checks.json (create ria-data/ if needed)
      await writeDefaultChecks(config.workingDir, logger);

      state = { config, dbPath, dbStatus: openResult.dbStatus, isOpen: true, lifecycleAction: 'created' };
      commitStatus();
      logger?.info?.('Workspace created', { workingDir: config.workingDir, dbPath });
      await ensureBuiltInMetamodelsRegistered();

      return {
        ok: true,
        data: {
          workingDir: config.workingDir,
          dbPath,
          dbStatus: openResult.dbStatus,
          lifecycleAction: 'created',
        },
      };
  }

  async function closeLocked(): Promise<void> {
      logger?.info?.('Workspace close requested', { workingDir: state.config?.workingDir ?? null, dbPath: state.dbPath });
      // Drain the host's guarded auto-save while this workspace still owns the
      // DB and its drift baseline. The lifecycle mutex keeps a later open behind it.
      const autoSave = state.isOpen ? getAutoSave?.() : undefined;
      if (autoSave) {
        try {
          await autoSave.flush();
        } catch (error) {
          logger?.warn?.('Auto-save flush on workspace close failed', { error: String(error) });
        }
      }
      // Drop the snapshot baseline: the next open re-establishes it, and a stale
      // baseline from a previous session must never be compared against a
      // freshly opened workspace.
      if (state.config?.workingDir) clearBaseline(state.config.workingDir);
      // Supersede any in-flight Case B load: bumping the epoch first
      // neutralises that load's completion closures, then bound-await
      // it so the DB is not closed out from under an active load. The
      // await never rejects and force-closes on timeout; correctness
      // on timeout rests on the epoch + Db_Module generation guards.
      epoch += 1;
      const inflight = currentLoad;
      if (inflight) {
        await withTimeout(inflight, LOAD_TIMEOUT_MS);
      }
      await dbModule.close();
      // A refused store can leave a retry armed. It belongs to the released DB.
      autoSave?.workspaceClosed();
      // resetState() commits a closed snapshot, so the workspace ends closed
      // even if the superseded load later settles.
      resetState();
      logger?.info?.('Workspace close completed');
  }

  return {
    open(config: WorkspaceConfig): Promise<Result<WorkspaceInfo>> {
      return mutex.runExclusive(async () => {
        const result = await openLocked(config);
        // Stamp the snapshot baseline whenever this open actually established or
        // synchronised DB content — Case A create, Case B load, Case D
        // consistent / reload / fresh load, and a forceRecheck open. One place
        // rather than ten, because every one of those paths leaves `ria-data/`
        // and the DB in a defined relationship by the time openLocked returns.
        //
        // Excluded: the already-open fast path, which moves no data (see
        // `lastOpenUsedFastPath`). Also excluded: a failed open, which leaves no
        // defined relationship to record.
        if (result.ok && !lastOpenUsedFastPath) {
          // 'open' starts the session clock. Stores and loads carry it forward so
          // a save cannot overwrite "when I opened this".
          stampBaseline(config.workingDir, logger, { reason: 'open' });
        }
        return result;
      });
    },

    create(config: WorkspaceConfig): Promise<Result<WorkspaceInfo>> {
      return mutex.runExclusive(async () => {
        const result = await createLocked(config);
        if (result.ok) stampBaseline(config.workingDir, logger, { reason: 'create' });
        return result;
      });
    },

    close(): Promise<void> {
      return mutex.runExclusive(() => closeLocked());
    },

    notifyStoreCompleted(): void {
      if (state.isOpen) {
        state.lifecycleAction = 'opened_saved_to_ria_data';
        state.lifecycleWarning = undefined;
        commitStatus();
      }
    },

    whenLoadSettled,

    /**
     * Exposes `performFreshLoad` for direct unit-testing only.
     * @internal - for testing only.
     */
    _testOnly_performFreshLoad: performFreshLoad,

    // Async, lock-free status read. Reads the
    // serialized `statusSnapshot` WITHOUT taking the lifecycle mutex, then
    // applies the live `dbModule.getStatus()` + `fs.existsSync` overlay only
    // when the snapshot is open.
    async getStatus(): Promise<WorkspaceStatus> {
      const snap = statusSnapshot;
      if (snap.state !== 'open') return snap;

      // Get live DB status from the native handle, then apply a filesystem
      // existence check. The DB engine's in-memory handle stays 'open' even after
      // the file is deleted on disk — we need to detect that here so the UI
      // transitions to db_closed within the next poll cycle (5s).
      // We do NOT close the handle here to avoid races with concurrent
      // dispatch calls (same reason db.probe never closed it).
      let liveDbStatus = dbModule.getStatus();
      if (liveDbStatus.state === 'open' && state.dbPath && !graphDbExists(state.dbPath)) {
        liveDbStatus = { state: 'closed' };
      }

      return { state: 'open', info: { ...snap.info, dbStatus: liveDbStatus } };
    },
  };
}
