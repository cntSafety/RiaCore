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
 * Conformance kit for importer definitions (importer plug-in proposal §12,
 * plan WP6).
 *
 * The kit runs an importer against a fake host: the SDK's real host session
 * with tight limits, one batch of credit and a slow consumer. The importer is
 * either a definition, served in this process over an in-memory loopback, or
 * a target whose `runOperation` runs each operation elsewhere, for example
 * in an importer host process over its pipes (plan WP7). The host enforces the protocol, so any violation fails the
 * check that provoked it. The checks:
 *
 * - `run`: a run under tight credits ends with exactly one `result`, after a
 *   handshake, with every batch inside the limits; a generated metamodel is
 *   declared before any batch;
 * - `run-deterministic`: a second run sends the same batches;
 * - `cancel`: cancelling after the first batch ends the run with `cancelled`
 *   within the grace period;
 * - `schema-rejected` (generated metamodels): after a rejection the importer
 *   sends no batch and ends with `error` or `cancelled`;
 * - `preflight` (when implemented): ends with `result`;
 * - `unsupported-operation`: an operation the definition lacks is refused
 *   without a protocol failure.
 *
 * Frame-level robustness of the harness itself (fragments, coalesced frames,
 * over-limit lengths, invalid host messages) is covered by the SDK's own
 * tests; every definition shares that harness.
 */

import { createHash } from 'node:crypto';
import type { ConceptBatch, RelationshipBatch } from '@riacore/app-contracts';
import type { HostLimits, HostOperationParams, OperationReport, SchemaDecision } from '../protocol/host.js';
import { definitionOperations, type ImporterDefinition } from '../protocol/importer.js';
import { runInProcess } from '../protocol/loopback.js';
import type { InitializeBody, OperationKind, RunSchemaMode } from '../protocol/messages.js';

export interface ConformanceOptions {
  /** `initialize` content: configuration and resolved paths of a reference input. */
  initialize: Omit<InitializeBody, 'protocols' | 'operation' | 'limits'>;
  schema: RunSchemaMode;
  /** The reference input produces batches (default true). */
  expectBatches?: boolean;
  /** Items per batch frame the fake host allows (default 50). */
  maxBatchItems?: number;
  /** Per-operation time limit in ms (default 120 s). */
  timeoutMs?: number;
}

/** Runs one operation of the importer under test against the given host parameters. */
export type ConformanceOperationRunner = (params: Omit<HostOperationParams, 'streams'>) => Promise<OperationReport>;

/** An importer the kit reaches through a runner instead of a definition. */
export interface ConformanceTarget {
  runOperation: ConformanceOperationRunner;
  /** The operations it implements; defaults to those its first `ready` listed. */
  operations?: OperationKind[];
}

function isTarget(value: ImporterDefinition | ConformanceTarget): value is ConformanceTarget {
  return typeof (value as ConformanceTarget).runOperation === 'function';
}

export interface ConformanceCheck {
  name: string;
  passed: boolean;
  detail: string;
}

export interface ConformanceReport {
  passed: boolean;
  checks: ConformanceCheck[];
  /** Concept and relationship items received in the `run` check. */
  received: { concepts: number; relationships: number; conceptFrames: number; relationshipFrames: number };
}

interface Recorder {
  concepts: ConceptBatch[];
  relationships: RelationshipBatch[];
  order: string[];
  extension: Record<string, unknown> | null;
}

function newRecorder(): Recorder {
  return { concepts: [], relationships: [], order: [], extension: null };
}

const slow = (): Promise<void> => new Promise((r) => setImmediate(r));

export async function runConformanceKit(
  importer: ImporterDefinition | ConformanceTarget,
  options: ConformanceOptions,
): Promise<ConformanceReport> {
  const runOperation: ConformanceOperationRunner = isTarget(importer)
    ? importer.runOperation
    : (params) => runInProcess(importer, params);
  let operations: OperationKind[] | undefined = isTarget(importer) ? importer.operations : definitionOperations(importer);
  const checks: ConformanceCheck[] = [];
  const maxBatchItems = options.maxBatchItems ?? 50;
  const timeoutMs = options.timeoutMs ?? 120_000;
  const expectBatches = options.expectBatches ?? true;
  const limits: Partial<HostLimits> = {
    maxBatchItems,
    maxBatchBytes: 256 * 1024,
    maxFrameBytes: 1024 * 1024,
    initialCredits: { batches: 1, bytes: 256 * 1024 },
    initDeadlineMs: timeoutMs,
    cancelGraceMs: 10_000,
    shutdownDeadlineMs: 5_000,
  };
  let opCounter = 0;

  const operate = async (
    operation: OperationKind,
    request: Record<string, unknown>,
    rec: Recorder,
    accept: (ext: Record<string, unknown> | null) => SchemaDecision,
    abortOnFirstBatch = false,
  ): Promise<OperationReport> => {
    const controller = new AbortController();
    const watchdog = setTimeout(() => controller.abort('conformance timeout'), timeoutMs);
    try {
      return await runOperation({
        operationId: `conformance-${++opCounter}`,
        operation,
        initialize: options.initialize,
        request: request as never,
        limits,
        signal: controller.signal,
        handlers: {
          acceptSchema: async (ext) => { rec.extension = ext; rec.order.push('schema'); return accept(ext); },
          concepts: async (batch) => {
            rec.concepts.push(batch);
            rec.order.push('concepts');
            if (abortOnFirstBatch) controller.abort('conformance cancel');
            await slow();
            return { written: batch.items.length, dropped: 0 };
          },
          relationships: async (batch) => {
            rec.relationships.push(batch);
            rec.order.push('relationships');
            if (abortOnFirstBatch) controller.abort('conformance cancel');
            await slow();
            return { written: batch.items.length, dropped: 0 };
          },
        },
      });
    } finally {
      clearTimeout(watchdog);
    }
  };
  const accepted = (): SchemaDecision => ({ schemaId: 'conformance-schema' });
  const describe = (r: OperationReport): string =>
    r.status === 'failed' ? `failed (${r.reason}): ${r.message}`
      : r.status === 'error' ? `error: ${r.message}` : r.status;

  // ── run ────────────────────────────────────────────────────────────────
  const first = newRecorder();
  const run = await operate('run', { schema: options.schema }, first, accepted);
  operations ??= run.operations ?? ['run'];
  const problems: string[] = [];
  if (run.status !== 'result') problems.push(`ended with ${describe(run)}`);
  if (run.needsKill) problems.push('the host had to kill the importer');
  const conceptItems = first.concepts.reduce((n, b) => n + b.items.length, 0);
  const relationshipItems = first.relationships.reduce((n, b) => n + b.items.length, 0);
  if (expectBatches && conceptItems === 0) problems.push('the reference input produced no concept batch');
  for (const b of [...first.concepts, ...first.relationships]) {
    if (b.items.length > maxBatchItems) problems.push(`a batch of ${b.items.length} items exceeds ${maxBatchItems}`);
  }
  if (options.schema === 'generated') {
    if (!first.extension) problems.push('no metamodelExtension was declared');
    else if (first.order[0] !== 'schema') problems.push('a batch preceded the metamodelExtension');
  }
  const value = run.status === 'result' ? run.value as { stats?: Record<string, unknown> } : null;
  if (run.status === 'result' && (typeof value?.stats !== 'object' || value.stats === null)) problems.push('the result carries no stats');
  checks.push({
    name: 'run',
    passed: problems.length === 0,
    detail: problems.length === 0
      ? `result after ${first.concepts.length} concept and ${first.relationships.length} relationship frames (${conceptItems} + ${relationshipItems} items) under 1 batch of credit`
      : problems.join('; '),
  });

  // ── run-deterministic ────────────────────────────────────────────────────
  if (run.status === 'result') {
    const second = newRecorder();
    const again = await operate('run', { schema: options.schema }, second, accepted);
    const digest = (r: Recorder): string => createHash('sha256')
      .update(JSON.stringify([r.extension, r.concepts, r.relationships])).digest('hex');
    const same = again.status === 'result' && digest(first) === digest(second);
    checks.push({
      name: 'run-deterministic',
      passed: same,
      detail: same ? 'a second run sent identical batches' : `second run: ${describe(again)}; batches ${digest(first) === digest(second) ? 'equal' : 'differ'}`,
    });
  }

  // ── cancel ───────────────────────────────────────────────────────────────
  if (expectBatches) {
    const rec = newRecorder();
    const cancelled = await operate('run', { schema: options.schema }, rec, accepted, true);
    const ok = cancelled.status === 'cancelled' && !cancelled.needsKill;
    checks.push({
      name: 'cancel',
      passed: ok,
      detail: ok ? `cancelled after ${rec.order.filter((o) => o !== 'schema').length} frame(s)` : `ended with ${describe(cancelled)}${cancelled.needsKill ? ', needed a kill' : ''}`,
    });
  }

  // ── schema-rejected ──────────────────────────────────────────────────────
  if (options.schema === 'generated') {
    const rec = newRecorder();
    const rejected = await operate('run', { schema: 'generated' }, rec, () => ({
      rejected: [{ level: 'error', message: 'rejected by the conformance kit' }],
    }));
    const batches = rec.concepts.length + rec.relationships.length;
    const ok = (rejected.status === 'error' || rejected.status === 'cancelled') && batches === 0 && !rejected.needsKill;
    checks.push({
      name: 'schema-rejected',
      passed: ok,
      detail: ok ? `ended with ${rejected.status}, no batch sent` : `ended with ${describe(rejected)} after ${batches} batch(es)`,
    });
  }

  // ── preflight ────────────────────────────────────────────────────────────
  if (operations.includes('preflight')) {
    const pre = await operate('preflight', {}, newRecorder(), accepted);
    checks.push({ name: 'preflight', passed: pre.status === 'result', detail: describe(pre) });
  }

  // ── unsupported-operation ────────────────────────────────────────────────
  const implemented = operations;
  const missing = (['options', 'view', 'migrate', 'preflight'] as const).find((op) => !implemented.includes(op));
  if (missing) {
    const request = missing === 'options' ? { property: 'x' } : missing === 'view' ? { viewId: 'x' }
      : missing === 'migrate' ? { fromVersion: 1, toVersion: 2, step: 'x' } : {};
    const un = await operate(missing, request, newRecorder(), accepted);
    const ok = un.status === 'failed' && un.reason === 'unsupported' && !un.needsKill;
    checks.push({ name: 'unsupported-operation', passed: ok, detail: `${missing}: ${describe(un)}` });
  }

  return {
    passed: checks.every((c) => c.passed),
    checks,
    received: {
      concepts: conceptItems,
      relationships: relationshipItems,
      conceptFrames: first.concepts.length,
      relationshipFrames: first.relationships.length,
    },
  };
}
