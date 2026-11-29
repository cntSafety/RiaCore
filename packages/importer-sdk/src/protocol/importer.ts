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
 * The importer side of `ria-importer/1`: `defineImporter` and the harness
 * that serves one operation of a definition over protocol streams.
 *
 * An importer implements plain async functions. The harness owns the
 * protocol: the handshake, sequence numbers, the operation state machine,
 * batch splitting to the announced limits, credits and acknowledgements,
 * cancellation, the effective-schema handshake and heartbeats. An importer
 * never sees a frame, and never receives a database handle or node ID.
 */

import type {
  ConceptBatch,
  RelationshipBatch,
  ImportDiagnostic,
  ImportProgress,
} from '@riacore/app-contracts';
import { ProtocolChannel, ENVELOPE_OVERHEAD_BYTES, type ProtocolStreams } from './channel.js';
import {
  IMPORTER_PROTOCOL,
  OPERATION_KINDS,
  ProtocolError,
  parseHostMessage,
  type HostMessage,
  type ImporterMessageType,
  type InitializeBody,
  type MigrateBody,
  type MigrationChange,
  type OperationKind,
  type OptionsBody,
  type ProtocolLimits,
  type RowsBody,
  type RunBody,
  type RunResultValue,
  type ViewBody,
  type ViewModelBody,
  type Credits,
} from './messages.js';

/**
 * The logging channel an importer may write to. Lines travel as `log`
 * messages to the host, which writes them to the workspace log; an importer
 * never writes to stdout. The host owns the log's lifecycle, so there is no
 * `close()`.
 */
export interface ImporterLogger {
  info(msg: string, ctx?: Record<string, unknown>): void;
  warn(msg: string, ctx?: Record<string, unknown>): void;
  error(msg: string, ctx?: Record<string, unknown>): void;
  debug(msg: string, ctx?: Record<string, unknown>): void;
}

/** What every operation receives. */
export interface OperationContext {
  readonly operationId: string;
  readonly importer: { id: string; version: string };
  /** The validated runtime configuration. */
  readonly config: Record<string, unknown>;
  /** Absolute workspace root, the anchor of every relative configuration path. */
  readonly workspaceRoot: string;
  /** Absolute source directory (`project_dir`), already resolved by the core; `''` when unset. */
  readonly projectDir: string;
  /** Absolute path of the YAML mirror; provenance and logging only. */
  readonly configPath: string;
  /** Every set `path` property, resolved to an absolute path by the core. */
  readonly resolvedPaths: Readonly<Record<string, string>>;
  /** A per-operation temporary directory, when the host provides one. */
  readonly tempDir?: string;
  /**
   * The parsed flat legacy YAML file the run was started from, if any. An
   * importer applies its former file defaults to it (see `InitializeBody`).
   */
  readonly legacyConfig?: Readonly<Record<string, unknown>>;
  /** Aborted when the host cancels the operation. */
  readonly signal: AbortSignal;
  readonly logger: ImporterLogger;
  progress(progress: ImportProgress): void;
  diagnostic(diagnostic: ImportDiagnostic): void;
}

/** What the host reported back for the batches it consumed. */
export interface WriteTotals {
  concepts: { sent: number; written: number; dropped: number };
  relationships: { sent: number; written: number; dropped: number };
  changes: { sent: number; written: number; dropped: number };
}

export interface RunContext extends OperationContext {
  /**
   * The metamodel version to write, from the host's `run` request; one of
   * the manifest's `metamodel.writes`. `undefined` when the host did not
   * say, in which case the importer writes its newest version.
   */
  readonly metamodelVersion?: number;
  /**
   * Send one concept batch. The harness splits it to the host's limits and
   * resolves once every part has been sent, waiting for credit as needed.
   */
  emitConcepts(batch: ConceptBatch): Promise<void>;
  emitRelationships(batch: RelationshipBatch): Promise<void>;
  /**
   * For `kind: generated` metamodels: send the generated schema and wait for
   * the host's decision. Must precede every batch. Rejects with a
   * `SchemaRejectedError` when the host refuses it.
   */
  declareMetamodelExtension(schema: Record<string, unknown>): Promise<{ schemaId: string }>;
  /** Wait until the host has consumed every sent batch; returns its totals. */
  drain(): Promise<WriteTotals>;
}

export interface QueryOptions { pageSize?: number }

export interface QueryingContext extends OperationContext {
  /** Run a read-only query through the host; yields one page of rows at a time. */
  query(cypher: string, params?: Record<string, unknown>, options?: QueryOptions): AsyncGenerator<Record<string, unknown>[]>;
}

export interface MigrateContext extends QueryingContext {
  readonly request: MigrateBody;
  emitChanges(changes: MigrationChange[]): Promise<void>;
  drain(): Promise<WriteTotals>;
}

export interface OptionsContext extends OperationContext { readonly request: OptionsBody }
export interface ViewContext extends QueryingContext { readonly request: ViewBody }

/** A run's return value; `diagnostics` are sent as `diagnostic` messages. */
export type RunReturn = RunResultValue & { diagnostics?: ImportDiagnostic[] };

export interface ImporterDefinition {
  preflight?(ctx: OperationContext): Promise<void> | void;
  run(ctx: RunContext): Promise<RunReturn>;
  options?(ctx: OptionsContext): Promise<unknown>;
  migrate?(ctx: MigrateContext): Promise<unknown>;
  view?(ctx: ViewContext): Promise<ViewModelBody>;
}

const DEFINITION_MARK = Symbol.for('riacore.importer.definition');

/** Declare an importer. The returned object is what a package's entry exports. */
export function defineImporter(definition: ImporterDefinition): ImporterDefinition {
  if (typeof definition?.run !== 'function') throw new TypeError('defineImporter: run must be a function');
  for (const op of ['preflight', 'options', 'migrate', 'view'] as const) {
    if (definition[op] !== undefined && typeof definition[op] !== 'function') {
      throw new TypeError(`defineImporter: ${op} must be a function when present`);
    }
  }
  Object.defineProperty(definition, DEFINITION_MARK, { value: true, enumerable: false });
  return definition;
}

export function isImporterDefinition(value: unknown): value is ImporterDefinition {
  return typeof value === 'object' && value !== null && (value as Record<symbol, unknown>)[DEFINITION_MARK] === true;
}

/** The operations a definition implements. */
export function definitionOperations(definition: ImporterDefinition): OperationKind[] {
  return OPERATION_KINDS.filter((op) => typeof definition[op] === 'function');
}

/** Thrown into an importer when the host cancelled the operation. */
export class CancelledError extends Error {
  constructor(readonly reason?: string) {
    super(reason ? `Cancelled: ${reason}` : 'Cancelled');
    this.name = 'CancelledError';
  }
}

/** Thrown into an importer when the host rejected its generated schema. */
export class SchemaRejectedError extends Error {
  constructor(readonly diagnostics: ImportDiagnostic[]) {
    super(`The host rejected the generated metamodel: ${diagnostics.map((d) => d.message).join('; ') || 'no reason given'}`);
    this.name = 'SchemaRejectedError';
  }
}

export interface ServeOptions {
  /** Largest frame the harness accepts from the host before `initialize` fixes the limits. */
  maxInitializeFrameBytes?: number;
}

type BatchKind = 'concepts' | 'relationships' | 'changes';

/**
 * Serve one operation of `definition` over `streams`. Resolves when the
 * operation ended and the output was closed; never rejects.
 */
export function serveImporter(
  definition: ImporterDefinition,
  streams: ProtocolStreams,
  options: ServeOptions = {},
): Promise<void> {
  return new Promise<void>((resolveServed) => {
    let operationId: string | null = null;
    let init: InitializeBody | null = null;
    let limits: ProtocolLimits | null = null;
    let state: 'awaiting-initialize' | 'awaiting-request' | 'running' | 'done' = 'awaiting-initialize';
    let requestId = '';
    let finished = false;

    const abort = new AbortController();
    const credits: Credits = { batches: 0, bytes: 0 };
    const creditWaiters: Array<() => void> = [];
    let schemaMode: RunBody['schema'] | null = null;
    let schemaState: 'none' | 'pending' | 'accepted' | 'rejected' = 'none';
    let schemaResolve: ((v: { schemaId: string }) => void) | null = null;
    let schemaReject: ((e: Error) => void) | null = null;
    const schemaAcceptedWaiters: Array<() => void> = [];
    let rejectedDiagnostics: ImportDiagnostic[] = [];

    const outstanding = new Map<number, BatchKind>();
    const totals: WriteTotals = {
      concepts: { sent: 0, written: 0, dropped: 0 },
      relationships: { sent: 0, written: 0, dropped: 0 },
      changes: { sent: 0, written: 0, dropped: 0 },
    };
    const drainWaiters: Array<() => void> = [];
    let emitChain: Promise<void> = Promise.resolve();

    const pendingRows = new Map<string, { resolve: (rows: RowsBody) => void; reject: (e: Error) => void }>();
    let queryCounter = 0;
    let heartbeat: ReturnType<typeof setInterval> | null = null;

    const channel = new ProtocolChannel<HostMessage, ImporterMessageType>(
      streams,
      () => operationId,
      (value, opId) => {
        // Learn the operation ID from an `initialize` envelope before its body
        // is validated, so an invalid initialize is answered with an `error`
        // instead of a silent close the host can only report as a crash.
        if (operationId === null && typeof value === 'object' && value !== null) {
          const v = value as Record<string, unknown>;
          if (v.type === 'initialize' && typeof v.operationId === 'string' && v.operationId.length > 0 && v.operationId.length <= 200) {
            operationId = v.operationId;
            if (typeof v.requestId === 'string' && v.requestId.length <= 200) requestId = v.requestId;
          }
        }
        const message = parseHostMessage(value, opId);
        // The first message fixes the operation ID.
        if (operationId === null) {
          if (message.type !== 'initialize') throw new ProtocolError(`expected initialize, received ${message.type}`, 'state');
          operationId = message.operationId;
        }
        return message;
      },
      () => limits?.maxFrameBytes ?? options.maxInitializeFrameBytes ?? 16 * 1024 * 1024,
      {
        message: (m) => {
          try { onMessage(m); } catch (err) { violation(err); }
        },
        failure: (err) => violation(err),
        end: () => {
          // The host went away: stop the importer and end quietly.
          if (!finished) {
            abort.abort('host closed the protocol stream');
            wakeAll();
            finish();
          }
        },
      },
      options.maxInitializeFrameBytes ?? 16 * 1024 * 1024,
    );

    function wakeAll(): void {
      for (const w of creditWaiters.splice(0)) w();
      for (const w of schemaAcceptedWaiters.splice(0)) w();
      for (const w of drainWaiters.splice(0)) w();
      for (const [, p] of pendingRows) p.reject(failureFor());
      pendingRows.clear();
      if (schemaReject && schemaState === 'pending') schemaReject(failureFor());
    }

    function failureFor(): Error {
      if (schemaState === 'rejected') return new SchemaRejectedError(rejectedDiagnostics);
      return new CancelledError(typeof abort.signal.reason === 'string' ? abort.signal.reason : undefined);
    }

    function finish(): void {
      if (finished) return;
      finished = true;
      state = 'done';
      if (heartbeat) clearInterval(heartbeat);
      channel.close();
      void channel.flush().then(() => resolveServed());
    }

    function trySend(type: ImporterMessageType, body: unknown): void {
      if (finished) return;
      try { channel.send(type, body, requestId); } catch { /* the stream is gone or the frame too large */ }
    }

    /** A host protocol failure: report it once and stop. */
    function violation(err: unknown): void {
      if (finished) return;
      const message = err instanceof Error ? err.message : String(err);
      if (operationId !== null) trySend('error', { message: `Protocol failure: ${message}`, code: 'protocol' });
      abort.abort(`protocol failure: ${message}`);
      wakeAll();
      finish();
    }

    function terminal(type: 'result' | 'error' | 'cancelled' | 'viewModel', body: unknown): void {
      if (finished) return;
      if (type !== 'error' && type !== 'cancelled') {
        try {
          channel.send(type, body, requestId);
        } catch (err) {
          trySend('error', { message: `Could not send the ${type}: ${err instanceof Error ? err.message : String(err)}` });
        }
      } else {
        trySend(type, body);
      }
      finish();
    }

    function onMessage(m: HostMessage): void {
      if (state === 'done') return;
      switch (state) {
        case 'awaiting-initialize': {
          if (m.type !== 'initialize') throw new ProtocolError(`expected initialize, received ${m.type}`, 'state');
          if (!m.body.protocols.includes(IMPORTER_PROTOCOL)) {
            throw new ProtocolError(`no common protocol; the host offers ${m.body.protocols.join(', ')}`, 'version');
          }
          init = m.body;
          limits = m.body.limits;
          requestId = m.requestId;
          state = 'awaiting-request';
          channel.send('ready', { protocol: IMPORTER_PROTOCOL, operations: definitionOperations(definition) }, requestId);
          if (limits.heartbeatIntervalMs > 0) {
            heartbeat = setInterval(() => trySend('heartbeat', {}), limits.heartbeatIntervalMs);
            heartbeat.unref?.();
          }
          return;
        }
        case 'awaiting-request': {
          if (m.type !== init!.operation) throw new ProtocolError(`expected the ${init!.operation} request, received ${m.type}`, 'state');
          requestId = m.requestId;
          state = 'running';
          start(m);
          return;
        }
        case 'running':
          onRunningMessage(m);
          return;
      }
    }

    function onRunningMessage(m: HostMessage): void {
      switch (m.type) {
        case 'cancel':
          if (!abort.signal.aborted) abort.abort(m.body.reason ?? 'cancelled by the host');
          wakeAll();
          return;
        case 'credit': {
          credits.batches += m.body.batches;
          credits.bytes += m.body.bytes;
          if (m.body.ack) {
            const kind = outstanding.get(m.body.ack.seq);
            if (!kind) throw new ProtocolError(`acknowledgement of unknown batch ${m.body.ack.seq}`, 'state');
            outstanding.delete(m.body.ack.seq);
            totals[kind].written += m.body.ack.written;
            totals[kind].dropped += m.body.ack.dropped;
            if (outstanding.size === 0) for (const w of drainWaiters.splice(0)) w();
          }
          for (const w of creditWaiters.splice(0)) w();
          return;
        }
        case 'schemaAccepted': {
          if (init!.operation !== 'run' || schemaState === 'accepted' || schemaState === 'rejected') {
            throw new ProtocolError('unexpected schemaAccepted', 'state');
          }
          if (schemaMode === 'generated' && schemaState !== 'pending') throw new ProtocolError('schemaAccepted before the extension', 'state');
          schemaState = 'accepted';
          credits.batches += m.body.credits.batches;
          credits.bytes += m.body.credits.bytes;
          schemaResolve?.({ schemaId: m.body.schemaId });
          for (const w of schemaAcceptedWaiters.splice(0)) w();
          for (const w of creditWaiters.splice(0)) w();
          return;
        }
        case 'schemaRejected': {
          if (init!.operation !== 'run' || schemaMode !== 'generated' || schemaState !== 'pending') {
            throw new ProtocolError('unexpected schemaRejected', 'state');
          }
          schemaState = 'rejected';
          rejectedDiagnostics = m.body.diagnostics;
          schemaReject?.(new SchemaRejectedError(rejectedDiagnostics));
          wakeAll();
          return;
        }
        case 'rows': {
          const waiter = pendingRows.get(m.body.queryId);
          if (!waiter) throw new ProtocolError(`rows for query ${m.body.queryId}, which has no pending page`, 'state');
          pendingRows.delete(m.body.queryId);
          waiter.resolve(m.body);
          return;
        }
        default:
          throw new ProtocolError(`${m.type} is not valid while an operation runs`, 'state');
      }
    }

    // ── Context ──────────────────────────────────────────────────────────

    const logger: ImporterLogger = {
      debug: (message, context) => trySend('log', { level: 'debug', message, ...(context ? { context } : {}) }),
      info: (message, context) => trySend('log', { level: 'info', message, ...(context ? { context } : {}) }),
      warn: (message, context) => trySend('log', { level: 'warn', message, ...(context ? { context } : {}) }),
      error: (message, context) => trySend('log', { level: 'error', message, ...(context ? { context } : {}) }),
    };

    function throwIfStopped(): void {
      if (abort.signal.aborted || schemaState === 'rejected' || finished) throw failureFor();
    }

    async function waitFor(condition: () => boolean, waiters: Array<() => void>): Promise<void> {
      while (!condition()) {
        throwIfStopped();
        await new Promise<void>((resolve) => waiters.push(resolve));
      }
      throwIfStopped();
    }

    /** Send `items` as batch frames of at most the announced items and bytes. */
    async function sendBatches(kind: BatchKind, items: unknown[], build: (part: unknown[]) => unknown): Promise<void> {
      const lim = limits!;
      const maxBody = Math.max(1, lim.maxBatchBytes - ENVELOPE_OVERHEAD_BYTES);
      const queue: unknown[][] = [];
      for (let i = 0; i < items.length; i += lim.maxBatchItems) queue.push(items.slice(i, i + lim.maxBatchItems));
      while (queue.length > 0) {
        const part = queue.shift()!;
        const json = JSON.stringify(build(part));
        const bytes = Buffer.byteLength(json, 'utf8');
        if (bytes > maxBody) {
          if (part.length === 1) {
            throw new Error(`One ${kind} item is ${bytes} bytes, more than the batch limit of ${lim.maxBatchBytes} bytes`);
          }
          const half = Math.ceil(part.length / 2);
          queue.unshift(part.slice(0, half), part.slice(half));
          continue;
        }
        const frameBound = bytes + ENVELOPE_OVERHEAD_BYTES;
        // frameBound <= maxBatchBytes, and the host grants at least that many byte credits.
        await waitFor(() => credits.batches >= 1 && credits.bytes >= frameBound, creditWaiters);
        const sent = channel.sendSerialized(kind, json, requestId);
        if (sent.bytes > credits.bytes) {
          // Cannot happen with a correct bound; fail loudly rather than overrun.
          throw new Error(`internal: frame of ${sent.bytes} bytes sent with ${credits.bytes} byte credits`);
        }
        credits.batches -= 1;
        credits.bytes -= sent.bytes;
        outstanding.set(sent.seq, kind);
        totals[kind].sent += part.length;
      }
    }

    /** Batches leave in call order even when an importer does not await each emit. */
    function enqueueEmit(task: () => Promise<void>): Promise<void> {
      const next = emitChain.then(task);
      emitChain = next.catch(() => {});
      return next;
    }

    async function ensureSchemaForBatches(): Promise<void> {
      if (schemaMode === 'generated' && schemaState === 'none') {
        throw new Error('declare the generated metamodel (declareMetamodelExtension) before sending batches');
      }
      await waitFor(() => schemaState === 'accepted', schemaAcceptedWaiters);
    }

    function drain(): Promise<WriteTotals> {
      return emitChain.then(async () => {
        await waitFor(() => outstanding.size === 0, drainWaiters);
        return structuredClone(totals);
      });
    }

    async function* query(cypher: string, params?: Record<string, unknown>, opts: QueryOptions = {}): AsyncGenerator<Record<string, unknown>[]> {
      queryCounter += 1;
      const queryId = `q${queryCounter}`;
      let pageToken: string | undefined;
      let first = true;
      for (;;) {
        throwIfStopped();
        const rows = await new Promise<RowsBody>((resolve, reject) => {
          pendingRows.set(queryId, { resolve, reject });
          const body = first
            ? { queryId, cypher, ...(params ? { params } : {}), ...(opts.pageSize ? { pageSize: opts.pageSize } : {}) }
            : { queryId, pageToken };
          try { channel.send('query', body, requestId); } catch (err) { pendingRows.delete(queryId); reject(err as Error); }
        });
        first = false;
        if (rows.error) throw new Error(`Query refused: ${rows.error}`);
        yield rows.rows;
        if (rows.pageToken === null) return;
        pageToken = rows.pageToken;
      }
    }

    function baseContext(): OperationContext {
      const i = init!;
      return {
        operationId: operationId!,
        importer: i.importer,
        config: i.config,
        workspaceRoot: i.workspaceRoot,
        projectDir: i.projectDir ?? '',
        configPath: i.configPath ?? '',
        resolvedPaths: Object.freeze({ ...i.resolvedPaths }),
        ...(i.tempDir ? { tempDir: i.tempDir } : {}),
        ...(i.legacyConfig ? { legacyConfig: i.legacyConfig } : {}),
        signal: abort.signal,
        logger,
        progress: (p) => trySend('progress', p),
        diagnostic: (d) => trySend('diagnostic', d),
      };
    }

    // ── Operations ───────────────────────────────────────────────────────

    function start(request: HostMessage): void {
      const op = init!.operation;
      const handler = definition[op];
      if (typeof handler !== 'function') {
        terminal('error', { message: `This importer does not implement ${op}`, code: 'unsupported' });
        return;
      }
      void runOperation(op, request).then(
        (outcome) => {
          if (finished) return;
          if (abort.signal.aborted) { terminal('cancelled', { reason: String(abort.signal.reason ?? '') }); return; }
          if (schemaState === 'rejected') {
            terminal('error', { message: new SchemaRejectedError(rejectedDiagnostics).message, code: 'schema-rejected', diagnostics: rejectedDiagnostics });
            return;
          }
          terminal(outcome.type, outcome.body);
        },
        (err: unknown) => {
          if (finished) return;
          if (abort.signal.aborted || err instanceof CancelledError) {
            terminal('cancelled', { reason: err instanceof Error ? err.message : String(err) });
            return;
          }
          const message = err instanceof Error ? err.message : String(err);
          if (err instanceof SchemaRejectedError) {
            terminal('error', { message, code: 'schema-rejected', diagnostics: err.diagnostics });
            return;
          }
          terminal('error', { message });
        },
      );
    }

    async function runOperation(op: OperationKind, request: HostMessage): Promise<{ type: 'result' | 'viewModel'; body: unknown }> {
      const base = baseContext();
      switch (op) {
        case 'preflight':
          await definition.preflight!(base);
          return { type: 'result', body: { value: null } };
        case 'options': {
          const value = await definition.options!({ ...base, request: request.body as OptionsBody });
          return { type: 'result', body: { value: value ?? null } };
        }
        case 'run': {
          schemaMode = (request.body as RunBody).schema;
          const ctx: RunContext = {
            ...base,
            metamodelVersion: (request.body as RunBody).metamodelVersion,
            emitConcepts: (batch) => enqueueEmit(async () => {
              await ensureSchemaForBatches();
              await sendBatches('concepts', batch.items, (part) => ({ concept: batch.concept, items: part }));
            }),
            emitRelationships: (batch) => enqueueEmit(async () => {
              await ensureSchemaForBatches();
              await sendBatches('relationships', batch.items, (part) => ({ relationship: batch.relationship, items: part }));
            }),
            declareMetamodelExtension: (schema) => {
              if (schemaMode !== 'generated') return Promise.reject(new Error('this run has a fixed schema; it cannot declare an extension'));
              if (schemaState !== 'none') return Promise.reject(new Error('the generated metamodel was already declared'));
              throwIfStopped();
              schemaState = 'pending';
              return new Promise<{ schemaId: string }>((resolve, reject) => {
                schemaResolve = resolve;
                schemaReject = reject;
                try { channel.send('metamodelExtension', { schema }, requestId); } catch (err) { reject(err as Error); }
              });
            },
            drain,
          };
          const returned = await definition.run(ctx);
          await emitChain;
          const { diagnostics, ...value } = returned ?? ({} as RunReturn);
          for (const d of diagnostics ?? []) trySend('diagnostic', d);
          return { type: 'result', body: { value } };
        }
        case 'migrate': {
          const ctx: MigrateContext = {
            ...base,
            request: request.body as MigrateBody,
            query,
            emitChanges: (changes) => enqueueEmit(() => sendBatches('changes', changes, (part) => ({ changes: part }))),
            drain,
          };
          const value = await definition.migrate!(ctx);
          await emitChain;
          return { type: 'result', body: { value: value ?? null } };
        }
        case 'view': {
          const model = await definition.view!({ ...base, request: request.body as ViewBody, query });
          return { type: 'viewModel', body: model };
        }
      }
    }
  });
}
