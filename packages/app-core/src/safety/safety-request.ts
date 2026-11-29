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
import { SafetyInputError } from './safety-input-error.js';
import { isSafetyChannel, validateSafetyPayload } from '@riacore/app-contracts';
import type { ServiceDependencies } from '../dispatch/types.js';
import { createCommandDispatcher } from '../dispatch/command-dispatcher.js';
import { createInstanceService } from '../namespaces/instance-service.js';
import { createSafetyCommands } from './safety-commands.js';
import { createPersistorService } from '../persistor/persistor.js';
import { beginAtomicPublication, recoverAtomicPublication } from '../persistor/atomic-publication.js';
import { verifySafetySnapshot } from '../persistor/verify-safety-snapshot.js';
import { assertNoSnapshotDrift, clearBaseline, stampBaseline } from '../workspace/snapshot-baseline.js';
import { readSafetyRequestReceipt, requestDigest, requestKey } from './request-receipts.js';
import type { IDbModule } from '../db/db-module.js';
import { REVISION_OWNER, dbModuleOwner } from '../db/exclusive-scope.js';

export interface SafetyOperation { id?: string; channel: string; payload?: Record<string, unknown> }
export interface SafetyOperationResult { index: number; id?: string; channel: string; result: unknown }
export interface SafetyRequestResult {
  schemaVersion: 1;
  ok: boolean;
  changesCommitted?: boolean;
  results?: SafetyOperationResult[];
  error?: { code: string; message: string; operationId?: string; index?: number };
  /** Problems after the commit point. They never change the saved outcome. */
  warnings?: { code: string; message: string }[];
}
// All current safety graph handlers use only dbModule, instanceService and
// safetyCommands. Filesystem report exports are deliberately outside this scope.
export const atomicSafetyChannels: readonly string[] = [
  'safety.getMalfunctions',
  'safety.getMalfunction',
  'safety.createMalfunction',
  'safety.updateMalfunction',
  'safety.deleteMalfunction',
  'safety.attachOccursAt',
  'safety.detachOccursAt',
  'safety.moveOccursAt',
  'safety.addPropagation',
  'safety.removePropagation',
  'safety.getPropagations',
  'safety.getPropagationsForComponent',
  'safety.createRiskRating',
  'safety.getRiskRating',
  'safety.updateRiskRating',
  'safety.deleteRiskRating',
  'safety.createSafetyTask',
  'safety.linkSafetyTaskToFm',
  'safety.unlinkSafetyTaskFromFm',
  'safety.getSafetyTasks',
  'safety.getMalfunctionForTask',
  'safety.getMalfunctionForRiskRating',
  'safety.getMalfunctionForReviewItem',
  'safety.getAllSafetyTasks',
  'safety.updateSafetyTask',
  'safety.deleteSafetyTask',
  'safety.createFunctionalInsufficiency',
  'safety.linkFunctionalInsufficiencyToFm',
  'safety.unlinkFunctionalInsufficiencyFromFm',
  'safety.getFunctionalInsufficiencies',
  'safety.getAllFunctionalInsufficiencies',
  'safety.getMalfunctionsForFunctionalInsufficiency',
  'safety.updateFunctionalInsufficiency',
  'safety.deleteFunctionalInsufficiency',
  'safety.createTriggeringCondition',
  'safety.linkTriggeringConditionToFm',
  'safety.unlinkTriggeringConditionFromFm',
  'safety.getTriggeringConditions',
  'safety.getAllTriggeringConditions',
  'safety.getMalfunctionsForTriggeringCondition',
  'safety.updateTriggeringCondition',
  'safety.deleteTriggeringCondition',
  'safety.createRequirement',
  'safety.getRequirement',
  'safety.getRequirements',
  'safety.unlinkRequirementFromFm',
  'safety.updateRequirement',
  'safety.deleteRequirement',
  'safety.createSafetyNote',
  'safety.getSafetyNote',
  'safety.getSafetyNotes',
  'safety.updateSafetyNote',
  'safety.deleteSafetyNote',
  'safety.createReviewItem',
  'safety.getReviewItem',
  'safety.getReviewItems',
  'safety.getAllReviewItems',
  'safety.updateReviewItem',
  'safety.deleteReviewItem',
  'safety.getMalfunctionsForElement',
  'safety.getMalfunctionsForElements',
  'safety.getRequirementsForFm',
  'safety.getMalfunctionsForRequirement',
  'safety.linkRequirementToFm',
  'safety.linkDirectRequirementToFm',
  'safety.unlinkDirectRequirementFromFm',
  'safety.getDirectRequirementsForFm',
  'safety.listImportedRequirementSources',
  'safety.searchRequirementsAcrossNamespaces',
  'safety.getNotesForFm',
  'safety.createNoteForFm',
  'safety.getNotesForElement',
  'safety.createNoteForElement',
  'safety.getNoteParent',
  'safety.previewDeleteImpact',
  'safety.getInstance',
  'safety.getRelationships',
  'safety.getAggregatedRelationships',
  'safety.getInstanceByUuid',
  'safety.createTag',
  'safety.getTag',
  'safety.getAllTags',
  'safety.updateTag',
  'safety.deleteTag',
  'safety.linkTag',
  'safety.unlinkTag',
  'safety.getTagsForElement',
  'safety.getElementsForTag',
  'safety.linkTagCrossNs',
  'safety.unlinkTagCrossNs',
  'safety.getTagsForImportedElement',
  'safety.getSafetyData',
];
const supported = new Set(atomicSafetyChannels);

export function resolveSafetyRefs(value: unknown, captured: Map<string, unknown>): unknown {
  if (Array.isArray(value)) return value.map(item => resolveSafetyRefs(item, captured));
  if (!value || typeof value !== 'object') return value;
  const object = value as Record<string, unknown>;
  if (Object.hasOwn(object, '$ref')) {
    if (typeof object.$ref !== 'string' || !captured.has(object.$ref)) throw new Error(`Unknown or forward $ref: ${String(object.$ref)}`);
    if (object.path !== undefined && typeof object.path !== 'string') throw new Error('Reference path must be a string');
    let result = captured.get(object.$ref);
    for (const part of object.path ? (object.path as string).split('.') : []) {
      if (!result || typeof result !== 'object' || !Object.hasOwn(result, part)) throw new Error(`Missing reference path ${object.$ref}.${String(object.path)}`);
      result = (result as Record<string, unknown>)[part];
    }
    if (result === undefined || result === null) throw new Error(`Reference ${object.$ref} has no usable value`);
    return result;
  }
  return Object.fromEntries(Object.entries(object).map(([key, item]) => [key, resolveSafetyRefs(item, captured)]));
}
class InvalidOperation extends Error {
  constructor(readonly index: number, readonly operationId: string | undefined, message: string) {
    super(message);
  }
}

export function invalidSafetyRequest(error: unknown): SafetyRequestResult {
  return { schemaVersion: 1, ok: false, changesCommitted: false, error: {
    code: 'INVALID_REQUEST', message: error instanceof Error ? error.message : String(error),
    ...(error instanceof InvalidOperation ? { index: error.index, operationId: error.operationId } : {}),
  } };
}

export function validateSafetyOperations(operations: SafetyOperation[]): void {
  if (!Array.isArray(operations)) throw new Error('Batch must be an array of operations');
  const ids = new Set<string>();
  function refs(value: unknown) {
    if (!value || typeof value !== 'object') return;
    if (Array.isArray(value)) { value.forEach(refs); return; }
    const item = value as Record<string, unknown>;
    if (Object.hasOwn(item, '$ref')) {
      const extra = Object.keys(item).find(key => key !== '$ref' && key !== 'path');
      if (extra !== undefined) throw new Error(`Unknown reference field: ${extra}`);
      if (typeof item.$ref !== 'string' || !ids.has(item.$ref)) throw new Error(`Unknown or forward $ref: ${String(item.$ref)}`);
      if (item.path !== undefined && (typeof item.path !== 'string' || !item.path)) throw new Error('Reference path must be a nonempty string');
    } else Object.values(item).forEach(refs);
  }
  for (const [index, op] of operations.entries()) {
    try {
      if (!op || !isSafetyChannel(op.channel) || !supported.has(op.channel)) throw new Error(`Unsupported atomic safety channel: ${op?.channel}`);
      if (op.payload !== undefined && (!op.payload || typeof op.payload !== 'object' || Array.isArray(op.payload))) throw new Error('Operation payload must be an object');
      if (op.id !== undefined && (typeof op.id !== 'string' || !op.id.trim() || ids.has(op.id))) throw new Error(`Invalid or duplicate operation id: ${String(op.id)}`);
      const extra = Object.keys(op).find(key => !['id', 'channel', 'payload'].includes(key));
      if (extra !== undefined) throw new Error(`Unknown operation field: ${extra}`);
      validateSafetyPayload(op.channel, op.payload ?? {}, true);
      refs(op.payload);
      if (op.id) ids.add(op.id);
    } catch (error) {
      throw new InvalidOperation(index, op?.id, error instanceof Error ? error.message : String(error));
    }
  }
}

/** Existing receipts describe an already committed request, including requests from older versions. */
export function preflightSafetyRequest(workingDir: string, operations: SafetyOperation[], requestId?: string): SafetyRequestResult | undefined {
  if (requestId !== undefined) {
    const receipt = readSafetyRequestReceipt(workingDir, requestId);
    if (receipt) {
      if (receipt.digest !== requestDigest(operations)) throw new Error('Request ID was already used with different operations');
      return receipt.result;
    }
  }
  validateSafetyOperations(operations);
}

/** Caller owns readiness and final close. No auto-save is scheduled in this scope.
 * Errors discard tentative results: none of their created identities are durable. */
export async function runSafetyRequest(
  deps: ServiceDependencies, workingDir: string, operations: SafetyOperation[], options: { requestId?: string } = {},
): Promise<SafetyRequestResult> {
  try {
    const replay = preflightSafetyRequest(workingDir, operations, options.requestId);
    if (replay) return replay;
  }
  catch (err) { return invalidSafetyRequest(err); }
  const dispatcher = createCommandDispatcher();
  const mutates = operations.some(op => !!dispatcher.getChannelMeta(op.channel)?.mutates);
  const results: SafetyOperationResult[] = [];
  const captured = new Map<string, unknown>();
  let storeLogger: ReturnType<ServiceDependencies['loggers']['workspace']> | undefined;
  let index = 0;
  let phase = 'execute';
  let committed = false;
  let published = false;
  let tx: Awaited<ReturnType<NonNullable<IDbModule['beginTransaction']>>> | undefined;
  let publication: ReturnType<typeof beginAtomicPublication> | undefined;
  try {
    await deps.workspaceService.whenLoadSettled();
    const status = await deps.workspaceService.getStatus();
    if (status.state !== 'open' || status.info.lifecycleAction === 'load_failed' || status.info.lifecycleAction === 'loading_from_ria_data') throw new Error('Workspace initialization has not completed successfully');
    if (mutates) {
      if (deps.autoSave) throw new Error('Atomic safety requests require a session with auto-save disabled');
      if (!deps.dbModule.beginTransaction) throw new Error('Database transaction support is required');
      assertNoSnapshotDrift(workingDir, undefined);
      publication = beginAtomicPublication(workingDir);
      tx = await deps.dbModule.beginTransaction();
    }
    // The transaction facade stands for its DB module (REVISION_OWNER): the
    // category link policy mode and the workspace revision are keyed by it.
    const db: IDbModule = tx
      ? { ...deps.dbModule, [REVISION_OWNER]: dbModuleOwner(deps.dbModule), runQuery: (query, params) => tx!.runQuery(query, params), beginTransaction: undefined, runExclusive: undefined } as IDbModule
      : deps.dbModule;
    const instances = createInstanceService(db);
    const scoped: ServiceDependencies = { ...deps, dbModule: db, autoSave: undefined, instanceService: instances,
      safetyCommands: createSafetyCommands(instances, db, { transactionBound: !!tx }) };
    for (; index < operations.length; index++) {
      const op = operations[index];
      const payload = resolveSafetyRefs(op.payload ?? {}, captured) as Record<string, unknown>;
      let result: unknown = await dispatcher.dispatch(op.channel as never, payload as never, scoped);
      // Create outputs retain node_id for in-session references, and expose the
      // durable UUID for subsequent processes. A create without identity fails.
      if (op.channel.startsWith('safety.create') && result && typeof result === 'object' && 'node_id' in result) {
        const created = await instances.getInstance(Number((result as { node_id: number }).node_id));
        if (!created.ok) throw new Error(created.error);
        const uuid = created.data.attributes.uuid;
        if (typeof uuid !== 'string' || !uuid) throw new Error('Created object has no UUID');
        result = { ...result, uuid };
      }
      if (op.id) captured.set(op.id, result);
      results.push({ index, id: op.id, channel: op.channel, result });
    }
    if (publication && tx) {
      phase = 'save';
      const logger = storeLogger = deps.loggers.workspace(workingDir);
      const stored = await createPersistorService(db, logger).store({ workingDir: publication.stagingDir });
      if (stored.skipped_types?.length) throw new Error('Snapshot export omitted records: ' + JSON.stringify(stored.skipped_types));
      phase = 'verify';
      await verifySafetySnapshot(publication.stagingDir, db);
      phase = 'publish';
      published = true; // Even the first rename may fail; journal recovery owns it.
      publication.publish();
      await tx.commit(); tx = undefined;
      publication.commit(options.requestId === undefined ? undefined : {
        version: 1, key: requestKey(options.requestId), digest: requestDigest(operations),
        result: { schemaVersion: 1, ok: true, changesCommitted: true, results },
      }); committed = true;
      // The outcome is settled: DB committed, snapshot published, receipt
      // journaled. Cleanup failures below must not reach the recovery path,
      // which would close the session and quarantine a consistent cache.
      const warnings: NonNullable<SafetyRequestResult['warnings']> = [];
      const settle = (code: string, step: () => void) => {
        try { step(); }
        catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          warnings.push({ code, message });
          logger.warn(`[safety-request] post-commit ${code}: ${message}`, { workingDir, requestId: options.requestId });
        }
      };
      settle('BASELINE_FAILED', () => stampBaseline(workingDir, undefined, { reason: 'store' }));
      settle('NOTIFY_FAILED', () => deps.workspaceService.notifyStoreCompleted());
      const committedPublication = publication;
      settle('CLEANUP_INCOMPLETE', () => {
        try { committedPublication.finish(); }
        catch (err) {
          throw new Error(`${err instanceof Error ? err.message : String(err)}; the changes are saved; the next workspace open completes the cleanup and may rebuild the graph cache from the snapshot`);
        }
      });
      if (warnings.length) return { schemaVersion: 1, ok: true, changesCommitted: true, results, warnings };
    }
    return { schemaVersion: 1, ok: true, changesCommitted: mutates, results };
  } catch (err) {
    let message = err instanceof Error ? err.message : String(err);
    let changesCommitted: boolean | undefined = committed ? true : false;
    try {
      if (tx) { await tx.rollback(); tx = undefined; }
      if (publication) {
        if (published) {
          await deps.workspaceService.close();
          const recovered = recoverAtomicPublication(workingDir, publication.token);
          if (recovered !== undefined) changesCommitted = recovered === 'committed';
        } else publication.abort();
      }
    } catch (recoveryError) {
      changesCommitted = committed ? true : undefined;
      message += `; recovery required: ${String(recoveryError instanceof Error ? recoveryError.message : recoveryError)}`;
    }
    const code = err instanceof SafetyInputError ? err.code : `${phase.toUpperCase()}_FAILED`;
    return { schemaVersion: 1, ok: false, changesCommitted, error: {
      code: changesCommitted === undefined ? 'OUTCOME_UNKNOWN' : code, message,
      ...(phase === 'execute' ? { index, operationId: operations[index]?.id } : {}),
    } };
  } finally {
    storeLogger?.close();
    if (publication) clearBaseline(publication.stagingDir);
  }
}
