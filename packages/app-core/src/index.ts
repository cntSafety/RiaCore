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
export { createDbModule, DbGenerationChangedError } from './db/db-module.js';
export type { IDbModule, AppCoreLogger } from './db/db-module.js';
export { SCHEMA_VERSION, DB_SCHEMA_VERSION_TABLE, DB_SCHEMA_VERSION_NODE_ID } from './db/schema.js';
export {
  MIN_READABLE_SCHEMA_VERSION,
  classifySchemaCompatibility,
  compareSchemaVersions,
  describeIncompatibleSchema,
} from './db/schema-compat.js';
export type { SchemaCompatibility, SchemaIncompatibilityReason } from './db/schema-compat.js';
export {
  GRAPH_ENGINE_CONFIG_FILE,
  GRAPH_ENGINE_CONFIG_ENV,
  RIAGRAPH_MODULE_ENV,
  resolveGraphEngineConfig,
  graphDbExists,
  primaryDbPath,
  graphDbFiles,
  removeGraphDbFiles,
  loadRiaGraph,
  GraphEngineProcessSwitchError,
  assertGraphEngineUsableInProcess,
  graphEngineConfigError,
  loadedRiaGraphModule,
  requiredRiaGraphModule,
} from './db/graph-engine.js';
export type {
  GraphEngineName,
  GraphEngineConfig,
  GraphEngineBinding,
  GraphDatabase,
  GraphConnection,
  GraphQueryResult,
} from './db/graph-engine.js';
export { selectGraphEngine } from './db/graph-engine-select.js';
export type { SelectedGraphEngine } from './db/graph-engine-select.js';
export { createWorkspaceService } from './workspace/workspace-service.js';
export type { IWorkspaceService } from './workspace/workspace-service.js';
export {
  workspaceRevisionTracker,
  advanceWorkspaceRevision,
  currentWorkspaceRevision,
} from './workspace/workspace-revision.js';
export type { WorkspaceRevision, IWorkspaceRevisionTracker } from './workspace/workspace-revision.js';
export {
  SnapshotDriftError,
  assertNoSnapshotDrift,
  buildSnapshotDriftInfo,
  clearAllBaselines,
  clearBaseline,
  describeDrift,
  detectDrift,
  findRepoRoot,
  getBaseline,
  readCurrentBranch,
  readDirtyNamespaces,
  readFilesChangedAt,
  readHeadCommit,
  readManifestHashes,
  stampBaseline,
} from './workspace/snapshot-baseline.js';
export type {
  ManifestHashes,
  ManifestHashesRead,
  SnapshotBaseline,
  SnapshotDriftDetails,
} from './workspace/snapshot-baseline.js';
export {
  createImportLogger,
  createPersistorLoadLogger,
  createDiffMergeLogger,
  createFileLoggerFactory,
  createNullLoggerFactory,
  consoleLogSink,
  stderrLogSink,
  silentLogSink,
} from './infra/logger.js';
export type { LogSink, LoggerFactory } from './infra/logger.js';
export type { ImportLogger, PersistorLoadLogger } from './infra/logger.js';
export {
  DISK_RESERVE_MIN_BYTES,
  DISK_RESERVE_DB_FACTOR,
  InsufficientDiskSpaceError,
  assertDiskReserve,
  checkDiskReserve,
  computeDiskReserve,
  formatBytes,
  getFreeSpace,
  isDiskFullError,
  setDiskSpaceProbe,
} from './infra/disk-space.js';
export type { DiskReserveStatus, DiskSpaceInfo, DiskSpaceProbe } from './infra/disk-space.js';
export { createImportWriteService } from './importers/import-write-service.js';
export type { IImportWriteServiceExt, ImportWriteServiceOptions, LinkMLSchema, LinkMLClass, LinkMLSlot, LinkMLAttribute, LinkMLEnum, LinkMLPermissibleValue } from './importers/import-write-service.js';
export { buildMetamodelProfileMetadata } from './importers/profile-metadata.js';
export { computeFileDigest } from './importers/file-digest.js';
export { parseLinkMLSchema, composeProfileSchema } from './importers/linkml-parser.js';
export { createImporterOrchestrationService } from './importers/orchestration-service.js';
export type { IImporterOrchestrationService } from './importers/orchestration-service.js';
export { createImporterRegistry } from './importers/importer-registry.js';
export type { IImporterRegistry, CatalogImporterRegistry } from './importers/importer-registry.js';
export { createImporterCatalog, defaultImporterPackageDirs } from './importers/importer-catalog.js';
export type { IImporterCatalog, ImporterCatalogEntry, ImporterCatalogProblem } from './importers/importer-catalog.js';
export { createProvisioningService } from './importers/provisioning-service.js';
export type { IProvisioningService } from './importers/provisioning-service.js';
export { createImportCrossNsImpactService } from './importers/import-crossns-impact-service.js';
export type { IImportCrossNsImpactService } from './importers/import-crossns-impact-service.js';
export { createProfileRegistry } from './profiles/profile-registry.js';
export type { IProfileRegistry, AuthoredProfileDescriptor } from './profiles/profile-registry.js';
export { createBuiltInMetamodelRegistry } from './profiles/builtin-metamodel-registry.js';
export type { IBuiltInMetamodelRegistry, BuiltInMetamodelDescriptor } from './profiles/builtin-metamodel-registry.js';
export { createMappingRegistry } from './views/mapping-registry.js';
export type { IMappingRegistry, MappingDescriptor, AttributeShaper, RawRepresentativeRow, ShapedRepresentative } from './views/mapping-registry.js';
export { loadCatalog, resolveQuery, REPO_CATALOG_RELATIVE_PATH } from './views/query-catalog.js';
export type { ViewQueryCatalog, ResolvedQuery, CatalogEntrySource } from './views/query-catalog.js';
export { createViewService } from './views/view-service.js';
export type { IViewService } from './views/view-service.js';
export {
  loadPresentationCatalog, resolvePresentation, presentationForMetamodel,
  REPO_PRESENTATION_RELATIVE_PATH,
} from './views/presentation-catalog.js';
export type { PresentationCatalog, ResolvedPresentation, PresentationEntrySource } from './views/presentation-catalog.js';
export {
  registerBuiltInMappings,
  ARXML_MAPPING_ID,
  SYSML_V2_MAPPING_ID,
  SPHINX_NEEDS_MAPPING_ID,
  ARXML_QUERY_IDS,
  SYSML_V2_QUERY_IDS,
  SPHINX_NEEDS_QUERY_IDS,
} from './views/builtin-mappings.js';
export { createNamespaceService } from './namespaces/namespace-service.js';
export type { INamespaceService } from './namespaces/namespace-service.js';
export { createConnectionService } from './namespaces/connection-service.js';
export type { IConnectionService, WiringResult, ConnectionEntry } from './namespaces/connection-service.js';
export { createLayoutService, RESOLVERS, encodeLayoutId, decodeLayoutId } from './namespaces/layout-service.js';
export type { ILayoutService, ElementResolver, LayoutRecord, DiagramLayout } from './namespaces/layout-service.js';
export { createInstanceService } from './namespaces/instance-service.js';
export type { IInstanceService, ConceptInstanceData, RelationshipData } from './namespaces/instance-service.js';
export {
  ENGINE_NAMESPACE_PATTERN,
  NamespaceNotFoundError,
  createNamespaceRecord,
  engineNamespaceIdentifier,
  findEngineNamespace,
  inNamespace,
  loadNamespaceDirectory,
  namespaceSelector,
  requireEngineNamespace,
  verifyNamespaceInvariants,
} from './namespaces/engine-namespaces.js';
export type { NamespaceDirectory, NamespaceDirectoryEntry, NamespaceQueryRunner } from './namespaces/engine-namespaces.js';
export { createSafetyCommands } from './safety/safety-commands.js';
export type { ISafetyCommands, CreateMalfunctionParams, CreateTagParams, MalfunctionData,
  CreateRiskRatingParams, ReviewItemData, DeleteImpactPreview } from './safety/safety-commands.js';
export { createPersistorService, requireCompleteStore, computeNamespaceHashFromFiles } from './persistor/persistor.js';
export type { IPersistorService, StoreResult, LoadResult, LoadProgressEvent, OnLoadProgress, PersistorLoadParams, RepairManifestResult, Manifest } from './persistor/persistor.js';
export { buildSyncReport, formatSyncReport } from './workspace/sync-report.js';
export {
  classifyRiaData,
  evaluateSyncStates,
  describeUnusableManifest,
} from './workspace/sync-evaluation.js';
export type { RiaDataClassification, SyncEvaluation } from './workspace/sync-evaluation.js';
export {
  classifySyncState,
  planLoad,
  resolveOutcome,
} from './workspace/sync-state.js';
export type {
  SyncState,
  SyncDomain,
  SyncDomainKind,
  SyncHashes,
  DomainStateEntry,
  LoadPlan,
  SyncOutcome,
  DecisionReason,
} from './workspace/sync-state.js';
export {
  getPendingSyncDecision,
  setPendingSyncDecision,
} from './workspace/snapshot-baseline.js';
export {
  readSnapshotOrigin,
  writeSnapshotOrigin,
  originFromManifest,
  MANIFEST_ORIGIN_KEY,
} from './persistor/snapshot-origin.js';
export type { SnapshotOrigin } from './persistor/snapshot-origin.js';
export { createAutoSaveCoordinator, DEFAULT_AUTO_SAVE_DEBOUNCE_MS } from './persistor/auto-save-coordinator.js';
export type { IAutoSaveCoordinator, AutoSaveCoordinatorDeps, AutoSaveFlushResult } from './persistor/auto-save-coordinator.js';
export { createCommandDispatcher } from './dispatch/index.js';
export type { ICommandDispatcher, ServiceDependencies, ChannelMeta } from './dispatch/index.js';
export type { MutationScope } from './dispatch/channel-registry.js';
export { buildGraphQueryResult } from './dispatch/index.js';
export { ensureSourceConfigData } from './dispatch/index.js';
export { e } from './dispatch/index.js';
export { extractNodeName } from './dispatch/index.js';
export { resolveAncestorPath } from './dispatch/index.js';
// The single anchor rule for paths stored in import configs and on Source nodes,
// re-exported so hosts (the CLI) get it without depending on importer-sdk
// directly. See importer-sdk/src/config-paths.ts for the rule itself.
export { resolveWorkspacePath, toWorkspaceRelative, normalizeStoredPath } from '@riacore/importer-sdk';
export { createLoadGate, READ_ONLY_EXEMPTION_SET } from './dispatch/load-gating.js';
export type { LoadGate, GatedResult } from './dispatch/load-gating.js';
export { createDiffService } from './diff/diff-service.js';
export type { IDiffService, IThreeWayDiffService } from './diff/diff-service.js';
export { createMergeService } from './diff/merge-service.js';
export type { IMergeService } from './diff/merge-service.js';
export { REVIEW_PROFILE_BY_METAMODEL, resolveReviewProfile } from './llm/profile.js';
export { ReviewRunRegistry } from './llm/review-run-registry.js';
export type { WebContentsLike, ReviewRunEntry } from './llm/review-run-registry.js';
export {
  LlmSettingsStore,
  DEFAULT_LLM_SETTINGS,
  LLM_SETTINGS_FILENAME,
  LLM_CREDENTIALS_FILENAME,
} from './llm/llm-settings-store.js';
export type {
  SafeStorageLike,
  LlmSettingsStoreOptions,
} from './llm/llm-settings-store.js';
export {
  ExportSettingsStore,
  DEFAULT_EXPORT_SETTINGS,
  EXPORT_SETTINGS_FILENAME,
} from './settings/export-settings-store.js';
export type { ExportSettingsStoreOptions } from './settings/export-settings-store.js';
export { defaultUserDataDir, RIACORE_PRODUCT_NAME } from './settings/user-data-dir.js';
export {
  resolveRiacoreState,
  resolveUserDataDir,
  hostRiacoreState,
  canonicalInstallationDir,
  StateResolutionError,
  RIACORE_DISTRIBUTION_ID,
} from './settings/state-resolver.js';
export type { StateResolverInput, ResolvedState } from './settings/state-resolver.js';
export {
  ImporterEnablementStore,
  createImporterEnablementService,
  resolveImporterEnablement,
  IMPORTER_ENABLEMENT_FILENAME,
} from './importers/importer-enablement.js';
export type { ImporterEnablementService, ImporterEnablementGate, ImporterEnablementOptions } from './importers/importer-enablement.js';
// Plug-in folders, policy and approvals (importer plug-in plan WP16).
export {
  readDistributionPolicy,
  isBlockedByPolicy,
  readWorkspaceImporterSettings,
  workspaceIdentity,
  ImporterTrustStore,
  POLICY_FILE_NAME,
  TRUST_FILE_NAME,
  WORKSPACE_PLUGINS_DIR,
  WORKSPACE_IMPORTER_SETTINGS,
} from './importers/importer-policy.js';
export type { DistributionPolicy, ImporterApproval } from './importers/importer-policy.js';
export { scanImporterPlugins, resolveEffectiveStates, PACKAGE_EXTENSION } from './importers/importer-plugins.js';
export type { PluginRecord, PluginScan } from './importers/importer-plugins.js';
export { createLiveImporterRegistry, openWorkspaceRoot } from './importers/live-registry.js';
export { readCatalogEntry } from './importers/importer-catalog.js';
export { cachePackage, reverifyCacheEntry } from './importers/package-cache.js';
export {
  LLM_STREAM_CHANNEL,
  pushStreamEvent,
  consumePumpedStream,
} from './llm/llm-stream.js';
export type {
  StreamEventBody,
  PumpedTextChunk,
  PumpedUsage,
  PumpBedrockStreamResult,
  PumpLlmStreamArgs,
} from './llm/llm-stream.js';
export { createBedrockModel, createLanguageModel } from './llm/provider-factory.js';
export type { BedrockModelConfig } from './llm/provider-factory.js';
export {
  collectContextElements_swArxml,
  collectContextElements_sysml,
  SYSML_OWNS_ELEMENT_DESCENDANTS_QUERY,
} from './llm/context-collectors.js';
export type { ContextElementRef, ContextCollectorDeps } from './llm/context-collectors.js';
export { createHostImporterServices } from './importers/host-importers.js';
export type { HostImporterServices } from './importers/host-importers.js';
// Package verification for hosts that validate files (`ria importer validate`).
export { verifyPackage, PackageVerificationError } from '@riacore/importer-sdk/dist/package/index.js';
// Read-only query gate and budgets (importer plug-in plan WP19).
export {
  validateReadOnlyCypher,
  sideEffectProblem,
  createReadOnlyQueryGate,
  runReadOnlyQuery,
  ReadOnlyQueryError,
  DEFAULT_READ_ONLY_QUERY_BUDGET,
} from './db/read-only-query.js';
export type {
  ReadOnlyQueryBudget,
  ReadOnlyQueryGate,
  ReadOnlyQueryResult,
  ReadOnlyQueryOptions,
  ReadOnlyQueryQualification,
  ReadOnlyQueryMode,
  ReadOnlyCypherValidation,
  ReadOnlyQueryErrorCode,
} from './db/read-only-query.js';
export { createRecategorizationService } from './ucm/recategorization-service.js';
export type { CategorizationPreview } from './ucm/recategorization-service.js';

export { invalidSafetyRequest, preflightSafetyRequest, runSafetyRequest, validateSafetyOperations, resolveSafetyRefs, atomicSafetyChannels } from './safety/safety-request.js';
export type { SafetyOperation, SafetyRequestResult } from './safety/safety-request.js';

export { readSafetyRequestReceipt } from './safety/request-receipts.js';
