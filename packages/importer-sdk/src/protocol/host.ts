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
 * The host side of `ria-importer/1`: drives one operation of one importer
 * process and enforces the protocol against it.
 *
 * The host trusts nothing the importer sends. It enforces:
 *
 * - frame limits before allocation (in the decoder) and per-direction
 *   sequence numbers (in the channel);
 * - the operation state machine: initialize → ready → request → exactly one
 *   terminal message; messages invalid for the operation or the state,
 *   duplicate terminal messages and late frames are protocol failures;
 * - batch credits, by frame count and bytes; a batch without credit is a
 *   protocol failure. Credit returns only after the consumer has consumed
 *   the batch;
 * - the effective-schema handshake: no batch before `schemaAccepted`, and
 *   after `schemaRejected` only `error` or `cancelled`;
 * - a budget for chatter (progress, log, diagnostic, heartbeat): beyond the
 *   budget messages are dropped and counted, and a sender that keeps flooding
 *   is a protocol failure;
 * - deadlines for initialization, cancellation and shutdown, and an optional
 *   heartbeat timeout.
 *
 * A failure resolves the operation's outcome with `needsKill: true`; the
 * caller owns the process and kills its tree (plan WP7). Every handler call
 * has settled before the outcome resolves, so the caller can clean up safely.
 */

import type {
  ConceptBatch,
  RelationshipBatch,
  ImportDiagnostic,
  ImportProgress,
} from '@riacore/app-contracts';
import { ProtocolChannel, ENVELOPE_OVERHEAD_BYTES, type ProtocolStreams } from './channel.js';
import {
  BATCH_TYPES,
  CHATTER_TYPES,
  DEFAULT_PROTOCOL_LIMITS,
  IMPORTER_PROTOCOL,
  OPERATION_MESSAGES,
  ProtocolError,
  TERMINAL_TYPES,
  parseImporterMessage,
  type ChangesBody,
  type Credits,
  type HostMessageBodies,
  type HostMessageType,
  type ImporterMessage,
  type InitializeBody,
  type LogBody,
  type OperationKind,
  type ProtocolLimits,
  type QueryBody,
  type RowsBody,
  type ViewModelBody,
} from './messages.js';

export interface HostLimits extends ProtocolLimits {
  /** Credits granted with `schemaAccepted` (or the first `credit` of a migrate). */
  initialCredits: Credits;
  /** `ready` must arrive within this time. */
  initDeadlineMs: number;
  /** After `cancel`, a terminal message must arrive within this time. */
  cancelGraceMs: number;
  /** After the terminal message, the importer must close its output within this time. */
  shutdownDeadlineMs: number;
  /** Fail when no frame arrives for this long; 0 disables the check. */
  heartbeatTimeoutMs: number;
  /** Chatter messages accepted in a burst, and refilled per second. */
  chatterBurst: number;
  chatterPerSecond: number;
  /** A sender that had this many chatter messages dropped is flooding. */
  maxDroppedChatter: number;
  /** Longer log messages are truncated. */
  maxLogMessageChars: number;
  /** Diagnostics retained in the outcome; the rest are counted. */
  maxDiagnostics: number;
  /** Queries awaiting a page at the same time. */
  maxPendingQueries: number;
}

export const DEFAULT_HOST_LIMITS: HostLimits = {
  ...DEFAULT_PROTOCOL_LIMITS,
  initialCredits: { batches: 4, bytes: 4 * DEFAULT_PROTOCOL_LIMITS.maxBatchBytes },
  initDeadlineMs: 30_000,
  cancelGraceMs: 10_000,
  shutdownDeadlineMs: 5_000,
  heartbeatTimeoutMs: 0,
  chatterBurst: 2_000,
  chatterPerSecond: 500,
  maxDroppedChatter: 100_000,
  maxLogMessageChars: 8_192,
  maxDiagnostics: 1_000,
  maxPendingQueries: 1,
};

/** What a consumer reports for one consumed batch. */
export interface BatchReceipt { written: number; dropped: number }

export type SchemaDecision = { schemaId: string } | { rejected: ImportDiagnostic[] };

export interface HostHandlers {
  /**
   * Settle the run's schema. Called with the importer's extension for a
   * `generated` run, and with `null` right after the request of a `fixed`
   * run. Throwing fails the operation as a host failure.
   */
  acceptSchema?(extension: Record<string, unknown> | null): Promise<SchemaDecision>;
  concepts?(batch: ConceptBatch): Promise<BatchReceipt>;
  relationships?(batch: RelationshipBatch): Promise<BatchReceipt>;
  changes?(body: ChangesBody): Promise<BatchReceipt>;
  /** Answer one page of a query; without a handler every query is refused. */
  query?(query: QueryBody): Promise<Omit<RowsBody, 'queryId'>>;
  progress?(progress: ImportProgress): void;
  log?(entry: LogBody): void;
  diagnostic?(diagnostic: ImportDiagnostic): void;
}

export type OperationRequestBody<K extends OperationKind> = HostMessageBodies[K];

export interface HostOperationParams<K extends OperationKind = OperationKind> {
  streams: ProtocolStreams;
  operationId: string;
  operation: K;
  /** `initialize` without the fields the host session fills in. */
  initialize: Omit<InitializeBody, 'protocols' | 'operation' | 'limits'>;
  request: OperationRequestBody<K>;
  limits?: Partial<HostLimits>;
  handlers?: HostHandlers;
  /** Aborting it cancels the operation. */
  signal?: AbortSignal;
}

export type FailureReason = 'protocol' | 'crash' | 'timeout' | 'host' | 'unsupported';

export type OperationOutcome =
  | { status: 'result'; value: unknown }
  | { status: 'viewModel'; value: ViewModelBody }
  | { status: 'error'; message: string; code?: string }
  | { status: 'cancelled'; reason?: string }
  | { status: 'failed'; reason: FailureReason; message: string };

export type OperationReport = OperationOutcome & {
  /** Diagnostics the importer sent (bounded), plus those of an `error`. */
  diagnostics: ImportDiagnostic[];
  diagnosticsDropped: number;
  chatterDropped: number;
  /** The process must be killed: it violated the protocol or missed a deadline. */
  needsKill: boolean;
  /** The accepted schema ID of a run. */
  schemaId?: string;
  /** The operations the importer listed in `ready`, when it got that far. */
  operations?: OperationKind[];
  /** Batch frames consumed, and the items their consumers reported. */
  batches: { frames: number; written: number; dropped: number };
};

type Phase = 'awaiting-ready' | 'running' | 'terminal' | 'closed';

let operationCounter = 0;

/** Run one operation against an importer and report how it ended; never rejects. */
export function runImporterOperation<K extends OperationKind>(params: HostOperationParams<K>): Promise<OperationReport> {
  const limits: HostLimits = { ...DEFAULT_HOST_LIMITS, ...params.limits };
  if (limits.initialCredits.bytes < limits.maxBatchBytes) {
    limits.initialCredits = { ...limits.initialCredits, bytes: limits.maxBatchBytes };
  }
  if (limits.maxBatchBytes > limits.maxFrameBytes) limits.maxBatchBytes = limits.maxFrameBytes;
  if (limits.maxBatchBytes <= ENVELOPE_OVERHEAD_BYTES) {
    throw new RangeError(`maxBatchBytes must exceed the envelope overhead of ${ENVELOPE_OVERHEAD_BYTES} bytes`);
  }
  const handlers = params.handlers ?? {};
  const op = params.operation;
  const requestId = `${op}-${++operationCounter}`;

  return new Promise<OperationReport>((resolveReport) => {
    let phase: Phase = 'awaiting-ready';
    let outcome: OperationOutcome | null = null;
    let needsKill = false;
    let schemaState: 'none' | 'pending' | 'accepted' | 'rejected' = 'none';
    let schemaId: string | undefined;
    const available: Credits = { batches: 0, bytes: 0 };
    const diagnostics: ImportDiagnostic[] = [];
    let diagnosticsDropped = 0;
    let chatterDropped = 0;
    let tokens = limits.chatterBurst;
    let lastRefill = Date.now();
    let pendingQueries = 0;
    let cancelSent = false;
    const batches = { frames: 0, written: 0, dropped: 0 };
    const timers = new Set<ReturnType<typeof setTimeout>>();
    let heartbeatTimer: ReturnType<typeof setTimeout> | null = null;
    /** Counts received messages, so an expired heartbeat can tell whether one arrived meanwhile. */
    let messagesSeen = 0;
    let readyOperations: OperationKind[] | undefined;
    /** Handler work runs strictly in message order. */
    let work: Promise<void> = Promise.resolve();
    let resolved = false;
    /** A consumer failed; cancel was sent and the host failure is the outcome. */
    let hostFailed = false;

    const allowed = OPERATION_MESSAGES[op];
    const schemaMode = op === 'run' ? (params.request as HostMessageBodies['run']).schema : null;

    const channel = new ProtocolChannel<ImporterMessage, HostMessageType>(
      params.streams,
      () => params.operationId,
      parseImporterMessage,
      () => limits.maxFrameBytes,
      {
        message: (m, bytes) => {
          try { onMessage(m, bytes); } catch (err) { fail(err instanceof ProtocolError ? 'protocol' : 'host', err); }
        },
        failure: (err) => fail('protocol', err),
        end: (partial) => {
          if (phase === 'terminal') { settle(); return; }
          if (phase === 'closed') return;
          fail('crash', new Error(partial
            ? 'the importer closed its output in the middle of a frame'
            : 'the importer closed its output without a terminal message'));
        },
      },
      limits.maxFrameBytes,
    );

    function timer(ms: number, onExpire: () => void): ReturnType<typeof setTimeout> {
      const t = setTimeout(() => { timers.delete(t); onExpire(); }, ms);
      timers.add(t);
      return t;
    }

    function resetHeartbeat(): void {
      if (limits.heartbeatTimeoutMs <= 0 || phase === 'terminal' || phase === 'closed') return;
      if (heartbeatTimer) { clearTimeout(heartbeatTimer); timers.delete(heartbeatTimer); }
      heartbeatTimer = timer(limits.heartbeatTimeoutMs, () => {
        // A host whose own event loop was blocked longer than the timeout runs
        // this timer before it reads the frames that arrived meanwhile. Let the
        // poll phase read them first; a message resets the heartbeat.
        const seen = messagesSeen;
        setImmediate(() => {
          if (messagesSeen !== seen || phase === 'terminal' || phase === 'closed') return;
          fail('timeout', new Error(`no message from the importer for ${limits.heartbeatTimeoutMs} ms`));
        });
      });
    }

    function send<T extends HostMessageType>(type: T, body: HostMessageBodies[T]): void {
      if (phase === 'closed') return;
      try { channel.send(type, body, requestId); } catch { /* the importer went away; the end event reports it */ }
    }

    /** Record a failure; the outcome resolves once queued handler work settled. */
    function fail(reason: FailureReason, err: unknown): void {
      if (phase === 'closed') return;
      const message = err instanceof Error ? err.message : String(err);
      // A failure after a terminal message (a late frame) replaces the outcome.
      outcome = { status: 'failed', reason, message };
      needsKill = reason !== 'unsupported' || needsKill;
      phase = 'closed';
      channel.close();
      void work.then(finishReport, finishReport);
    }

    function finishReport(): void {
      if (resolved) return;
      resolved = true;
      for (const t of timers) clearTimeout(t);
      timers.clear();
      params.signal?.removeEventListener('abort', onAbort);
      resolveReport({
        ...(outcome ?? { status: 'failed', reason: 'crash', message: 'the operation ended without an outcome' }),
        diagnostics,
        diagnosticsDropped,
        chatterDropped,
        needsKill,
        ...(schemaId ? { schemaId } : {}),
        ...(readyOperations ? { operations: readyOperations } : {}),
        batches,
      });
    }

    /** Terminal received and the importer closed its output. */
    function settle(): void {
      if (phase === 'closed') return;
      phase = 'closed';
      channel.close();
      void work.then(finishReport, finishReport);
    }

    function enqueue(task: () => Promise<void> | void): void {
      work = work.then(async () => {
        if (phase === 'closed' && outcome?.status === 'failed') return;
        try {
          await task();
        } catch (err) {
          // A consumer failed (for example a database write): stop the importer.
          if (phase !== 'closed') {
            hostFailure(err);
          }
        }
      });
    }

    function hostFailure(err: unknown): void {
      const message = err instanceof Error ? err.message : String(err);
      if (phase === 'terminal') {
        outcome = { status: 'failed', reason: 'host', message };
        return;
      }
      // Ask the importer to stop; the failure stands whatever it answers.
      requestCancel(`host failure: ${message}`);
      outcome = { status: 'failed', reason: 'host', message };
      hostFailed = true;
    }

    function requestCancel(reason: string): void {
      if (cancelSent || phase === 'closed' || phase === 'terminal') return;
      cancelSent = true;
      if (phase === 'awaiting-ready') {
        outcome = { status: 'cancelled', reason };
        // Nothing runs yet: stop without waiting for the importer.
        phase = 'closed';
        needsKill = true;
        channel.close();
        void work.then(finishReport, finishReport);
        return;
      }
      send('cancel', { reason });
      timer(limits.cancelGraceMs, () => {
        if (phase === 'running') {
          const keep = hostFailed ? outcome : null;
          fail('timeout', new Error(`the importer did not stop within ${limits.cancelGraceMs} ms of cancel`));
          if (keep) outcome = keep;
        }
      });
    }

    function onAbort(): void {
      requestCancel(typeof params.signal?.reason === 'string' ? params.signal.reason : 'cancelled by the host');
    }

    function allowChatter(): boolean {
      const now = Date.now();
      tokens = Math.min(limits.chatterBurst, tokens + ((now - lastRefill) / 1000) * limits.chatterPerSecond);
      lastRefill = now;
      if (tokens >= 1) { tokens -= 1; return true; }
      chatterDropped += 1;
      if (chatterDropped > limits.maxDroppedChatter) {
        throw new ProtocolError(`message flooding: more than ${limits.maxDroppedChatter} chatter messages dropped`, 'flooding');
      }
      return false;
    }

    function onMessage(m: ImporterMessage, bytes: number): void {
      messagesSeen += 1;
      resetHeartbeat();
      if (phase === 'terminal') throw new ProtocolError(`late ${m.type} after the terminal message`, 'late-frame');
      if (phase === 'closed') return;

      if (phase === 'awaiting-ready') {
        if (m.type !== 'ready') throw new ProtocolError(`expected ready, received ${m.type}`, 'state');
        if (m.body.protocol !== IMPORTER_PROTOCOL) throw new ProtocolError(`the importer chose protocol ${m.body.protocol}`, 'version');
        phase = 'running';
        readyOperations = [...m.body.operations];
        if (!m.body.operations.includes(op)) {
          outcome = { status: 'failed', reason: 'unsupported', message: `the importer does not implement ${op}` };
          phase = 'closed';
          channel.close();
          void work.then(finishReport, finishReport);
          return;
        }
        send(op, params.request as HostMessageBodies[K]);
        if (cancelSent) send('cancel', { reason: 'cancelled by the host' });
        if (op === 'run' && schemaMode === 'fixed') {
          enqueue(async () => decideSchema(null));
        } else if (op === 'migrate') {
          grant(limits.initialCredits);
        }
        return;
      }

      // phase === 'running'
      const type = m.type;
      if (CHATTER_TYPES.has(type)) {
        if (!allowChatter()) return;
        enqueue(() => onChatter(m));
        return;
      }
      if (type === 'error' || type === 'cancelled' || (TERMINAL_TYPES.has(type) && allowed.has(type))) {
        if (type === 'result' && op === 'run') {
          if (schemaState === 'rejected') throw new ProtocolError('result after schemaRejected', 'state');
          if (schemaMode === 'generated' && schemaState !== 'accepted') {
            throw new ProtocolError('result before the generated metamodel was accepted', 'state');
          }
        }
        phase = 'terminal';
        if (heartbeatTimer) { clearTimeout(heartbeatTimer); timers.delete(heartbeatTimer); }
        enqueue(() => onTerminal(m));
        timer(limits.shutdownDeadlineMs, () => {
          if (phase === 'terminal') {
            // The outcome stands; the process did not exit and must be killed.
            needsKill = true;
            phase = 'closed';
            channel.close();
            void work.then(finishReport, finishReport);
          }
        });
        return;
      }
      if (!allowed.has(type)) throw new ProtocolError(`${type} is not valid in a ${op} operation`, 'state');
      if (hostFailed) return; // Cancel was sent; drop work until the terminal message.

      if (type === 'metamodelExtension') {
        if (schemaMode !== 'generated') throw new ProtocolError('metamodelExtension in a run with a fixed schema', 'state');
        if (schemaState !== 'none') throw new ProtocolError('a second metamodelExtension', 'state');
        schemaState = 'pending';
        enqueue(async () => decideSchema(m.body.schema));
        return;
      }

      if (BATCH_TYPES.has(type)) {
        if (op === 'run' && schemaState !== 'accepted') {
          throw new ProtocolError(`${type} before schemaAccepted`, 'state');
        }
        if (bytes > limits.maxBatchBytes) throw new ProtocolError(`${type} frame of ${bytes} bytes exceeds the batch limit`, 'batch-too-large');
        const items = type === 'changes' ? (m.body as ChangesBody).changes.length : (m.body as ConceptBatch).items.length;
        if (items > limits.maxBatchItems) throw new ProtocolError(`${type} with ${items} items exceeds the batch limit`, 'batch-too-large');
        if (available.batches < 1 || available.bytes < bytes) {
          throw new ProtocolError(`${type} without credit (${available.batches} batches, ${available.bytes} bytes left)`, 'credit');
        }
        available.batches -= 1;
        available.bytes -= bytes;
        const seq = m.seq;
        enqueue(async () => {
          const receipt = await consumeBatch(m);
          batches.frames += 1;
          batches.written += receipt.written;
          batches.dropped += receipt.dropped;
          grant({ batches: 1, bytes }, { seq, written: receipt.written, dropped: receipt.dropped });
        });
        return;
      }

      if (type === 'query') {
        if (pendingQueries >= limits.maxPendingQueries) throw new ProtocolError('too many pending queries', 'query-credit');
        pendingQueries += 1;
        const body = m.body as QueryBody;
        enqueue(async () => {
          let page: Omit<RowsBody, 'queryId'>;
          try {
            page = handlers.query
              ? await handlers.query(body)
              : { rows: [], pageToken: null, error: 'queries are not available to this operation' };
          } catch (err) {
            page = { rows: [], pageToken: null, error: err instanceof Error ? err.message : String(err) };
          }
          pendingQueries -= 1;
          send('rows', { queryId: body.queryId, ...page });
        });
        return;
      }

      throw new ProtocolError(`${type} is not valid in a ${op} operation`, 'state');
    }

    function grant(credits: Credits, ack?: { seq: number; written: number; dropped: number }): void {
      available.batches += credits.batches;
      available.bytes += credits.bytes;
      send('credit', { ...credits, ...(ack ? { ack } : {}) });
    }

    async function decideSchema(extension: Record<string, unknown> | null): Promise<void> {
      if (!handlers.acceptSchema) {
        if (extension !== null) {
          schemaState = 'rejected';
          send('schemaRejected', { diagnostics: [{ level: 'error', message: 'this host accepts no generated metamodel' }] });
          return;
        }
        schemaState = 'accepted';
        schemaId = 'fixed';
        available.batches += limits.initialCredits.batches;
        available.bytes += limits.initialCredits.bytes;
        send('schemaAccepted', { schemaId, credits: limits.initialCredits });
        return;
      }
      const decision = await handlers.acceptSchema(extension);
      if (phase !== 'running') return;
      if ('schemaId' in decision) {
        schemaState = 'accepted';
        schemaId = decision.schemaId;
        available.batches += limits.initialCredits.batches;
        available.bytes += limits.initialCredits.bytes;
        send('schemaAccepted', { schemaId: decision.schemaId, credits: limits.initialCredits });
      } else {
        if (extension === null) throw new Error('the host rejected the fixed schema');
        schemaState = 'rejected';
        for (const d of decision.rejected) keepDiagnostic(d);
        send('schemaRejected', { diagnostics: decision.rejected });
      }
    }

    async function consumeBatch(m: ImporterMessage): Promise<BatchReceipt> {
      switch (m.type) {
        case 'concepts':
          if (!handlers.concepts) return { written: 0, dropped: m.body.items.length };
          return handlers.concepts(m.body);
        case 'relationships':
          if (!handlers.relationships) return { written: 0, dropped: m.body.items.length };
          return handlers.relationships(m.body);
        case 'changes':
          if (!handlers.changes) return { written: 0, dropped: m.body.changes.length };
          return handlers.changes(m.body);
        default:
          return { written: 0, dropped: 0 };
      }
    }

    function keepDiagnostic(d: ImportDiagnostic): void {
      if (diagnostics.length < limits.maxDiagnostics) diagnostics.push(d);
      else diagnosticsDropped += 1;
    }

    function onChatter(m: ImporterMessage): void {
      switch (m.type) {
        case 'progress':
          handlers.progress?.(m.body);
          return;
        case 'log': {
          const entry = m.body.message.length > limits.maxLogMessageChars
            ? { ...m.body, message: `${m.body.message.slice(0, limits.maxLogMessageChars)}… [truncated]` }
            : m.body;
          handlers.log?.(entry);
          return;
        }
        case 'diagnostic':
          keepDiagnostic(m.body);
          handlers.diagnostic?.(m.body);
          return;
        default:
          return;
      }
    }

    function onTerminal(m: ImporterMessage): void {
      if (hostFailed) return; // The host failure stays the outcome.
      switch (m.type) {
        case 'result':
          outcome = { status: 'result', value: m.body.value };
          return;
        case 'viewModel':
          outcome = { status: 'viewModel', value: m.body };
          return;
        case 'error':
          for (const d of m.body.diagnostics ?? []) keepDiagnostic(d);
          outcome = { status: 'error', message: m.body.message, ...(m.body.code ? { code: m.body.code } : {}) };
          return;
        case 'cancelled':
          outcome = { status: 'cancelled', ...(m.body.reason ? { reason: m.body.reason } : {}) };
          return;
        default:
          return;
      }
    }

    // ── Start ──────────────────────────────────────────────────────────
    if (params.signal?.aborted) {
      outcome = { status: 'cancelled', reason: 'cancelled before start' };
      phase = 'closed';
      channel.close();
      finishReport();
      return;
    }
    params.signal?.addEventListener('abort', onAbort, { once: true });
    send('initialize', {
      ...params.initialize,
      protocols: [IMPORTER_PROTOCOL],
      operation: op,
      limits: {
        maxFrameBytes: limits.maxFrameBytes,
        maxBatchItems: limits.maxBatchItems,
        maxBatchBytes: limits.maxBatchBytes,
        heartbeatIntervalMs: limits.heartbeatIntervalMs,
      },
    });
    timer(limits.initDeadlineMs, () => {
      if (phase === 'awaiting-ready') fail('timeout', new Error(`no ready within ${limits.initDeadlineMs} ms`));
    });
    resetHeartbeat();
  });
}
