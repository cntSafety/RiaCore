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
 * orchestration-service.ts — Coordinates the full import lifecycle.
 *
 * Resolves the importer, loads config, registers the metamodel, begins a
 * session, runs the importer's operations in importer host processes (plan
 * WP7), and completes or aborts the session. No importer code is loaded here.
 */

import * as path from 'node:path';
import type { Result, ImporterConfigEnvelope } from '@riacore/app-contracts';
import { seedDefaultViews } from '../views/view-service.js';
import type {
  RunImportParams,
  StoreResult,
  ImportRunSummary,
  ImportRunStatus,
  ImportProgress,
  ImportSession,
  BeginSessionParams,
} from '@riacore/app-contracts';
import {
  registeredMetamodelName,
  resolvePathProperties,
  resolveWorkspacePath,
  toWorkspaceRelative,
} from '@riacore/importer-sdk';
import type { HostOperationParams, LogBody, OperationReport, RunResultValue } from '@riacore/importer-sdk';
import { parse as parseYaml } from 'yaml';
import {
  isReservedNamespaceName,
  isReservedNamespaceRole,
  pathPropertyKeys,
  reservedNamespaceMessage,
  withPropertyDefaults,
} from '@riacore/app-contracts';
import * as fs from 'node:fs';
import {
  envelopeForInstalledImporter,
  readConfigYamlText,
  runtimeConfigFromEnvelope,
  bindingFromEntry,
} from './source-config.js';
import type { ImpactReport, CrossNsSnapshot, OrphanedEntry, OrphanedEntryWithContext, ListOrphanedEntriesParams } from '@riacore/app-contracts';
import type { IDbModule } from '../db/db-module.js';
import { computeFileDigest } from './file-digest.js';
import { parseLinkMLSchema } from './linkml-parser.js';
import {
  createImportWriteService,
  sourceIdFor,
  type ImportBatchWriter,
  type LinkMLSchema,
  type MetamodelIdentityInput,
} from './import-write-service.js';
import { registeredMetamodelKey, schemaDescriptorDigest } from './schema-identity.js';
import { createImporterRegistry, type CatalogImporterRegistry } from './importer-registry.js';
import { reverifyCacheEntry } from './package-cache.js';
import { writeImportersLock } from './version-change.js';
import type { ImporterCatalogEntry } from './importer-catalog.js';
import { runGenericPreflight } from './generic-preflight.js';
import { runImporterProcessOperation } from './importer-process.js';
import {
  compileBatchSchemaIndex,
  createBatchValidator,
  DEFAULT_BATCH_VALIDATION_POLICY,
  type BatchValidationPolicy,
  type BatchValidationReport,
  type BatchValidator,
} from './batch-validation.js';
import { createFileLoggerFactory } from '../infra/logger.js';
import type { ImportLogger, LoggerFactory } from '../infra/logger.js';
import { createImportCrossNsImpactService } from './import-crossns-impact-service.js';
import { assertDiskReserve, createDiskReserveGuard, describeDiskShortfall, InsufficientDiskSpaceError, isDiskFullError } from '../infra/disk-space.js';
import { categoryLinkPolicyModeFor, categoryLinkPolicyModeOrWarn } from '../ucm/link-policy.js';
import { advanceWorkspaceRevision } from '../workspace/workspace-revision.js';
import { beginStagingSession, discardStagingRun, namespaceRowCounts, publishGeneration, PublicationRolledBackError, type PublicationHooks, type PublicationTimings, type StagingSession } from './publication.js';
import { ALWAYS_ENABLED, importerVersionKey, type ImporterEnablementGate } from './importer-enablement.js';
import { activeRuns, holdActiveRun, type ActiveRunHandle } from './active-runs.js';
import { dbModuleOwner } from '../db/exclusive-scope.js';
import { findEngineNamespace, inNamespace } from '../namespaces/engine-namespaces.js';
import { bindImportRunDb } from './import-run-db.js';
import { currentWorkspaceRevision, type WorkspaceRevision } from '../workspace/workspace-revision.js';
import type { PendingImportPublication } from '@riacore/app-contracts';
import { effectiveWorkspaceRules, readWorkspaceOverlay, type EffectiveWorkspaceRules } from '../ucm/workspace-rules.js';
import { categorizeNamespace } from '../ucm/categorizer.js';
import { ruleDigest } from '../ucm/rules.js';

/** The runtime configuration orchestration reads; the importer receives all of it. */
interface RuntimeImportConfig {
  namespace: string;
  source_name?: string;
  project_dir?: string;
  [key: string]: unknown;
}

/**
 * Runs one importer operation. The default starts an importer host process
 * from the catalog entry (`runImporterProcessOperation`); tests may run a
 * definition in-process instead.
 */
export type ImporterOperationRunner = (
  entry: ImporterCatalogEntry,
  params: Omit<HostOperationParams, 'streams'>,
  context: { onOutput(stream: 'stdout' | 'stderr', line: string): void },
) => Promise<OperationReport>;

export interface ImporterOrchestrationOptions {
  runOperation?: ImporterOperationRunner;
  /**
   * Persist the snapshot in publication phase 5 (plan WP12; default true).
   * Hosts without a snapshot (tests that inspect only the database) turn it off.
   */
  persistSnapshot?: boolean;
  /** Failure injection into publication, for the recovery tests. */
  publicationHooks?: PublicationHooks;
  /** Batch validation at the boundary (plan WP8); the default policy otherwise. */
  batchValidation?: BatchValidationPolicy;
  /**
   * Which importer versions may run (plan WP13). Checked before every
   * importer process spawn and again before publication. Hosts pass the
   * per-user enablement service; without one every installed version is
   * enabled (tests that exercise other behavior).
   */
  enablement?: ImporterEnablementGate;
}

/** Work a caller attaches to a run's publication (plan WP13). */
export interface RunImportHooks {
  /**
   * Runs after the run's result was published: right away, or once the user
   * confirmed a run whose importer was disabled while it ran. Never runs for
   * a failed or discarded run. A failure is logged; the publication stands.
   */
  afterPublish?: () => Promise<void>;
  /**
   * Database work for the published namespace's source, run inside the
   * publication before its snapshot is persisted (with the publication's
   * database scope; it must use only that handle), so it needs no further
   * store. A run in place runs it after completion with the service's
   * database. Same conditions and failure handling as `afterPublish`.
   */
  beforePersist?: (db: IDbModule) => Promise<void>;
}

/** Log a validation report: a summary with the counts per rule, then the kept diagnostics. */
function logValidationReport(
  logger: { warn(message: string, context?: Record<string, unknown>): void; error(message: string, context?: Record<string, unknown>): void },
  report: BatchValidationReport,
): void {
  if (report.rejectedItems === 0 && report.warnedItems === 0 && report.droppedItems === 0) return;
  logger.warn(
    `Batch validation: ${report.rejectedItems} item(s) rejected, ${report.droppedItems} relationship(s) with a dangling endpoint dropped, ${report.warnedItems} written with warnings`,
    { rejected: report.rejected, warnings: report.warnings, diagnosticsDropped: report.diagnosticsDropped },
  );
  for (const d of report.diagnostics) {
    if (d.level === 'error') logger.error(`Batch validation: ${d.message}`);
    else logger.warn(`Batch validation: ${d.message}`);
  }
}

/** The production runner: one importer host process per operation. */
export const runOperationInImporterProcess: ImporterOperationRunner = async (entry, params, context) => {
  // A plug-in folder package runs from its verified cache entry, which is
  // verified again right before its code starts (plan WP16, proposal §11).
  if (entry.origin?.cached) reverifyCacheEntry(entry.origin.cached);
  return runImporterProcessOperation(
    { packageDir: entry.packageDir, entryPath: entry.entryPath, capabilities: entry.manifest.capabilities },
    params,
    { onOutput: context.onOutput },
  );
};

/** The importer a run is bound to: its envelope's `importer`, else the YAML's `importer:` key (plan WP17). */
function boundImporter(params: RunImportParams): { id: string; version?: string } | null {
  const fromEnvelope = params.configData?.importer;
  if (fromEnvelope && typeof fromEnvelope.id === 'string' && fromEnvelope.id) {
    return { id: fromEnvelope.id, ...(typeof fromEnvelope.version === 'string' && fromEnvelope.version ? { version: fromEnvelope.version } : {}) };
  }
  if (params.configData) return null;
  try {
    if (!params.configPath || !fs.existsSync(params.configPath)) return null;
    const raw = parseYaml(fs.readFileSync(params.configPath, 'utf-8')) as { importer?: unknown } | null;
    const importer = raw?.importer;
    if (typeof importer === 'string' && importer) return { id: importer };
    if (importer && typeof importer === 'object' && typeof (importer as { id?: unknown }).id === 'string') {
      const { id, version } = importer as { id: string; version?: unknown };
      return { id, ...(typeof version === 'string' && version ? { version } : {}) };
    }
  } catch { /* unreadable: the catalog's resolution reports it */ }
  return null;
}

/** The source type a run names: its envelope's stored type or the YAML's `sourceType:`. */
function sourceTypeHint(params: RunImportParams): string | null {
  try {
    if (!params.configPath || !fs.existsSync(params.configPath)) return null;
    const raw = parseYaml(fs.readFileSync(params.configPath, 'utf-8')) as { sourceType?: unknown } | null;
    return raw && typeof raw.sourceType === 'string' ? raw.sourceType : null;
  } catch {
    return null;
  }
}

/** Reasons that stop a publication without asking (proposal §2). */
const TRUST_REASONS = new Set(['blocked-by-policy', 'invalid', 'conflicted', 'awaiting-approval']);

export interface IImporterOrchestrationService {
  runImport(params: RunImportParams, hooks?: RunImportHooks): Promise<Result<ImportRunSummary>>;
  /**
   * Publish (`publish: true`) or discard a run awaiting confirmation because
   * its importer was disabled while it ran (decision D5). Discarding drops
   * the staging namespace and keeps the previous import.
   */
  confirmPublication(runId: string, publish: boolean): Promise<Result<ImportRunSummary>>;
  /** Runs awaiting that decision. */
  listPendingPublications(): PendingImportPublication[];
  getImportStatus(runId: string): Promise<ImportRunStatus | null>;
  getImpactReport(runId: string): ImpactReport | null;
  /** Aggregate all in-memory orphaned entries across all recent import runs. */
  listAllOrphanedEntries(params?: ListOrphanedEntriesParams): Promise<OrphanedEntryWithContext[]>;
  reconnectOrphanedEntry(entry: OrphanedEntry, newImportedNodeId: number): Promise<number>;
}

function affectedEdgeKey(edge: OrphanedEntry['affectedEdges'][number]): string {
  return [
    edge.authoredNamespace,
    edge.authoredStableId || `${edge.authoredConcept}:${edge.authoredName}`,
    edge.relationship,
    edge.sourceNamespace,
    edge.targetNamespace,
  ].join('\u0001');
}

/**
 * Collapse repeated sightings of the same deleted imported element across
 * import runs. The newest report supplies the context and node-ID hints, while
 * affected authored artifacts are merged without duplicates.
 */
export function aggregateOrphanedEntries(
  reports: Iterable<ImpactReport>,
): OrphanedEntryWithContext[] {
  const merged = new Map<string, OrphanedEntryWithContext>();
  for (const report of reports) {
    for (const entry of report.orphaned) {
      const key = `${report.namespace}\u0001${entry.concept}\u0001${entry.stablePath}`;
      const previous = merged.get(key);
      const edges = new Map<string, OrphanedEntry['affectedEdges'][number]>();
      for (const edge of previous?.affectedEdges ?? []) edges.set(affectedEdgeKey(edge), edge);
      // Later reports replace stale numeric node-ID hints for the same authored edge.
      for (const edge of entry.affectedEdges) edges.set(affectedEdgeKey(edge), edge);
      merged.set(key, {
        ...entry,
        affectedEdges: [...edges.values()],
        importedNamespace: report.namespace,
        runId: report.runId,
      });
    }
  }
  return [...merged.values()];
}

function parseAttributes(raw: unknown): Record<string, unknown> {
  try {
    const parsed = JSON.parse(String(raw ?? '{}'));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? parsed as Record<string, unknown>
      : {};
  } catch {
    return {};
  }
}

function stableIdFromAttributes(attributes: Record<string, unknown>): string {
  for (const key of ['uuid', 'id', 'stable_path']) {
    const value = attributes[key];
    if (typeof value === 'string' && value) return value;
  }
  return '';
}

function displayNameFromAttributes(attributes: Record<string, unknown>): string {
  for (const key of ['name', 'short_name', 'has_name']) {
    const value = attributes[key];
    if (typeof value === 'string' && value) return value;
  }
  return '';
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function importFailureMessage(err: unknown): string {
  const message = errorMessage(err);
  return isDiskFullError(err)
    ? `the disk is full (${message}). Free up disk space and run the import again.`
    : message;
}

/**
 * @param loggers where import log lines go. Defaults to the file+console factory,
 *   which is what tests want. Hosts that care about stdout must pass their own:
 *   the CLI supplies a stderr-bound factory so `riacore import` keeps stdout free
 *   for JSON. This is a constructor parameter rather than a per-call fallback on
 *   purpose — there are three real hosts, and each names its choice once.
 */
let operationSequence = 0;

/** A process-unique protocol operation ID. */
/**
 * The metamodel version a run of `entry` into `namespace` writes (proposal §5,
 * plan WP9): the namespace's current version when it is bound to the entry's
 * family, otherwise (a new namespace, or one bound to another metamodel,
 * which the run replaces as before) the newest version the importer writes.
 * A row without identity under the family's version 1 key is version 1.
 * Throws when the importer cannot write the namespace's current version:
 * the run then needs an explicit metamodel update (WP26) or an importer
 * version that writes it (WP17); a namespace never moves back.
 */
export async function runMetamodelVersion(
  db: Pick<IDbModule, 'runQuery'>,
  entry: ImporterCatalogEntry,
  namespace: string,
): Promise<number> {
  const mm = entry.manifest.metamodel;
  const written = Object.keys(mm.writes).map(Number).sort((a, b) => a - b);
  const current = await namespaceFamilyVersion(db, entry, namespace);
  if (current === null) return mm.version;
  if (written.includes(current)) return current;
  const label = `importer ${entry.manifest.id} ${entry.manifest.version}`;
  if (current > mm.version) {
    throw new Error(
      `namespace '${namespace}' is at ${mm.name} version ${current}, newer than ${label} writes ` +
      `(version ${written.join(', ')}); a namespace never moves back to an older metamodel version`,
    );
  }
  throw new Error(
    `${label} cannot write ${mm.name} version ${current}, the version of namespace '${namespace}'; ` +
    `it writes only version ${written.join(', ')}. Update the namespace's metamodel version, or use an ` +
    `importer version that writes version ${current}`,
  );
}

/**
 * The namespace's current version of the entry's metamodel family, or null
 * when the namespace does not exist or is bound to another metamodel (plans
 * WP9, WP17). A row without identity under the family's version 1 key is
 * version 1.
 */
export async function namespaceFamilyVersion(
  db: Pick<IDbModule, 'runQuery'>,
  entry: ImporterCatalogEntry,
  namespace: string,
): Promise<number | null> {
  const mm = entry.manifest.metamodel;
  const nsRows = await db.runQuery(
    `MATCH (ns:RIA_UNIV_Namespace) WHERE ns.name = $ns RETURN ns.metamodel AS mm`,
    { ns: namespace },
  );
  const bound = nsRows.length > 0 && nsRows[0].mm !== null && nsRows[0].mm !== undefined ? String(nsRows[0].mm) : '';
  if (!bound) return null;
  const mmRows = await db.runQuery(
    `MATCH (m:RIA_META_Metamodel) WHERE m.name = $name RETURN m.family AS family, m.family_version AS version`,
    { name: bound },
  );
  const family = mmRows[0]?.family;
  if (family !== null && family !== undefined && family !== '') {
    return String(family) === mm.name ? Number(mmRows[0].version) : null;
  }
  const v1Name = registeredMetamodelName(entry.manifest, namespace);
  return bound === v1Name || (mm.aliases ?? []).includes(bound) ? 1 : null;
}

function nextOperationId(kind: string): string {
  operationSequence += 1;
  return `import-${kind}-${process.pid}-${Date.now().toString(36)}-${operationSequence}`;
}

/** One line for an operation that did not end with a result. */
function describeOperationFailure(report: OperationReport): string {
  switch (report.status) {
    case 'error': return report.message;
    case 'cancelled': return report.reason ? `cancelled: ${report.reason}` : 'cancelled';
    case 'failed': return `importer ${report.reason} failure: ${report.message}`;
    default: return `unexpected ${report.status}`;
  }
}

/** What a run hands to its completion, now or after a confirmation. */
interface FinishState {
  entry: ImporterCatalogEntry;
  /** False for a run in place (a reserved target, the Git update's scratch namespace). */
  staged: boolean;
  session: ImportSession;
  sessionParams: BeginSessionParams;
  workspaceRoot: string;
  /** The namespace the run publishes to. */
  target: string;
  result: RunResultValue;
  /** What the batch writer acknowledged. */
  written: { concepts: number; relationships: number };
  registration: { schema: LinkMLSchema; name: string; identity: MetamodelIdentityInput } | undefined;
  crossNsSnapshot: CrossNsSnapshot | null;
  validationReport: BatchValidationReport | null;
  /** Workspace position captured before the run's first write (proposal §3 step 4). */
  captured: WorkspaceRevision;
  lifetime: ReturnType<typeof bindImportRunDb>;
  hold: ActiveRunHandle;
  hooks: RunImportHooks;
}

/** A staged run awaiting the user's decision (decision D5). */
interface PendingRun extends FinishState {
  info: PendingImportPublication;
}

/** Per-run state shared between `runImport` and `runImportOnce`. */
interface RunControl {
  touched: boolean;
  hold: ActiveRunHandle | null;
}

export function createImporterOrchestrationService(
  dbModule: IDbModule,
  loggers: LoggerFactory = createFileLoggerFactory(),
  options: ImporterOrchestrationOptions = {},
): IImporterOrchestrationService {
  const runOperation = options.runOperation ?? runOperationInImporterProcess;
  const validationPolicy = options.batchValidation ?? DEFAULT_BATCH_VALIDATION_POLICY;
  // Keep run state scoped to this orchestration instance. This prevents separate
  // CLI/test/service instances in the same process from sharing report objects.
  const runStatusMap = new Map<string, ImportRunStatus>();
  const impactReportMap = new Map<string, ImpactReport>();
  const builtinRegistry: CatalogImporterRegistry = createImporterRegistry();
  const impactService = createImportCrossNsImpactService(dbModule);
  const enablement = options.enablement ?? ALWAYS_ENABLED;
  /** Runs awaiting the user's decision (decision D5), by run ID. */
  const pending = new Map<string, PendingRun>();

  /** Why `entry` may not start a process now, or null when it is enabled. */
  async function enablementRefusal(entry: ImporterCatalogEntry, workingDir: string): Promise<string | null> {
    const state = await enablement.stateOf(entry, { workingDir });
    if (state.enabled) return null;
    return `Import refused: ${state.message ?? `importer ${importerVersionKey(entry.manifest.id, entry.manifest.version)} is disabled`}`;
  }

  function publishProgress(runId: string, progress: ImportProgress): void {
    const existing = runStatusMap.get(runId);
    if (existing) existing.progress = progress;
  }

  /**
   * One import run. `ctl.touched` is set before the run's first database
   * write (metamodel registration), so the caller advances the workspace
   * revision for every run that may have changed committed content;
   * `ctl.hold` is the run's entry in the active-run registry (plan WP13),
   * which the caller releases unless the run awaits confirmation.
   */
  async function runImportOnce(
    params: RunImportParams,
    ctl: RunControl,
    hooks: RunImportHooks,
    lifetime: ReturnType<typeof bindImportRunDb>,
    logger: ImportLogger,
  ): Promise<Result<ImportRunSummary>> {
      const dbModule = lifetime.db;
      let checkWriteReserve: (() => Promise<void>) | undefined;
      const beforeWrite = async () => {
        lifetime.assertCurrent();
        await checkWriteReserve?.();
        lifetime.assertCurrent();
      };
      const writeService = createImportWriteService(dbModule, {
        beforeChunk: beforeWrite,
      });
      const impactService = createImportCrossNsImpactService(dbModule);

      // Step 1: Resolve the importer through the catalog. A stored importer ID
      // or source type is authoritative; for a bare config file, an
      // `importer:`/`sourceType:` key is too, and detection only suggests.
      // Plan WP16: the registry of this workspace (built-in packages and the
      // verified plug-in folder packages).
      // Plan WP17: a source is bound to one exact version
      // (`importer: { id, version }` in its envelope or YAML). Every run uses
      // exactly that version; a missing one is refused, never replaced by
      // another installed version. Without a bound version (a new source, a
      // flat legacy file) the newest enabled version is used and bound.
      const registry = enablement.registryFor?.(params.workingDir) ?? builtinRegistry;
      const bound = boundImporter(params);
      const storedImporterId = bound?.id;
      if (bound?.version) {
        const exact = registry.findVersion(bound.id, bound.version);
        if (!exact) {
          const installed = (registry.catalog?.versionsOf?.(bound.id) ?? []).map((e) => e.manifest.version);
          const reason = enablement.unavailableReason?.(params.workingDir, { importerId: bound.id });
          logger.error('Bound importer version is not installed', { importer: importerVersionKey(bound.id, bound.version) });
          logger.close();
          return {
            ok: false,
            error: `Import refused: the source is bound to importer ${importerVersionKey(bound.id, bound.version)}, which is not installed${
              installed.length ? ` (installed: ${installed.join(', ')})` : ''}${reason ? `; ${reason}` : ''}. ` +
              'Install that version, or change the version (ria import set-version, or the source configuration).',
          };
        }
      }
      let descriptor = bound?.version
        ? registry.findVersion(bound.id, bound.version)
        : (bound ? registry.findById(bound.id) : null) ?? registry.resolve(params.configPath);
      if (descriptor && !bound?.version && descriptor.id) {
        // The default for an unbound source: the newest enabled version.
        for (const candidate of registry.catalog?.versionsOf?.(descriptor.id) ?? []) {
          if ((await enablement.stateOf(candidate, { workingDir: params.workingDir })).enabled) {
            descriptor = registry.findVersion(candidate.manifest.id, candidate.manifest.version) ?? descriptor;
            break;
          }
        }
      }
      const entry = descriptor ? registry.entryFor(descriptor) : null;
      if (!descriptor || !entry) {
        logger.error('No importer found', { configPath: params.configPath });
        // A package that is installed but blocked, invalid or conflicted
        // (plan WP16) is named with its reason.
        const reason = enablement.unavailableReason?.(params.workingDir, {
          ...(typeof storedImporterId === 'string' ? { importerId: storedImporterId } : {}),
          ...(sourceTypeHint(params) ? { sourceType: sourceTypeHint(params)! } : {}),
        });
        if (reason) return { ok: false, error: `Import refused: ${reason}` };
        return { ok: false, error: `No importer found for config: ${params.configPath}` };
      }

      // Step 2: Load config. The configuration envelope (plan WP3) comes from
      // the caller (a stored source) or from the YAML file. A flat legacy YAML
      // file is converted to an envelope; its parsed document also goes to the
      // importer as `legacyConfig`, so the importer keeps that file's former
      // defaults (plan WP7). The core runs no importer code to do so.
      const binding = bindingFromEntry(entry);
      let config: RuntimeImportConfig;
      let legacyConfig: Record<string, unknown> | undefined;
      let sessionConfigData: ImporterConfigEnvelope;
      try {
        let envelope: ImporterConfigEnvelope;
        if (params.configData) {
          envelope = params.configData;
        } else {
          const text = fs.readFileSync(params.configPath, 'utf-8');
          const read = readConfigYamlText(text, binding);
          envelope = read.envelope;
          if (read.converted) legacyConfig = parseYaml(text) as Record<string, unknown>;
        }
        envelope = envelopeForInstalledImporter(envelope, binding).envelope;
        // Unset properties take their schema `default`, as the former per-field
        // adapters did (for example a default include pattern).
        envelope = { ...envelope, properties: withPropertyDefaults(binding.schema, envelope.properties) };
        sessionConfigData = envelope;
        config = runtimeConfigFromEnvelope(envelope, binding.schema);
      } catch (err) {
        return { ok: false, error: `Failed to load config: ${errorMessage(err)}` };
      }
      if (!config.namespace) {
        return { ok: false, error: `Failed to load config: the configuration names no namespace` };
      }
      // Reserved names (plan WP10) belong to RiaCore's internal namespaces. Only
      // an internal caller that asks for the matching reserved role may write
      // one (the Git update's scratch namespace); no configuration may name one.
      if (isReservedNamespaceName(config.namespace) !== isReservedNamespaceRole(params.namespaceRole)) {
        return {
          ok: false,
          error: isReservedNamespaceName(config.namespace)
            ? `Import refused: ${reservedNamespaceMessage(config.namespace)}`
            : `Import refused: role '${String(params.namespaceRole)}' is reserved for RiaCore's internal namespaces`,
        };
      }

      // Enablement (plan WP13, proposal §2): a disabled importer version never
      // starts a process, preflight included. Checked again right before the
      // run's own process and before publication.
      const refusal = await enablementRefusal(entry, params.workingDir);
      if (refusal) {
        logger.warn('Import refused: importer disabled', { importer: importerVersionKey(entry.manifest.id, entry.manifest.version) });
        logger.close();
        return { ok: false, error: refusal };
      }
      // One run per target namespace at a time, including a run that awaits
      // confirmation: a later run would otherwise be overwritten by the
      // earlier one's confirmed publication.
      lifetime.assertCurrent();
      const busy = activeRuns(dbModuleOwner(dbModule)).find((r) => r.target === config.namespace);
      if (busy) {
        logger.close();
        return {
          ok: false,
          error: busy.phase === 'awaiting-confirmation'
            ? `Import refused: an earlier run of namespace '${config.namespace}' awaits confirmation; publish or discard it first`
            : `Import refused: an import of namespace '${config.namespace}' is already running`,
        };
      }
      ctl.hold = holdActiveRun(dbModuleOwner(dbModule), {
        namespace: isReservedNamespaceName(config.namespace) ? config.namespace : '',
        target: config.namespace,
        importerId: entry.manifest.id,
        version: entry.manifest.version,
        phase: 'running',
      });

      // The namespace whose metamodel this run writes: its own, or for a
      // Git update's scratch run the original's (plan WP10), so the scratch
      // content has the original's registered name, version and schema
      // identity and can be diffed and merged into it.
      const metamodelNamespace = params.metamodelOf ?? config.namespace;

      // Metamodel version of this run (proposal §5, plan WP9). By default a run
      // keeps the namespace's current version, which the importer must list in
      // `metamodel.writes`; a new namespace starts at the newest version the
      // importer writes. Updating to a newer version is an explicit choice of
      // a later work package (WP26); a run never changes the version on its own.
      let familyVersion: number;
      let metamodelPath: string;
      try {
        familyVersion = await runMetamodelVersion(dbModule, entry, metamodelNamespace);
        metamodelPath = entry.metamodelPaths[familyVersion];
        if (!metamodelPath) throw new Error(`importer ${entry.manifest.id} has no descriptor for metamodel version ${familyVersion}`);
      } catch (err) {
        logger.error('Metamodel version not writable', { error: errorMessage(err) });
        return { ok: false, error: `Import refused: ${errorMessage(err)}` };
      }

      // ── The single path-resolution point ──────────────────────────────────
      // Every relative path in an import config is anchored at the workspace
      // root. Resolve once here; everything downstream receives absolute paths.
      const workspaceRoot = path.resolve(params.workingDir);
      const sourceDir = resolveWorkspacePath(workspaceRoot, config.project_dir, workspaceRoot);
      // Every declared path property, resolved here once (proposal §4).
      const resolvedPaths = resolvePathProperties(
        workspaceRoot,
        config as unknown as Record<string, unknown>,
        pathPropertyKeys(entry.propertySchema),
      );

      // Each importer operation runs in its own importer host process and
      // speaks `ria-importer/1` (plans WP6, WP7). The importer receives the
      // validated configuration and resolved paths, never the database.
      const initialize = {
        importer: { id: entry.manifest.id, version: descriptor.version },
        config: config as unknown as Record<string, unknown>,
        workspaceRoot,
        projectDir: sourceDir,
        configPath: params.configPath,
        resolvedPaths,
        ...(legacyConfig ? { legacyConfig } : {}),
      };
      const forwardLog = (line: LogBody): void => logger[line.level](line.message, line.context);
      const processOutput = {
        onOutput: (stream: 'stdout' | 'stderr', line: string): void => {
          if (stream === 'stderr') logger.warn('Importer stderr', { line });
          else logger.info('Importer stdout', { line });
        },
      };

      // Step 2b: preflight (proposal §3 step 3). The core's generic checks of
      // declared paths and globs come from the property schema; the importer's
      // optional `preflight` operation follows.
      try {
        runGenericPreflight(entry.propertySchema, sessionConfigData.properties, workspaceRoot);
        // The core cannot see whether the importer implements `preflight`
        // without running it: an importer that lists no preflight in `ready`
        // is refused as `unsupported`, which means "nothing to check".
        const preflight = await runOperation(entry, {
          operationId: nextOperationId('preflight'),
          operation: 'preflight',
          ...(lifetime.signal ? { signal: lifetime.signal } : {}),
          initialize,
          request: {},
          handlers: { log: forwardLog },
        }, processOutput);
        const unsupported = preflight.status === 'failed' && preflight.reason === 'unsupported';
        if (preflight.status !== 'result' && !unsupported) throw new Error(describeOperationFailure(preflight));
      } catch (err) {
        logger.error('Import preflight failed', { error: errorMessage(err) });
        logger.close();
        return { ok: false, error: `Import preflight failed: ${errorMessage(err)}` };
      }
      lifetime.assertCurrent();
      // Disabled while the preflight ran: the run's process is not started.
      const runRefusal = await enablementRefusal(entry, params.workingDir);
      if (runRefusal) {
        logger.warn('Import refused: importer disabled', { importer: importerVersionKey(entry.manifest.id, entry.manifest.version) });
        logger.close();
        return { ok: false, error: runRefusal };
      }

      // Refuse before registering schemas or creating a staging/session record.
      try {
        await assertDiskReserve(workspaceRoot, `start the import of '${config.namespace}'`);
      } catch (err) {
        logger.error('Import refused: insufficient disk space', { error: errorMessage(err) });
        return { ok: false, error: errorMessage(err) };
      }
      lifetime.assertCurrent();
      checkWriteReserve = createDiskReserveGuard(workspaceRoot, status =>
        `Import stopped: free disk space fell below the reserve (${describeDiskShortfall(status)}). ` +
        (isReservedNamespaceName(config.namespace)
          ? `The temporary import '${config.namespace}' was not completed. `
          : `The previously published namespace '${config.namespace}' is unchanged. `) +
        'Free up disk space and run the import again.',
      );

      // Step 3: Compute file digests (config digest skipped when using DB config)
      let configDigest = '';
      let metamodelDigest = '';
      try {
        if (!params.configData) configDigest = computeFileDigest(params.configPath);
        metamodelDigest = computeFileDigest(metamodelPath);
      } catch (err) {
        return { ok: false, error: `Failed to compute file digest: ${errorMessage(err)}` };
      }

      // Step 4: Register metamodel (idempotent). The name comes from the
      // manifest: the family name, or `<family>_<namespace>` for the legacy
      // per-namespace naming of generated schemas. A family name may carry its
      // schema major, so a future major registers separately
      // instead of being skipped by name-idempotent registration.
      // A generated schema arrives with the run, as its `metamodelExtension`,
      // and is registered when the host accepts it (steps 4–5 below).
      // Version 1 keeps the registered name; version n >= 2 registers beside
      // it as `<name>@<n>` (plan WP9).
      const metamodelName = registeredMetamodelKey(registeredMetamodelName(entry.manifest, metamodelNamespace), familyVersion);
      const generated = entry.manifest.metamodel.kind === 'generated';
      // The boundary checks run against the schema this run registers: the
      // package's fixed descriptor, or the accepted generated extension.
      // The schema identity (plan WP9): owner importer, family and the
      // metamodel version this run writes, plus the source for a generated
      // schema, whose base descriptor is the package's descriptor of that
      // version.
      let identity: MetamodelIdentityInput;
      try {
        identity = {
          ownerImporterId: entry.manifest.id,
          family: entry.manifest.metamodel.name,
          familyVersion,
          kind: generated ? 'generated' : 'static',
          supersededDigests: entry.manifest.metamodel.supersedes?.[String(familyVersion)] ?? [],
          ...(generated ? {
            sourceId: sourceIdFor(descriptor.sourceType, metamodelNamespace),
            baseDigest: schemaDescriptorDigest(parseLinkMLSchema(metamodelPath)),
          } : {}),
        };
      } catch (err) {
        logger.error('Failed to read the metamodel descriptor', { error: errorMessage(err) });
        return { ok: false, error: `Failed to register metamodel: ${errorMessage(err)}` };
      }
      let schemaId: string | undefined;
      let fixedSchema: LinkMLSchema | null = null;
      let categorization: EffectiveWorkspaceRules | null = null;
      let categorizationSchema: LinkMLSchema | null = null;
      // A run stages into a reserved namespace and is published when it
      // completes (plan WP12), so a failed or cancelled run leaves the
      // published namespace intact. A run whose target is itself reserved (a
      // Git update's scratch namespace) writes in place, as before.
      const staged = !isReservedNamespaceName(config.namespace);
      // A staged run does not rewrite a live metamodel definition before
      // publication: a refresh or rebind is deferred to the commit.
      let deferredRegistration: { schema: LinkMLSchema; name: string; identity: MetamodelIdentityInput } | undefined;
      const register = async (schema: LinkMLSchema): Promise<void> => {
        // Generated extensions must pass categorization validation before schema/batch acceptance.
        categorization = effectiveWorkspaceRules(entry, workspaceRoot, familyVersion, schema);
        categorizationSchema = schema;
        for (const warning of categorization?.warnings ?? []) logger.warn(warning);
        if (categorization && staged) {
          const saved = await dbModule.runQuery('MATCH (s:RIA_UNIV_CategorizationSnapshot) WHERE s.namespace=$namespace RETURN s.snapshot AS snapshot', { namespace: config.namespace });
          if (saved.length) {
            const published = JSON.parse(String(saved[0].snapshot)) as { effectiveRuleDigest?: string; overlayDigest?: string | null };
            if (published.effectiveRuleDigest !== ruleDigest(categorization.rules) || published.overlayDigest !== categorization.overlayDigest) {
              throw new Error('Categorization rules changed for an existing generation. Preview and approve the categorization change before running the import; importer rule changes require the explicit update coordinator.');
            }
          }
        }
        const registration = await writeService.registerMetamodelFromSchema(
          schema, metamodelName, identity, staged ? { deferRewrite: true } : undefined,
        );
        schemaId = registration.schemaId ?? undefined;
        deferredRegistration = registration.deferred ? { schema, name: metamodelName, identity } : undefined;
      };
      // From here on the run may write the database.
      // The run's lifetime was captured before any awaited work, preflight included.
      lifetime.assertCurrent();
      const captured = lifetime.captured;
      ctl.touched = true;
      if (!generated) {
        try {
          fixedSchema = parseLinkMLSchema(metamodelPath);
          await register(fixedSchema);
        } catch (err) {
          logger.error('Failed to register metamodel', { error: errorMessage(err) });
          return { ok: false, error: `Failed to register metamodel: ${errorMessage(err)}` };
        }
      }

      let crossNsSnapshot: CrossNsSnapshot | null = null;
      // Assigned inside callbacks, so held in an object rather than narrowed locals.
      const run: {
        session: ImportSession | null;
        writer: ImportBatchWriter | null;
        validator: BatchValidator | null;
        /** Set when a core step failed; it names the step, as before WP6. */
        stageError: string | null;
      } = { session: null, writer: null, validator: null, stageError: null };

      // Steps 4b and 5. A staged run begins in a new staging namespace; the
      // boundary is snapshot at publication. A run in place snapshots the
      // boundary before the wipe (fail-safe), then replaces the namespace.
      let sessionParams: BeginSessionParams | null = null;
      const prepareSession = async (schema: LinkMLSchema): Promise<void> => {
        if (!staged) {
          try {
            crossNsSnapshot = await impactService.snapshotBoundary(config.namespace);
          } catch (snapshotErr) {
            logger.error(
              `Boundary snapshot failed for namespace '${config.namespace}': ${errorMessage(snapshotErr)}`,
            );
          }
        }
        try {
          sessionParams = {
            namespace: config.namespace,
            metamodel: metamodelName,
            sourceName: config.source_name ?? config.namespace,
            sourceType: descriptor.sourceType,
            // Stored form, not the absolute path. This value is persisted on the
            // Source node and exported to ria-data/sourcemaster/, which is
            // committed — an absolute path there does not survive a clone, a
            // different checkout location, or another OS. The importer still
            // receives the absolute path in `initialize.configPath`.
            configPath: toWorkspaceRelative(workspaceRoot, params.configPath),
            configDigest,
            metamodelDigest,
            triggeredBy: params.triggeredBy,
            importerVersion: descriptor.version,
            schemaId,
            // Use caller-specified role when provided (e.g. 'supervised_update_temp' for
            // supervised-update temp namespaces); default to 'imported' for normal imports.
            namespaceRole: params.namespaceRole ?? 'imported',
            namespaceOwningApplication: 'Automotive-SW-Arch',
            configData: sessionConfigData,
            propertySchema: binding.schema,
            // Propagate: when true, the write service will not overwrite config_data
            // for existing sources (used by git-ref branch imports where project_dir
            // has been temporarily remapped to a checkout directory).
            preserveStoredConfigData: params.preserveStoredConfigData,
          };
          run.session = staged
            ? await beginStagingSession(dbModule, sessionParams)
            : await writeService.beginSession(sessionParams);
          ctl.hold?.update({ namespace: run.session.namespace });
        } catch (err) {
          logger.error('Failed to begin import session', { error: errorMessage(err) });
          run.stageError = `Failed to begin import session: ${importFailureMessage(err)}`;
          throw err;
        }
        const session = run.session;
        run.validator = createBatchValidator(compileBatchSchemaIndex(schema), validationPolicy);
        run.writer = writeService.openBatchWriter(session, run.validator);
        logger.info('Import started', {
          runId: session.runId,
          namespace: config.namespace,
          metamodel: metamodelName,
          configPath: params.configPath,
          triggeredBy: params.triggeredBy,
        });
        runStatusMap.set(session.runId, { runId: session.runId, status: 'running' });
      };

      if (fixedSchema) {
        try {
          await prepareSession(fixedSchema);
        } catch {
          return { ok: false, error: run.stageError ?? 'Failed to begin import session' };
        }
      }

      const publishWritten = (): void => {
        if (!run.writer) return;
        ctl.hold?.update({
          written: { concepts: run.writer.conceptsCreated, relationships: run.writer.relationshipsCreated },
        });
      };

      // Step 6: Execute the importer's `run` operation. Batches stream into
      // the batch writer; credit returns to the importer only after a batch
      // was written.
      const report = await runOperation(entry, {
        operationId: nextOperationId('run'),
        operation: 'run',
        ...(lifetime.signal ? { signal: lifetime.signal } : {}),
        initialize,
        request: { schema: generated ? 'generated' : 'fixed', metamodelVersion: familyVersion },
        handlers: {
          acceptSchema: async (extension) => {
            if (!generated) return { schemaId: schemaId ?? metamodelName };
            try {
              await register(extension as unknown as LinkMLSchema);
            } catch (err) {
              logger.error('Failed to register metamodel', { error: errorMessage(err) });
              run.stageError = `Failed to register metamodel: ${importFailureMessage(err)}`;
              return { rejected: [{ level: 'error', message: run.stageError }] };
            }
            await prepareSession(extension as unknown as LinkMLSchema);
            return { schemaId: schemaId ?? metamodelName };
          },
          // Each acknowledged batch refreshes the hold's live counts, which
          // `imports.getActiveImport` reports while the run is unpublished.
          concepts: async (batch) => {
            try {
              const receipt = await run.writer!.writeConcepts(batch);
              publishWritten();
              return receipt;
            } catch (err) {
              if (isDiskFullError(err) || InsufficientDiskSpaceError.is(err)) run.stageError = `Import failed: ${importFailureMessage(err)}`;
              throw err;
            }
          },
          relationships: async (batch) => {
            try {
              const receipt = await run.writer!.writeRelationships(batch);
              publishWritten();
              return receipt;
            } catch (err) {
              if (isDiskFullError(err) || InsufficientDiskSpaceError.is(err)) run.stageError = `Import failed: ${importFailureMessage(err)}`;
              throw err;
            }
          },
          log: forwardLog,
          progress: (progress) => {
            if (run.session) publishProgress(run.session.runId, progress);
            (params as { onProgress?: (p: typeof progress) => void }).onProgress?.(progress);
          },
        },
      }, processOutput);

      const validationReport = run.validator?.report() ?? null;
      if (validationReport) logValidationReport(logger, validationReport);

      // The operation result is emitted only after all acknowledged batch writes have drained.
      // Materialize on its unpublished generation so rules, graph and categories swap together.
      // Assigned by the schema callback awaited by the process runner.
      const completedCategorization = categorization as EffectiveWorkspaceRules | null;
      const completedCategorizationSchema = categorizationSchema as LinkMLSchema | null;
      if (report.status === 'result' && run.session && run.writer && completedCategorization && completedCategorizationSchema) {
        try {
          const overlay = readWorkspaceOverlay(workspaceRoot, entry.manifest.id);
          if ((overlay ? ruleDigest(overlay) : null) !== completedCategorization.overlayDigest) throw new Error('Workspace categorization overlay changed during import; retry with a fresh review.');
          await categorizeNamespace({
            async runQuery(statement, params) {
              await beforeWrite();
              return dbModule.runQuery(statement, params);
            },
          }, run.session.namespace, completedCategorizationSchema, completedCategorization.rules, {
            importerId: entry.manifest.id, importerVersion: entry.manifest.version, metamodelVersion: familyVersion,
            schemaId: schemaId!, generationId: staged ? (run.session as StagingSession).generationId : run.session.runId,
            importerRuleDigest: completedCategorization.importerRuleDigest, overlayDigest: completedCategorization.overlayDigest,
            importerRules: completedCategorization.importerRules, overlay: completedCategorization.overlay,
            declaredSchemas: completedCategorization.declaredSchemas,
          });
        } catch (error) {
          run.stageError = `Categorization failed: ${importFailureMessage(error)}`;
        }
      }

      if (report.status !== 'result' || !run.session || !run.writer || run.stageError) {
        const failure = run.stageError ?? `Import failed: ${importFailureMessage(describeOperationFailure(report))}`;
        const activeSession = run.session;
        try {
          if (activeSession) {
            try {
              if (staged) await discardStagingRun(dbModule, activeSession as StagingSession, failure);
              else await writeService.abortSession(activeSession, failure);
            } catch (cleanupError) {
              // A full disk can also prevent cleanup; retain the original failure.
              logger.error('Failed to clean up the aborted import', { error: errorMessage(cleanupError) });
            }
            runStatusMap.set(activeSession.runId, { runId: activeSession.runId, status: 'failed' });
          }
          logger.error('Import failed', { ...(activeSession ? { runId: activeSession.runId } : {}), error: failure });
        } finally {
          logger.close();
        }
        return { ok: false, error: failure };
      }

      // The host counts what it wrote; the importer's own counts are advisory.
      const runValue = (report.value ?? {}) as RunResultValue;
      const batchWriter = run.writer;
      const result: RunResultValue = {
        ...runValue,
        stats: {
          ...runValue.stats,
          conceptsCreated: batchWriter.conceptsCreated,
          relationshipsCreated: batchWriter.relationshipsCreated,
          // Plan WP17: the exact importer, its bytes and folder, and what it wrote.
          provenance: {
            importerId: entry.manifest.id,
            version: entry.manifest.version,
            digest: entry.origin?.digest ?? null,
            folder: entry.origin?.folder ?? 'installation',
            builtIn: entry.origin?.builtIn ?? true,
            metamodelVersion: familyVersion,
            schemaId: schemaId ?? '',
            generationId: staged ? (run.session as StagingSession).generationId : '',
          },
        },
      };
      return finishRun({
        entry,
        staged,
        session: run.session,
        sessionParams: sessionParams!,
        workspaceRoot,
        target: config.namespace,
        result,
        written: { concepts: batchWriter.conceptsCreated, relationships: batchWriter.relationshipsCreated },
        registration: deferredRegistration,
        crossNsSnapshot,
        validationReport,
        captured,
        lifetime,
        hold: ctl.hold!,
        hooks,
      }, logger, false);
  }

  /**
   * Validate, publish (or, for a run in place, complete) and summarize a run
   * whose importer operation ended with a result. `confirmed` is true when
   * the user confirmed the publication of a run whose importer was disabled
   * while it ran (decision D5); the enablement check is then not repeated.
   * Closes `logger`.
   */
  async function finishRun(s: FinishState, logger: ImportLogger, confirmed: boolean): Promise<Result<ImportRunSummary>> {
      const dbModule = s.lifetime.db;
      const writeService = createImportWriteService(dbModule);
      const impactService = createImportCrossNsImpactService(dbModule);
      const activeSession = s.session;
      const result = s.result;
      let committed = false;
      let publication: (PublicationTimings & { stored?: StoreResult }) | null = null;
      let crossNsSnapshot = s.crossNsSnapshot;
      // A workspace closed or reopened meanwhile has another database: the
      // run's staging namespace and records are gone, and nothing may be
      // written for it there.
      const epochChanged = (): boolean => currentWorkspaceRevision(dbModule).epoch !== s.captured.epoch;

      try {
        let impactReport: ImpactReport | null = null;
        // Proposal §2: a run whose importer was disabled while it ran may
        // finish staging, but is published only after the user confirms.
        const stateNow = await enablement.stateOf(s.entry, { workingDir: s.workspaceRoot });
        // A policy block, a failed verification, a conflict or a withdrawn
        // approval prevents publication without asking (proposal §2); only
        // the user's own disable (D5) asks, and a confirmation answers it.
        if (!stateNow.enabled && stateNow.reason && TRUST_REASONS.has(stateNow.reason)) {
          throw new Error(`${stateNow.message ?? 'its importer can no longer be used.'} The result was discarded without publishing it.`);
        }
        const disabledNow = confirmed ? null : stateNow;
        if (s.staged) {
          // Steps 6–7 (plans WP12, WP13): validate the staged counts, check
          // the importer is still enabled, then publish. The publication
          // swaps the generations, repairs authored boundary links onto the
          // new one, completes the run and source record, and persists the
          // snapshot.
          const staging = activeSession as StagingSession;
          if (epochChanged()) throw new Error('the workspace was closed or reopened while the run was in progress');
          if (!confirmed) {
            const counts = await namespaceRowCounts(dbModule, staging.namespace);
            if (counts.concepts !== s.written.concepts || counts.relationships !== s.written.relationships) {
              throw new Error(
                `the staging namespace holds ${counts.concepts} concept(s) and ${counts.relationships} relationship(s), ` +
                `but the run wrote ${s.written.concepts} and ${s.written.relationships}`,
              );
            }
          }
          if (disabledNow && !disabledNow.enabled) {
            const key = importerVersionKey(s.entry.manifest.id, s.entry.manifest.version);
            const stagedAt = new Date().toISOString();
            const info: PendingImportPublication = {
              runId: staging.runId,
              sourceId: staging.sourceId,
              namespace: s.target,
              importerId: s.entry.manifest.id,
              version: s.entry.manifest.version,
              message: `Importer ${key} was disabled while this import of '${s.target}' was running. ` +
                'Publish its result anyway? Declining discards it and keeps the previous import.',
              stagedAt,
            };
            pending.set(staging.runId, { ...s, info });
            s.hold.update({ phase: 'awaiting-confirmation' });
            logger.warn('Import awaits confirmation: its importer was disabled while it ran', {
              runId: staging.runId, namespace: s.target, importer: key, reason: disabledNow.reason,
            });
            return {
              ok: true,
              data: {
                runId: staging.runId,
                sourceId: staging.sourceId,
                namespace: s.target,
                metamodel: staging.metamodel,
                status: 'awaiting-confirmation',
                stats: result.stats,
                startedAt: staging.startedAt,
                completedAt: stagedAt,
                triggeredBy: staging.triggeredBy,
                pendingPublication: info,
              },
            };
          }
          // Revalidate the captured position (proposal §3 step 7). The
          // boundary assessment is taken inside the publication scope, so
          // committed content changed since the run started is assessed
          // there; the change is logged here.
          const now = currentWorkspaceRevision(dbModule);
          if (now.revision !== s.captured.revision) {
            logger.info('Committed workspace content changed during the run; the publication assesses the boundary against the current content', {
              capturedRevision: s.captured.revision, currentRevision: now.revision,
            });
          }
          let published;
          try {
            published = await publishGeneration(dbModule, {
              workingDir: s.workspaceRoot,
              operationId: staging.runId,
              session: staging,
              sessionParams: s.sessionParams,
              stats: result.stats,
              registration: s.registration,
              persist: options.persistSnapshot !== false,
              logger,
              hooks: options.publicationHooks,
              // A run may have waited for confirmation, a prior publication or
              // DB ownership. Check freshly inside that ownership, before a swap.
              validate: async () => {
                s.lifetime.assertCurrent();
                await assertDiskReserve(s.workspaceRoot, `publish the import of '${s.target}'`);
                s.lifetime.assertCurrent();
              },
              // In the publication, before phase 5 persists the snapshot:
              // the default view of a first import and the caller's source
              // work are then in that snapshot, and no second store is needed.
              beforePersist: async (scope) => {
                await seedDefaultViews(scope, logger, 'import');
                if (s.hooks.beforePersist) await s.hooks.beforePersist(scope);
              },
            });
          } catch (err) {
            if (err instanceof PublicationRolledBackError) {
              // Rolled back: the staging namespace is gone and the run is
              // recorded as failed; the published import is intact.
              logger.error('Import publication failed', { runId: staging.runId, error: err.message });
              runStatusMap.set(staging.runId, { runId: staging.runId, status: 'failed' });
              return { ok: false, error: `Import failed: ${importFailureMessage(err)}` };
            }
            throw err;
          }
          committed = true;
          crossNsSnapshot = published.crossNsSnapshot;
          impactReport = published.impactReport;
          publication = { ...published.timings, ...(published.stored ? { stored: published.stored } : {}) };
          if (published.reconnected > 0) {
            logger.info(`Reconnected ${published.reconnected} cross-namespace edge(s) for stable/modified boundary nodes`);
          }
          logger.info('Import published', { runId: staging.runId, namespace: s.target, ...published.timings });
          if (published.persistError) {
            runStatusMap.set(staging.runId, { runId: staging.runId, status: 'completed', stats: result.stats });
            await runAfterPublish(s, logger);
            return {
              ok: false,
              error: `Import published in the database, but completing the publication failed: ${published.persistError}. ` +
                'The next store or workspace open finishes it.',
            };
          }
        } else {
        // A run in place (a Git update's scratch namespace) has no staging
        // generation to hold for a confirmation: the caller merges its result
        // right after it returns. When its importer was disabled while it
        // ran, the result is discarded instead (plan WP13 decision log).
        if (disabledNow && !disabledNow.enabled) {
          throw new Error(
            `${disabledNow.message ?? 'its importer is disabled.'} It was disabled while the run was in progress, ` +
            'so its result was discarded and nothing was applied.',
          );
        }
        // Step 7: Complete session
        await writeService.completeSession(activeSession, result.stats);

        // Step 7c: Classify boundary impact (fail-safe)
        if (crossNsSnapshot) {
          try {
            impactReport = await impactService.classifyImpact(
              crossNsSnapshot,
              s.target,
              activeSession.runId,
              { mode: categoryLinkPolicyModeOrWarn(s.workspaceRoot, message => logger.error(`Category link policy: ${message}`)) },
            );
          } catch (classifyErr) {
            logger.error(
              `Boundary impact classification failed for namespace '${s.target}': ${errorMessage(classifyErr)}`,
            );
          }
        }

        // Step 7d: Reconnect stable and modified boundary edges (fail-safe)
        if (impactReport && crossNsSnapshot) {
          try {
            const reconnected = await impactService.reconnectEdges(
              crossNsSnapshot,
              impactReport,
              s.target,
            );
            if (reconnected > 0) {
              logger.info(`Reconnected ${reconnected} cross-namespace edge(s) for stable/modified boundary nodes`);
            }
          } catch (reconnectErr) {
            logger.error(
              `Boundary edge reconnection failed for namespace '${s.target}': ${errorMessage(reconnectErr)}`,
            );
          }
        }
        committed = true;
        }

        // Log only the count. Full source paths can be numerous and may expose
        // project layout without adding useful incident-diagnosis signal.
        const parsedFiles = (result as { parsedFiles?: string[] }).parsedFiles;
        if (parsedFiles && parsedFiles.length > 0) {
          logger.info(`Parsed ${parsedFiles.length} source file(s)`);
        }

        // Log skipped element types
        const skippedElements = (result as { skippedElements?: Record<string, number> }).skippedElements;
        if (skippedElements && Object.keys(skippedElements).length > 0) {
          const sorted = Object.entries(skippedElements).sort((a, b) => b[1] - a[1]);
          logger.warn(
            `Skipped ${sorted.length} unrecognised element type(s) — not in metamodel`,
            { skipped: Object.fromEntries(sorted) },
          );
        }

        logger.info('Import completed', {
          runId: activeSession.runId,
          namespace: s.target,
          conceptsCreated: result.stats.conceptsCreated,
          relationshipsCreated: result.stats.relationshipsCreated,
          filesProcessed: result.stats.filesProcessed,
          durationMs: result.stats.durationMs,
        });

        const summary: ImportRunSummary = {
          runId: activeSession.runId,
          sourceId: activeSession.sourceId,
          namespace: s.target,
          metamodel: activeSession.metamodel,
          status: 'completed',
          stats: result.stats,
          startedAt: activeSession.startedAt,
          completedAt: new Date().toISOString(),
          triggeredBy: activeSession.triggeredBy,
          ...(publication ? { publication } : {}),
        };

        const validationReport = s.validationReport;
        if (validationReport && (validationReport.rejectedItems > 0 || validationReport.warnedItems > 0 || validationReport.droppedItems > 0)) {
          summary.validation = {
            rejectedItems: validationReport.rejectedItems,
            warnedItems: validationReport.warnedItems,
            droppedItems: validationReport.droppedItems,
            rejected: validationReport.rejected,
            warnings: validationReport.warnings,
            diagnostics: validationReport.diagnostics,
            diagnosticsDropped: validationReport.diagnosticsDropped,
          };
        }

        // Attach impact report and populate boundary counters
        if (impactReport) {
          summary.impactReport = impactReport;
          summary.stats = {
            ...summary.stats,
            boundaryNodesChecked: crossNsSnapshot!.boundaryNodes.length,
            orphanedBoundaryNodes: impactReport.orphaned.length,
            modifiedBoundaryNodes: impactReport.modified.length,
          };
          impactReportMap.set(activeSession.runId, impactReport);

          // Keep the log useful without serializing the complete impact report,
          // which may contain model attributes and a large number of edges.
          const hasImpact = impactReport.orphaned.length > 0 || impactReport.modified.length > 0;
          if (hasImpact) {
            logger.info(
              `Boundary impact: ${impactReport.orphaned.length} orphaned, ${impactReport.modified.length} modified, ${impactReport.stableCount} stable`,
              {
                orphanedCount: impactReport.orphaned.length,
                modifiedCount: impactReport.modified.length,
                stableCount: impactReport.stableCount,
              },
            );
          } else {
            logger.info('No cross-namespace boundary impact detected', {
              stableCount: impactReport.stableCount,
            });
          }
        }

        runStatusMap.set(activeSession.runId, {
          runId: activeSession.runId,
          status: 'completed',
          stats: result.stats,
        });

        // The import just created (or replaced) an imported namespace, so give
        // it a default CommonModel view if it has none. Here rather than in the
        // import channel handler because the CLI calls `runImport` directly and
        // never goes through the dispatcher; idempotent, so it is a no-op on a
        // re-import. Best-effort — a completed import is not failed by this.
        // A staged run seeded it inside its publication, before the snapshot
        // was persisted.
        if (!s.staged) await seedDefaultViews(dbModule, logger, 'import');
        await runAfterPublish(s, logger);

        return { ok: true, data: summary };
      } catch (err) {
        const failure = importFailureMessage(err);
        if (!committed && !epochChanged()) {
          try {
            if (s.staged) await discardStagingRun(dbModule, activeSession as StagingSession, failure);
            else await writeService.abortSession(activeSession, failure);
          } catch (cleanupError) {
            logger.error('Failed to clean up the aborted import', { error: errorMessage(cleanupError) });
          }
        }
        logger.error('Import failed', { runId: activeSession.runId, error: failure });
        runStatusMap.set(activeSession.runId, { runId: activeSession.runId, status: 'failed' });
        return { ok: false, error: `Import failed: ${failure}` };
      } finally {
        // Close the log stream so the file handle is released immediately.
        // Without this, the WriteStream stays open until the process exits,
        // which blocks directory deletion on Windows (EPERM on rmSync).
        logger.close();
      }
  }

  /** The caller's post-publication work; a failure is logged, the publication stands. */
  async function runAfterPublish(s: FinishState, logger: ImportLogger): Promise<void> {
    const dbModule = s.lifetime.db;
    // Plan WP17: the workspace's importer summary follows every publication.
    try {
      await writeImportersLock(dbModule, s.workspaceRoot);
    } catch (err) {
      logger.error('Writing ria-config/importers.lock.yaml failed', { runId: s.session.runId, error: errorMessage(err) });
    }
    if (!s.staged && s.hooks.beforePersist) {
      try {
        await s.hooks.beforePersist(dbModule);
      } catch (err) {
        logger.error('Post-publication step failed', { runId: s.session.runId, error: errorMessage(err) });
      }
    }
    if (!s.hooks.afterPublish) return;
    try {
      s.lifetime.assertCurrent();
      await s.hooks.afterPublish();
    } catch (err) {
      logger.error('Post-publication step failed', { runId: s.session.runId, error: errorMessage(err) });
    }
  }

  /** Pending publications of the current epoch; those of a closed database are dropped. */
  function currentPending(): PendingRun[] {
    const epoch = currentWorkspaceRevision(dbModule).epoch;
    const result: PendingRun[] = [];
    for (const [runId, p] of pending) {
      if (p.captured.epoch !== epoch) {
        pending.delete(runId);
        p.hold.release();
        continue;
      }
      result.push(p);
    }
    return result;
  }

  return {
    async runImport(params: RunImportParams, hooks: RunImportHooks = {}): Promise<Result<ImportRunSummary>> {
      // An import run is a trusted bulk path that the CLI calls without the
      // dispatcher, so it advances the workspace revision itself (plan WP11):
      // once for every run that wrote, whether it completed or failed.
      const lifetime = bindImportRunDb(dbModule);
      const logger = loggers.workspace(params.workingDir);
      const ctl: RunControl = { touched: false, hold: null };
      let result: Result<ImportRunSummary> | undefined;
      try {
        result = await runImportOnce(params, ctl, hooks, lifetime, logger);
        return result;
      } catch (error) {
        return { ok: false, error: `Import failed: ${importFailureMessage(error)}` };
      } finally {
        logger.close();
        if (ctl.touched && lifetime.isCurrent()) advanceWorkspaceRevision(dbModule, 'import');
        // A run awaiting confirmation keeps holding its staging namespace.
        const awaiting = result?.ok === true && result.data.status === 'awaiting-confirmation';
        if (ctl.hold && !awaiting) ctl.hold.release();
      }
    },

    async confirmPublication(runId: string, publish: boolean): Promise<Result<ImportRunSummary>> {
      currentPending();
      const p = pending.get(runId);
      if (!p) {
        return {
          ok: false,
          error: `No import run awaits confirmation with ID '${runId}'. A staged result is discarded when its workspace closes.`,
        };
      }
      pending.delete(runId);
      const logger = loggers.workspace(p.workspaceRoot);
      try {
        if (!publish) {
          const reason = `Publication declined: importer ${importerVersionKey(p.info.importerId, p.info.version)} was disabled while the run was in progress`;
          try {
            await discardStagingRun(p.lifetime.db, p.session as StagingSession, reason);
          } finally {
            runStatusMap.set(runId, { runId, status: 'failed' });
            logger.info('Import publication declined; the previous import is unchanged', { runId, namespace: p.target });
            logger.close();
          }
          return {
            ok: true,
            data: {
              runId,
              sourceId: p.session.sourceId,
              namespace: p.target,
              metamodel: p.session.metamodel,
              status: 'failed',
              stats: p.result.stats,
              startedAt: p.session.startedAt,
              completedAt: new Date().toISOString(),
              triggeredBy: p.session.triggeredBy,
            },
          };
        }
        logger.info('Import publication confirmed by the user', { runId, namespace: p.target });
        return await finishRun(p, logger, true);
      } finally {
        p.hold.release();
        if (p.lifetime.isCurrent()) advanceWorkspaceRevision(dbModule, 'import');
      }
    },

    listPendingPublications(): PendingImportPublication[] {
      return currentPending().map((p) => ({ ...p.info }));
    },

    async getImportStatus(runId: string): Promise<ImportRunStatus | null> {
      return runStatusMap.get(runId) ?? null;
    },

    getImpactReport(runId: string): ImpactReport | null {
      return impactReportMap.get(runId) ?? null;
    },

    async listAllOrphanedEntries(params?: ListOrphanedEntriesParams): Promise<OrphanedEntryWithContext[]> {
      const analysisNamespace = params?.analysisNamespace?.trim();
      const targetNodeId = params?.targetNodeId;

      // The reconnect context menu must work after an app rebuild/restart, when
      // no in-memory ImpactReport exists. Derive the candidates from the live
      // graph: every malfunction in the active analysis with no occurs_at edge.
      if (analysisNamespace && Number.isFinite(targetNodeId)) {
        // Namespace names come from the directory row that points at the
        // node's engine namespace (docs/knowledge/persistence/native-namespaces.md).
        const targetRows = await dbModule.runQuery(
          `MATCH (target:RIA_UNIV_ConceptInstance {node_id: $targetNodeId})
           OPTIONAL MATCH (nsr:RIA_UNIV_Namespace) WHERE nsr.engine_namespace = namespace(target)
           RETURN nsr.name AS namespace, target.concept AS concept,
                  target.attributes AS attributes`,
          { targetNodeId },
        );
        if (targetRows.length === 0) return [];

        const analysisEngine = await findEngineNamespace(dbModule, analysisNamespace);
        if (analysisEngine === null) return [];
        const malfunctionRows = await dbModule.runQuery(
          `MATCH (fm:RIA_UNIV_ConceptInstance ${inNamespace(analysisEngine)})
           WHERE fm.concept = 'malfunction'
           OPTIONAL MATCH (fm)-[occurs:RIA_UNIV_CROSSNS_INSTANCE_REL]->(:RIA_UNIV_ConceptInstance)
           WHERE occurs.relationship = 'occurs_at'
           WITH fm, count(occurs) AS occursCount
           WHERE occursCount = 0
           RETURN fm.node_id AS nodeId, fm.attributes AS attributes
           ORDER BY fm.node_id`,
          { analysisNamespace },
        );
        if (malfunctionRows.length === 0) return [];

        const metamodelRows = await dbModule.runQuery(
          `MATCH (ns:RIA_UNIV_Namespace {name: $analysisNamespace})
           OPTIONAL MATCH (ns)-[:RIA_META_DEFINEDBY]->(mm:RIA_META_Metamodel)
           RETURN coalesce(mm.name, ns.metamodel, 'SAFETY_ANALYSIS') AS metamodel
           LIMIT 1`,
          { analysisNamespace },
        );
        const metamodel = String(metamodelRows[0]?.metamodel ?? 'SAFETY_ANALYSIS');
        const importedNamespace = String(targetRows[0].namespace ?? '');
        const concept = String(targetRows[0].concept ?? '');
        const targetAttributes = parseAttributes(targetRows[0].attributes);
        const targetStablePath = typeof targetAttributes.stable_path === 'string'
          ? targetAttributes.stable_path
          : `node:${targetNodeId}`;

        return [{
          stablePath: targetStablePath,
          concept,
          attributes: { ...targetAttributes, currentModelOrphans: true },
          affectedEdges: malfunctionRows.map((row) => {
            const attributes = parseAttributes(row.attributes);
            return {
              relationship: 'occurs_at',
              metamodel,
              sourceNamespace: analysisNamespace,
              targetNamespace: importedNamespace,
              authoredNodeId: Number(row.nodeId),
              authoredNamespace: analysisNamespace,
              authoredConcept: 'malfunction',
              authoredName: displayNameFromAttributes(attributes),
              authoredStableId: stableIdFromAttributes(attributes),
            };
          }),
          importedNamespace,
          runId: `current-model:${analysisNamespace}:${targetNodeId}`,
        }];
      }

      // CLI/report callers without a selected target retain the historical view.
      return aggregateOrphanedEntries(impactReportMap.values());
    },

    async reconnectOrphanedEntry(entry: OrphanedEntry, newImportedNodeId: number): Promise<number> {
      // A malformed policy file refuses a manual reconnect rather than guessing.
      const reconnected = await impactService.reconnectOrphanedEntry(entry, newImportedNodeId, { mode: categoryLinkPolicyModeFor(dbModule) });
      if (reconnected > 0) {
        const firstEdge = entry.affectedEdges[0];
        const inferredImportedNamespace = firstEdge
          ? (firstEdge.sourceNamespace === firstEdge.authoredNamespace
              ? firstEdge.targetNamespace
              : firstEdge.sourceNamespace)
          : undefined;
        const importedNamespace =
          (entry as Partial<OrphanedEntryWithContext>).importedNamespace
          ?? inferredImportedNamespace;
        // A successful reconnect resolves this deleted boundary element in every
        // historical report, so it must disappear from future picker results.
        for (const report of impactReportMap.values()) {
          if (importedNamespace && report.namespace !== importedNamespace) continue;
          report.orphaned = report.orphaned.filter(
            (candidate) => candidate.stablePath !== entry.stablePath || candidate.concept !== entry.concept,
          );
        }
      }
      return reconnected;
    },
  };
}
