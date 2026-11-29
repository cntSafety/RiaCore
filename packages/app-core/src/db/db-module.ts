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
import { setImmediate as yieldToEventLoop } from 'node:timers/promises';
import * as fs from 'node:fs';
import * as path from 'node:path';
import type { DbEngineInfo, DbStatus } from '@riacore/app-contracts';
import { createDbLock } from './db-lock.js';
import {
  type GraphConnection as Connection,
  type GraphDatabase as Database,
  type GraphEngineBinding,
  type GraphRow,
  type GraphQueryResult,
  GraphEngineProcessSwitchError,
  isWriteStatement,
} from './graph-engine.js';
import { selectGraphEngine } from './graph-engine-select.js';
import {
  DB_LAYOUT_VERSION,
  DB_SCHEMA_VERSION_NODE_ID,
  DB_SCHEMA_VERSION_TABLE,
  ensureDbSchemaVersionSeed,
  initializeSchema,
} from './schema.js';
import { needsNamespaceLayoutUpgrade, upgradeNamespaceLayout } from './namespace-layout-upgrade.js';
import type { NamespaceQueryRunner } from '../namespaces/engine-namespaces.js';

/**
 * A statement that changes connection session state: `USE NAMESPACE`, `USE GRAPH`
 * or `USE <database>`. Refused everywhere (native namespaces, decision D7): a
 * transaction or exclusive scope reuses one connection, and a session
 * selection would silently scope every later statement on it.
 */
/** String literals, quoted identifiers and comments: their text never starts a statement. */
const LITERALS_AND_COMMENTS = /'(?:[^'\\]|\\.)*'|"(?:[^"\\]|\\.)*"|`(?:[^`]|``)*`|\/\/[^\n]*|\/\*[\s\S]*?\*\//g;
/** `USE` at the start of the text or of any `;`-separated statement. */
const SESSION_STATE_STATEMENT = /(?:^|;)\s*USE\b/i;

export class SessionStateStatementError extends Error {
  readonly code = 'SESSION_STATE_STATEMENT';
  constructor() {
    super('USE statements are not allowed: RiaCore keeps every connection unrestricted; select namespaces per pattern with IN instead');
    this.name = 'SessionStateStatementError';
  }
}

/** Throws {@link SessionStateStatementError} for a `USE …` statement. */
export function assertNoSessionStateStatement(statement: string): void {
  // Blank out literals and comments first, so `'a; use b'` in a value is not a
  // statement, while `MATCH …; USE NAMESPACE x` still is.
  const code = statement.replace(LITERALS_AND_COMMENTS, ' ');
  if (SESSION_STATE_STATEMENT.test(code)) throw new SessionStateStatementError();
}

/** Materialize a freshly opened, trusted query cursor while its read lock is held.
 * The pinned binding's getAll() schedules a native callback for every row.
 * Yield between batches, including for smaller batches of expensive rows.
 */
export async function readQueryRows(result: GraphQueryResult): Promise<GraphRow[]> {
  if (!result.getNextSync || !result.hasNext) return result.getAll();
  const rows: GraphRow[] = [];
  while (result.hasNext()) {
    const deadline = performance.now() + 4;
    for (let i = 0; i < 256; i++) {
      const row = result.getNextSync();
      if (row === null) throw new Error('Graph result cursor ended before its advertised next row');
      rows.push(row);
      if (!result.hasNext()) return rows;
      if (performance.now() >= deadline) break;
    }
    await yieldToEventLoop();
  }
  return rows;
}

/** A statement runner over one raw connection (open/upgrade only, under the open lock). */
function connectionRunner(conn: Connection): NamespaceQueryRunner {
  return {
    async runQuery(statement, params) {
      const raw = params && Object.keys(params).length > 0
        ? await conn.execute(await conn.prepare(statement), params)
        : await conn.query(statement);
      const result = Array.isArray(raw) ? raw[raw.length - 1] : raw;
      try {
        return await result.getAll();
      } finally {
        if (typeof result.close === 'function') await result.close();
      }
    },
  };
}

/**
 * Refuse a RiaGraph binding without engine namespaces (RiaGraphDev eb7c57c and
 * later have them): every RiaCore content row needs one.
 */
async function assertNamespaceSupport(runner: NamespaceQueryRunner, version: string | undefined): Promise<void> {
  try {
    await runner.runQuery('CALL show_namespaces() RETURN name');
  } catch (err) {
    throw new Error(
      `The RiaGraph binding${version ? ` ${version}` : ''} has no namespace support, which RiaCore requires ` +
      `(docs/knowledge/persistence/native-namespaces.md); use a binding built from RiaGraphDev eb7c57c or later. ` +
      `Engine error: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
}

export class DbGenerationChangedError extends Error {
  /** Stable, serialization-safe discriminant (survives structured-clone / IPC). */
  static readonly CODE = 'DB_GENERATION_CHANGED';
  readonly code = DbGenerationChangedError.CODE;
  /**
   * `reason` replaces the generation-comparison wording. It exists because the
   * no-handle case reports `expected === actual`, and "generation changed
   * (expected 0, got 0)" reads as a contradiction that says nothing about the
   * real cause (the database was never opened, or `open()` failed).
   */
  constructor(expected: number, actual: number, reason?: string) {
    super(
      reason
        ? `${reason}; operation superseded`
        : `Database generation changed (expected ${expected}, got ${actual}); operation superseded`,
    );
    this.name = 'DbGenerationChangedError';
    // Restore prototype chain for instanceof after transpilation to ES5-ish targets.
    Object.setPrototypeOf(this, DbGenerationChangedError.prototype);
  }
  /** Type-safe detector that also works across module/realm boundaries via code. */
  static is(err: unknown): err is DbGenerationChangedError {
    return err instanceof DbGenerationChangedError
      || (typeof err === 'object' && err !== null
          && (err as { code?: unknown }).code === DbGenerationChangedError.CODE);
  }
}

export interface AppCoreLogger {
  debug?(message: string, context?: Record<string, unknown>): void;
  info?(message: string, context?: Record<string, unknown>): void;
  warn?(message: string, context?: Record<string, unknown>): void;
  error?(message: string, context?: Record<string, unknown>): void;
}

export interface DbTransaction {
  runQuery(query: string, params?: Record<string, unknown>): Promise<Record<string, unknown>[]>;
  commit(): Promise<void>;
  rollback(): Promise<void>;
}

/**
 * Statements run while the DB module's exclusive lock is held across them,
 * without a transaction (importer plug-in plan WP12). Every statement of the
 * scope runs on one connection; nothing else (no read, write, checkpoint or
 * close) can interleave until the scope ends.
 */
export interface DbExclusiveScope {
  runQuery(statement: string, params?: Record<string, unknown>): Promise<Record<string, unknown>[]>;
  checkpoint(): Promise<void>;
}

/** What a read-only scope sees (importer plug-in plan WP19). */
export interface DbReadOnlyContext {
  /** The graph engine of the open database. */
  engine: DbEngineInfo | null;
  /** The handle generation the scope runs in. */
  generation: number;
  /** Aborted before close waits for native readers; never reused for another database generation. */
  signal: AbortSignal;
}

export interface IDbModule {
  open(dbPath: string): Promise<DbStatus>;
  close(): Promise<void>;
  getStatus(): DbStatus;
  getConnection(): Connection;
  runQuery(
    statement: string,
    params?: Record<string, unknown>
  ): Promise<Record<string, unknown>[]>;
  checkpoint(): Promise<void>;
  beginTransaction?(): Promise<DbTransaction>;
  /**
   * The handle generation: bumped by every successful `open()` and every
   * `close()`. The workspace epoch (plan WP11) changes with it. Optional so
   * that test doubles need not implement it.
   */
  getGeneration?(): number;
  /** Capture before gate admission so queued work cannot cross a workspace/handle transition. */
  getReadOnlyLifecycle?(): { generation: number; signal: AbortSignal };
  /**
   * Run `fn` holding the exclusive lock across all its statements, without a
   * transaction. Statements inside must use the scope, never this module
   * (the lock is not re-entrant). Optional so that test doubles need not
   * implement it.
   */
  runExclusive?<T>(fn: (scope: DbExclusiveScope) => Promise<T>): Promise<T>;
  /**
   * Run `fn` with a fresh connection, holding the shared read lock and a
   * read slot like any read; the connection is closed afterwards.
   * The read-only query gate (`read-only-query.ts`, plan WP19) is its only
   * user: it opens a read-only transaction on the connection. Optional so
   * that test doubles need not implement it.
   */
  runReadOnly?<T>(fn: (conn: Connection, context: DbReadOnlyContext) => Promise<T>): Promise<T>;
}

/**
 * Upper bound on how long close() waits for exclusive access to the native
 * handle before giving up. Bounded so a leaked lock holder can never make
 * close() (and with it workspace switching) hang forever.
 *
 * Giving up does NOT mean closing anyway — see close() for what happens instead.
 *
 * Note for the quit path: the main process force-kills the worker
 * `shutdownTimeout` ms (5 s) after asking it to shut down, and workspace-service
 * spends up to `LOAD_TIMEOUT_MS` bound-awaiting an in-flight load before it even
 * calls close(). A kill mid-statement is an abrupt but safe abort — unlike
 * freeing the handle under one — so this budget is deliberately not tuned around
 * that deadline.
 */
const CLOSE_LOCK_TIMEOUT_MS = 5000;

/**
 * How long a deferred close waits for the stragglers to finish before giving up
 * on reclaiming a handle it could not free synchronously.
 *
 * Generous on purpose: an unreclaimed handle is not a mere memory leak. The
 * buffer manager reserves an 8 TiB virtual address range per handle, so roughly
 * fifteen of them are enough to make every later `open()` fail with
 * "Buffer manager exception: VirtualAlloc for size 8796093022208 failed".
 * Reclaiming late is far better than never.
 */
const DEFERRED_CLOSE_TIMEOUT_MS = 120_000;

/**
 * How many read statements may execute against the native handle at once.
 *
 * `Db_Lock` shares the lock among unlimited readers, which is right for
 * correctness — reads do not conflict — but it puts no ceiling on *memory*.
 * Buffer-pool demand is (concurrently executing statements) x (peak per
 * statement), and neither factor was bounded: `useModelView` fans out one
 * neighbourhood walk per expansion with `Promise.all`, so a diagram with k
 * expansions issues ~2k evaluations at once. When the sum exceeds the pool the
 * engine does not queue or spill, it fails the statement outright with
 * "Buffer manager exception: Unable to allocate memory! The buffer pool is full
 * and no memory could be freed!" — and which statement dies is arbitrary,
 * because it is whichever one next asked for a page.
 *
 * Measured on the reference model under the 512 MB cap the integration tests
 * impose: four concurrent evaluations failed three of four at ~415 ms, two
 * concurrent passed, and the pool recovered completely afterwards — so this is a
 * concurrency budget, not a leak. See
 * docs/particular/SysMLViewBufferPoolExhaustion.md.
 *
 * Four is chosen to admit the concurrency the UI actually reaches (the model
 * view's seed runs two neighbourhood walks x two directed traversals) while
 * keeping peak demand bounded no matter how many expansions a diagram carries.
 * It is a queue, not a rejection: exceeding it costs latency, never an error.
 * Writes are unaffected — they are already exclusive.
 */
const MAX_CONCURRENT_READS = 4;

export interface DbModuleOptions {
  /** Override {@link CLOSE_LOCK_TIMEOUT_MS}. Intended for tests. */
  closeLockTimeoutMs?: number;
  /** Override {@link MAX_CONCURRENT_READS}. Intended for tests. */
  maxConcurrentReads?: number;
  /**
   * Buffer pool size in bytes, passed to the engine that opens the database.
   * Default: the engine's own default. Intended for tests that must turn a
   * memory regression into an allocation error.
   */
  bufferManagerSize?: number;
}

/**
 * A plain counting semaphore. Admits up to `limit` holders and queues the rest
 * in arrival order.
 *
 * Deliberately separate from `Db_Lock`: that lock exists to keep writes from
 * overlapping reads (a concurrent `CHECKPOINT` faulted the worker with
 * `0xC0000005`) and must stay a readers/writer lock to do it. This bounds how
 * much memory concurrent *reads* can ask the buffer manager for, which is an
 * orthogonal concern with an orthogonal failure mode. Folding the two together
 * would mean either capping readers in the lock — where the cap has nothing to
 * do with the exclusion it implements — or making this aware of write exclusion
 * it does not need.
 */
function createSemaphore(limit: number) {
  let active = 0;
  const waiting: Array<() => void> = [];
  return {
    async run<T>(fn: () => Promise<T>): Promise<T> {
      if (active >= limit) await new Promise<void>((resolve) => waiting.push(resolve));
      active += 1;
      try {
        return await fn();
      } finally {
        active -= 1;
        waiting.shift()?.();
      }
    },
  };
}

export function createDbModule(logger?: AppCoreLogger, options?: DbModuleOptions): IDbModule {
  const closeLockTimeoutMs = options?.closeLockTimeoutMs ?? CLOSE_LOCK_TIMEOUT_MS;
  let database: Database | null = null;
  // The RiaGraph binding `database` was opened with (graph-engine-select.ts).
  let engine: GraphEngineBinding | null = null;
  let engineInfo: DbEngineInfo | null = null;
  let currentPath: string | null = null;
  let currentStatus: DbStatus = { state: 'closed' };
  let generation = 0; // Generation counter, bumped on every open() success and close()
  let readOnlyLifetime = new AbortController();
  readOnlyLifetime.abort(); // No query belongs to a database before the first successful open.

  // Serialises access to the single native handle: shared for reads, exclusive
  // for writes / CHECKPOINT / transactions. See db-lock.ts for the rationale
  // (concurrent read + CHECKPOINT faulted the worker with 0xC0000005).
  const lock = createDbLock();
  // Bounds buffer-pool demand from concurrent reads. See MAX_CONCURRENT_READS.
  const readSlots = createSemaphore(options?.maxConcurrentReads ?? MAX_CONCURRENT_READS);

  function assertGeneration(captured: number): void {
    if (captured !== generation) {
      throw new DbGenerationChangedError(captured, generation);
    }
  }

  /**
   * Free a handle that `close()` could not free safely, as soon as every holder
   * from before the close has released. Fire-and-forget: `close()` has already
   * returned and the module is logically closed by then.
   */
  function scheduleDeferredClose(db: Database, dbPath: string | null): void {
    void (async () => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const reclaimable = await Promise.race([
        lock.whenStaleHoldersReleased().then(() => true),
        new Promise<boolean>((resolve) => {
          timer = setTimeout(() => resolve(false), DEFERRED_CLOSE_TIMEOUT_MS);
        }),
      ]);
      if (timer) clearTimeout(timer);

      if (!reclaimable) {
        logger?.error?.(
          'DB deferred close gave up waiting for in-flight statements; the native handle stays open for the life of the process',
          { dbPath, timeoutMs: DEFERRED_CLOSE_TIMEOUT_MS, ...lock.stats() },
        );
        return;
      }

      try {
        // Exclusive against current work: the module may have been reopened on a
        // different handle by now, and freeing one handle should not overlap
        // statements running on the other.
        await lock.write(async () => {
          await db.close();
        });
        logger?.info?.('DB deferred close completed', { dbPath });
      } catch (err) {
        logger?.error?.('DB deferred close failed', {
          dbPath,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    })();
  }

  async function readDbSchemaVersion(db: Database, binding: GraphEngineBinding): Promise<string | undefined> {
    const conn = new binding.Connection(db);
    let result: { getAll(): Promise<GraphRow[]>; close?: () => Promise<void> | void } | null = null;
    try {
      const raw = await conn.query(
        `MATCH (sv:${DB_SCHEMA_VERSION_TABLE}) WHERE sv.id = '${DB_SCHEMA_VERSION_NODE_ID}' RETURN sv.schema_version AS schema_version`
      );
      const queryResult = Array.isArray(raw) ? raw[0] : raw;
      result = queryResult;
      const rows = await queryResult.getAll();
      const version = rows[0]?.schema_version;
      if (typeof version === 'string') {
        return version;
      }
      return undefined;
    } catch {
      return undefined;
    } finally {
      if (result && typeof result.close === 'function') {
        await result.close();
      }
      await conn.close();
    }
  }

  return {
    async open(dbPath: string): Promise<DbStatus> {
      logger?.info?.('DB open started', { dbPath });
      if (database) {
        logger?.warn?.('DB already open; closing existing database before reopen', { currentPath });
        // Closed OUTSIDE the write lock below: close() drains the lock, so
        // acquiring first would deadlock against its own drain.
        await this.close();
      }

      // Exclusive: schema initialisation and the version probe use raw
      // connections, and no other operation may touch the handle until the
      // status/generation are published.
      return lock.write(async () => {
        try {
          const dbDir = path.dirname(dbPath);
          if (!fs.existsSync(dbDir)) {
            fs.mkdirSync(dbDir, { recursive: true });
          }

          // The RiaGraph binding (and the physical file `<dbPath>.riag`); a
          // retired engine configuration is refused here, nothing touched.
          const selected = selectGraphEngine(dbPath);
          engineInfo = {
            name: selected.binding.name,
            version: selected.binding.version,
            ...(selected.configSource ? { config: selected.configSource } : {}),
          };
          logger?.info?.('DB graph engine selected', { dbPath, ...engineInfo, modulePath: selected.modulePath });
          database = options?.bufferManagerSize === undefined
            ? new selected.binding.Database(selected.databasePath)
            : new selected.binding.Database(selected.databasePath, options.bufferManagerSize);
          engine = selected.binding;
          currentPath = dbPath;

          logger?.info?.('DB schema initialization started', { dbPath });
          await initializeSchema(database, engine);
          // Seed the schema version record for new databases and for existing
          // databases that predate version tracking. ensureDbSchemaVersionSeed
          // is idempotent — it does nothing when the record already exists.
          await ensureDbSchemaVersionSeed(database, engine);
          logger?.info?.('DB schema initialization completed', { dbPath });

          let dbSchemaVersion = await readDbSchemaVersion(database, engine);
          let upgradeWarning: string | undefined;
          {
            const conn = new engine.Connection(database);
            const runner = connectionRunner(conn);
            try {
              await assertNamespaceSupport(runner, selected.binding.version);
              if (await needsNamespaceLayoutUpgrade(runner, dbSchemaVersion)) {
                logger?.info?.('DB namespace layout upgrade started', { dbPath, from: dbSchemaVersion, to: DB_LAYOUT_VERSION });
                try {
                  const upgraded = await upgradeNamespaceLayout(runner);
                  await runner.runQuery('CHECKPOINT');
                  dbSchemaVersion = DB_LAYOUT_VERSION;
                  logger?.info?.('DB namespace layout upgrade completed', { dbPath, ...upgraded });
                  if (upgraded.droppedLinks > 0) {
                    logger?.warn?.('DB namespace layout upgrade deleted category links whose element no longer exists', { dbPath, count: upgraded.droppedLinks });
                  }
                  if (upgraded.createdRows.length > 0) {
                    logger?.warn?.('DB namespace layout upgrade created namespace rows for content without one', { dbPath, names: upgraded.createdRows });
                  }
                } catch (err) {
                  // Rolled back: the database is as it was, and the version
                  // mismatch below hands it to the rebuild/recovery path.
                  upgradeWarning = `DB namespace layout upgrade failed and was rolled back: ${err instanceof Error ? err.message : String(err)}`;
                  logger?.error?.(upgradeWarning, { dbPath });
                }
              }
            } finally {
              await conn.close();
            }
          }
          const schemaMismatch = dbSchemaVersion !== DB_LAYOUT_VERSION;
          const warning = schemaMismatch
            ? `DB schema version mismatch: db=${dbSchemaVersion ?? 'missing'}, expected=${DB_LAYOUT_VERSION}${upgradeWarning ? ` (${upgradeWarning})` : ''}`
            : undefined;
          if (warning) {
            logger?.warn?.(warning, { dbPath, dbSchemaVersion: dbSchemaVersion ?? null, expectedSchemaVersion: DB_LAYOUT_VERSION });
          }

          currentStatus = {
            state: 'open',
            path: dbPath,
            expectedSchemaVersion: DB_LAYOUT_VERSION,
            migrationNeeded: schemaMismatch,
            readOnly: schemaMismatch,
            schemaVersion: dbSchemaVersion,
            warning,
            ...(engineInfo ? { engine: engineInfo } : {}),
          };
          generation += 1; // Req 5.1
          readOnlyLifetime.abort();
          readOnlyLifetime = new AbortController();
          logger?.info?.('DB open completed', { dbPath });
          return currentStatus;
        } catch (err) {
          // Release what the failed open already holds.
          const failed = database;
          database = null;
          engine = null;
          currentPath = null;
          engineInfo = null;
          if (failed) {
            try { await failed.close(); } catch { /* the open's own error is the one to report */ }
          }
          // Nothing was opened or changed: the caller has to use another process.
          if (GraphEngineProcessSwitchError.is(err)) {
            currentStatus = { state: 'closed' };
            logger?.warn?.('DB open needs another process', { dbPath, error: err.message });
            throw err;
          }
          const message = err instanceof Error ? err.message : String(err);
          currentStatus = { state: 'error', path: dbPath, error: message };
          logger?.error?.('DB open failed', { dbPath, error: message });
          return currentStatus;
        }
      });
    },

    async close(): Promise<void> {
      // Native read cancellation must happen before waiting for their shared
      // lock. Keep the handle alive until every interrupted operation settles.
      readOnlyLifetime.abort();
      // Free the native handle under the exclusive lock, so nothing — read,
      // write, CHECKPOINT or open transaction — can be mid-statement against it.
      // Waiting for "no operation looks in flight" and then freeing outside the
      // lock is not sufficient: a queued waiter is granted in the gap, and the
      // wait itself can never succeed under continuous read load (a fresh read
      // is granted as soon as it arrives, so the reader count need never reach
      // zero).
      const release = await lock.tryAcquireWrite(closeLockTimeoutMs);
      const db = database;
      const closingPath = currentPath;

      if (release === null) {
        // Something is still executing against the handle. Calling db.close()
        // now is precisely the use-after-free that faults the worker with
        // 0xC0000005, so hand the free-ing off to scheduleDeferredClose, which
        // performs it once the straggler releases.
        //
        // The module still ends up logically closed here, and the generation bump
        // below fails every later caller fast, so the outgoing handle is already
        // unreachable from this module. Reopening the SAME path may report a lock
        // error until the deferred close lands (workspace-service retries that
        // case); a different path is unaffected.
        logger?.warn?.(
          'DB close could not obtain exclusive access within the timeout; deferring the native close rather than freeing the handle under an in-flight statement',
          { dbPath: closingPath, timeoutMs: closeLockTimeoutMs, ...lock.stats() },
        );
        database = null;
        engine = null;
        engineInfo = null;
        currentPath = null;
        currentStatus = { state: 'closed' };
        generation += 1; // Req 5.2 — must precede reset() so nothing newly
        lock.reset();    // granted can reach the outgoing handle
        // After reset(), so the deferred close waits on the holders it discarded.
        if (db) scheduleDeferredClose(db, closingPath);
        return;
      }

      database = null;
      engine = null;
      engineInfo = null;
      currentPath = null;

      logger?.info?.('DB close started', { dbPath: closingPath });

      try {
        if (db) {
          await db.close();
        }
      } finally {
        currentStatus = { state: 'closed' };
        generation += 1; // Req 5.2
        // Lock state must never survive a generation boundary: the handle is
        // gone and every queued operation now fails fast with
        // DbGenerationChangedError. Without this, a transaction left open across
        // a close (Req 5.5) would hold the write lock and block the next open().
        // reset() before release() so the next waiter is granted in the new
        // epoch; release() is then a no-op on the superseded epoch.
        lock.reset();
        release();
        logger?.info?.('DB close completed', { dbPath: closingPath });
      }
    },

    getStatus(): DbStatus {
      return currentStatus;
    },

    getGeneration(): number {
      return generation;
    },

    getReadOnlyLifecycle() {
      return { generation, signal: readOnlyLifetime.signal };
    },

    getConnection(): Connection {
      // Capture the generation at hand-out. A `null` handle means a concurrent
      // close() already superseded this database, so fail fast (Req 5.5). Callers
      // that hold a Connection across a close will additionally see the runQuery /
      // transaction re-checks throw DbGenerationChangedError.
      if (!database) {
        // Same error type in every no-handle case, because every caller that
        // treats a superseded operation as benign must keep doing so. Only the
        // wording differs: a module that was never opened, or whose open()
        // failed, is not a "generation change", and reporting it as one hides
        // the recorded open error from whoever has to diagnose it.
        throw new DbGenerationChangedError(
          generation,
          generation,
          currentStatus.state === 'error'
            ? `Database is not open — open() failed: ${currentStatus.error}`
            : generation === 0
              ? 'Database is not open — open() was never called'
              : undefined,
        );
      }
      return new engine!.Connection(database);
    },

    async runQuery(
      statement: string,
      params?: Record<string, unknown>
    ): Promise<Record<string, unknown>[]> {
      const captured = generation; // Req 5.3
      assertNoSessionStateStatement(statement);
      const isWrite = isWriteStatement(statement);
      if (currentStatus.readOnly && isWrite) {
        throw new Error(currentStatus.warning ?? 'Database is read-only until schema migration is completed');
      }

      // Mutating statements (including CHECKPOINT) are exclusive; reads share.
      // The generation is captured BEFORE queueing, so an operation that waited
      // behind a close() fails fast with DbGenerationChangedError (Req 5.4).
      const run = async (): Promise<Record<string, unknown>[]> => {
        assertGeneration(captured); // before acquiring the connection (Req 5.4)
        const conn = this.getConnection();
        const startedAt = Date.now();
        let result: GraphQueryResult | undefined;
        try {
          const raw = params && Object.keys(params).length > 0
            ? await conn.execute(await conn.prepare(statement), params)
            : await conn.query(statement);
          result = Array.isArray(raw) ? raw[0] : raw;
          const rows = await readQueryRows(result);
          assertGeneration(captured);
          return rows;
        } catch (error) {
          // If a concurrent open/close bumped the generation mid-flight, any native
          // error is noise — surface the benign DbGenerationChangedError instead.
          if (captured !== generation) {
            throw new DbGenerationChangedError(captured, generation);
          }
          logger?.error?.('DB query failed', {
            durationMs: Date.now() - startedAt,
            hasParams: Boolean(params && Object.keys(params).length > 0),
            error: error instanceof Error ? error.message : String(error),
          });
          throw error;
        } finally {
          // Best-effort cleanup: tolerate throws when the handle is already gone.
          try {
            if (result && typeof result.close === 'function') {
              await result.close();
            }
          } catch {
            /* handle superseded — ignore */
          }
          try {
            await conn.close();
          } catch {
            /* handle superseded — ignore */
          }
        }
      };

      // The semaphore is taken INSIDE the lock, never around it: a read holding
      // a slot while queued for the lock would let a pending write (which needs
      // every reader to drain) wait on readers that are themselves waiting on
      // the write. Acquiring the slot only once the read lock is held keeps the
      // two orderings independent and the whole thing deadlock-free.
      return isWrite ? lock.write(run) : lock.read(() => readSlots.run(run));
    },

    async runReadOnly<T>(fn: (conn: Connection, context: DbReadOnlyContext) => Promise<T>): Promise<T> {
      const captured = generation;
      const signal = readOnlyLifetime.signal;
      return lock.read(() => readSlots.run(async () => {
        assertGeneration(captured);
        if (signal.aborted) throw new DbGenerationChangedError(captured, generation, 'Read-only database lifetime ended');
        if (!database || !engine) throw new DbGenerationChangedError(captured, generation);
        const conn = new engine.Connection(database);
        try {
          const value = await fn(conn, { engine: engineInfo, generation: captured, signal });
          assertGeneration(captured);
          return value;
        } catch (error) {
          if (captured !== generation) throw new DbGenerationChangedError(captured, generation);
          throw error;
        } finally {
          try { await conn.close(); } catch { /* handle superseded — ignore */ }
        }
      }));
    },

    async checkpoint(): Promise<void> {
      if (currentStatus.readOnly) {
        throw new Error(currentStatus.warning ?? 'Database is read-only until schema migration is completed');
      }
      const captured = generation;
      // Exclusive. CHECKPOINT commits implicitly and reclaims WAL pages; running
      // it while another connection has a query in flight is what faulted the
      // worker with 0xC0000005.
      return lock.write(async () => {
        assertGeneration(captured);
        const conn = this.getConnection();
        logger?.info?.('DB checkpoint started');
        try {
          const raw = await conn.query('CHECKPOINT');
          const result = Array.isArray(raw) ? raw[0] : raw;
          result.close();
        } finally {
          await conn.close();
          logger?.info?.('DB checkpoint completed');
        }
      });
    },

    async runExclusive<T>(fn: (scope: DbExclusiveScope) => Promise<T>): Promise<T> {
      if (currentStatus.readOnly) {
        throw new Error(currentStatus.warning ?? 'Database is read-only until schema migration is completed');
      }
      const scopeGeneration = generation;
      const release = await lock.acquireWrite();
      let conn: Connection;
      try {
        assertGeneration(scopeGeneration);
        conn = this.getConnection();
      } catch (error) {
        release();
        throw error;
      }
      const run = async (statement: string, params?: Record<string, unknown>): Promise<Record<string, unknown>[]> => {
        assertNoSessionStateStatement(statement);
        assertGeneration(scopeGeneration);
        let result: { getAll(): Promise<GraphRow[]>; close?: () => Promise<void> | void } | null = null;
        try {
          if (params && Object.keys(params).length > 0) {
            const prepared = await conn.prepare(statement);
            const raw = await conn.execute(prepared, params);
            result = Array.isArray(raw) ? raw[0] : raw;
          } else {
            const raw = await conn.query(statement);
            result = Array.isArray(raw) ? raw[0] : raw;
          }
          const rows = await result!.getAll();
          assertGeneration(scopeGeneration);
          return rows;
        } catch (error) {
          if (scopeGeneration !== generation) throw new DbGenerationChangedError(scopeGeneration, generation);
          throw error;
        } finally {
          try {
            if (result && typeof result.close === 'function') await result.close();
          } catch { /* handle superseded — ignore */ }
        }
      };
      try {
        return await fn({
          runQuery: run,
          async checkpoint() { await run('CHECKPOINT'); },
        });
      } finally {
        try { await conn.close(); } catch { /* handle superseded — ignore */ }
        release();
      }
    },

    async beginTransaction(): Promise<DbTransaction> {
      if (currentStatus.readOnly) {
        throw new Error(currentStatus.warning ?? 'Database is read-only until schema migration is completed');
      }
      const txnGeneration = generation; // captured at begin (Req 5.5)
      // The write lock is held for the whole transaction, so no read, write,
      // CHECKPOINT or close can interleave with it. Statements inside the
      // transaction use DbTransaction.runQuery, which reuses this connection and
      // does NOT re-acquire the lock (the lock is not re-entrant).
      const release = await lock.acquireWrite({ isTransaction: true });
      let conn!: Connection;
      try {
        assertGeneration(txnGeneration);
        conn = this.getConnection();
        const beginRaw = await conn.query('BEGIN TRANSACTION');
        const beginResult = Array.isArray(beginRaw) ? beginRaw[0] : beginRaw;
        beginResult.close();
      } catch (error) {
        release(); // never leave the lock held when BEGIN never took effect
        throw error;
      }
      // A close() that bumps the generation mid-transaction turns the next
      // runQuery/commit into a benign DbGenerationChangedError rather than a
      // native fault (Req 5.5).
      const guard = (): void => {
        if (txnGeneration !== generation) {
          throw new DbGenerationChangedError(txnGeneration, generation);
        }
      };
      return {
        async runQuery(statement: string, params?: Record<string, unknown>): Promise<Record<string, unknown>[]> {
          assertNoSessionStateStatement(statement);
          guard();
          let result: { getAll(): Promise<GraphRow[]>; close?: () => Promise<void> | void } | null = null;
          try {
            if (params && Object.keys(params).length > 0) {
              const stmt = await conn.prepare(statement);
              const raw = await conn.execute(stmt, params);
              const queryResult = Array.isArray(raw) ? raw[0] : raw;
              result = queryResult;
              return await queryResult.getAll();
            } else {
              const raw = await conn.query(statement);
              const queryResult = Array.isArray(raw) ? raw[0] : raw;
              result = queryResult;
              return await queryResult.getAll();
            }
          } finally {
            if (result && typeof result.close === 'function') {
              await result.close();
            }
          }
        },
        async commit(): Promise<void> {
          try {
            guard();
            try {
              const raw = await conn.query('COMMIT');
              const result = Array.isArray(raw) ? raw[0] : raw;
              result.close();
            } finally {
              await conn.close();
            }
          } finally {
            // Release even when guard()/COMMIT throws: the caller's catch block
            // then runs rollback(), whose release() call is a no-op.
            release();
          }
        },
        async rollback(): Promise<void> {
          // Best-effort ROLLBACK: tolerate a handle that is already gone (Req 5.5).
          try {
            const raw = await conn.query('ROLLBACK');
            const result = Array.isArray(raw) ? raw[0] : raw;
            result.close();
          } catch {
            /* handle superseded — ignore */
          } finally {
            try {
              await conn.close();
            } catch {
              /* handle superseded — ignore */
            }
            release();
          }
        },
      };
    },
  };
}
