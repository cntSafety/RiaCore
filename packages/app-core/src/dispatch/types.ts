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
import type { IDbModule } from '../db/db-module.js';
import type { IWorkspaceService } from '../workspace/workspace-service.js';
import type { IImporterOrchestrationService } from '../importers/orchestration-service.js';
import type { IImporterRegistry } from '../importers/importer-registry.js';
import type { IProvisioningService } from '../importers/provisioning-service.js';
import type { IProfileRegistry } from '../profiles/profile-registry.js';
import type { INamespaceService } from '../namespaces/namespace-service.js';
import type { IConnectionService } from '../namespaces/connection-service.js';
import type { IInstanceService } from '../namespaces/instance-service.js';
import type { ISafetyCommands } from '../safety/safety-commands.js';
import type { IPersistorService } from '../persistor/persistor.js';
import type { IAutoSaveCoordinator } from '../persistor/auto-save-coordinator.js';
import type { IViewService } from '../views/view-service.js';
import type { IMappingRegistry } from '../views/mapping-registry.js';
import type { LoggerFactory } from '../infra/logger.js';
import type { NamespaceDiffResult, ThreeWayDiffResult, CheckAttributeEntry, CheckFinding } from '@riacore/app-contracts';
import type { IGitService } from '@riacore/git-service';
import type { LlmSettingsStore } from '../llm/llm-settings-store.js';
import type { CrossNsLinkSettingsStore } from '../settings/cross-ns-link-settings-store.js';
import type { ImporterEnablementService } from '../importers/importer-enablement.js';
import type { ExportSettingsStore } from '../settings/export-settings-store.js';
import type { WebContentsLike, ReviewRunRegistry } from '../llm/review-run-registry.js';
import type { LanguageModel } from 'ai';

/**
 * Server-side state stored between `checks.runCheck` and `checks.getPage` calls.
 * The full list of violation node IDs is captured once; attribute data is loaded
 * lazily per page.
 */
export interface CheckRunState {
  checkId: string;
  namespace: string;
  /** All violation node IDs in result order. */
  nodeIds: number[];
  /**
   * Ordered attribute entries (plain key string or {key: alias} object) for the
   * result table columns. Keys are used for DB lookup; aliases are displayed as
   * column headers in the UI.
   */
  attributes: CheckAttributeEntry[];
  /** Computed check explanations, preserved across result pages. */
  computedAttributes?: Record<number, Record<string, string>>;
  findings?: Record<number, CheckFinding[]>;
}

export interface ServiceDependencies {
  dbModule: IDbModule;
  workspaceService: IWorkspaceService;
  orchestration?: IImporterOrchestrationService;
  registry?: IImporterRegistry;
  provisioningService?: IProvisioningService;
  profileRegistry?: IProfileRegistry;
  namespaceService?: INamespaceService;
  connectionService?: IConnectionService;
  instanceService?: IInstanceService;
  safetyCommands?: ISafetyCommands;
  persistorService?: IPersistorService;
  /** View definition CRUD, evaluation, and materialization (docs/coreSpecs/RiaViews.md). */
  viewService?: IViewService;
  /** Mapping_Registry backing viewService's evaluate/materialize — resolves a view's `mapping` attribute. */
  mappingRegistry?: IMappingRegistry;
  /**
   * Per-operation loggers, supplied by the host.
   *
   * Required, deliberately. This replaced an optional `createLogger?` that
   * covered only the workspace logger, which meant every call site carried a
   * `deps.createLogger ? … : createImportLogger(…)` fallback — and the fallback
   * is what let three sites bypass injection unnoticed and write to stdout
   * regardless of the host. Making it required turns "route your logging
   * through the host" from a convention into a compile error.
   *
   * Hosts that want the historical file+console behaviour pass
   * `createFileLoggerFactory()`; the CLI passes one bound to `stderrLogSink`.
   */
  loggers: LoggerFactory;
  /** Git service for version control operations */
  gitService?: IGitService;
  /**
   * Auto_Save_Coordinator — keeps `ria-data/` in sync with the DB.
   *
   * The dispatcher calls `markDirty()` after any successful dispatch of a
   * channel that declares {@link ChannelMeta.mutates}, so no handler and no
   * renderer call site has to remember to save. Hosts that inject this get
   * auto-save for free, including the CLI.
   *
   * Optional so that unit tests and tools which only read the graph can build a
   * dependency set without a persistor. When absent, nothing is saved
   * automatically — which is correct for a read-only consumer but would be a
   * data-loss bug in an interactive host.
   *
   * @see packages/app-core/src/persistor/auto-save-coordinator.ts
   */
  autoSave?: IAutoSaveCoordinator;
  /** Short-lived CLI sessions acknowledge a mutation only after its scoped store. */
  awaitAutoSave?: boolean;
  /**
   * Persistent store for {@link LlmSettings} and the encrypted
   * Bedrock_Credentials blob. Injected by the host process so that
   * `Electron.safeStorage` and `app.getPath('userData')` stay scoped to
   * the Electron main process and never leak into worker / CLI code.
   *
   * Optional: the worker / CLI dispatchers leave this `undefined`; the
   * `llm.*` channel handlers are responsible for surfacing a clean error
   * when the store is missing.
   *
   * @see Requirement 11.2 — handler dependencies
   * @see Requirement 12.4 — credential boundary
   */
  llmSettingsStore?: LlmSettingsStore;
  /**
   * Persistent store for {@link CrossNsLinkSettings} — the preference
   * governing what the Imported Requirement picker does when a matched
   * element's namespace isn't connected yet. Injected by the host with
   * `app.getPath('userData')`, same placement rationale as {@link LlmSettingsStore}
   * but with no secrets, so no main-process interception is required.
   *
   * Optional: when absent, `crossNsLinkSettings.getSettings` falls back to
   * `DEFAULT_CROSS_NS_LINK_SETTINGS` and `crossNsLinkSettings.saveSettings` throws.
   */
  crossNsLinkSettingsStore?: CrossNsLinkSettingsStore;
  /**
   * Persistent store for {@link ExportSettings} — the report-export
   * preferences (currently whether the semi-quantitative risk-rating values
   * are written into exported reports). Injected by the host with
   * `app.getPath('userData')`, same placement rationale as
   * {@link CrossNsLinkSettingsStore}.
   *
   * Optional: when absent, `exportSettings.getSettings` falls back to
   * `DEFAULT_EXPORT_SETTINGS` and `exportSettings.saveSettings` throws.
   */
  exportSettingsStore?: ExportSettingsStore;
  /**
   * Importer enablement (plan WP13): the per-user disable store under the
   * host's settings directory, the default rule and the effective state of
   * every installed importer version. Hosts pass the same service to the
   * orchestration (`ImporterOrchestrationOptions.enablement`), so the
   * settings shown and the spawn checks agree.
   *
   * Optional: when absent, `importers.listSettings` reports every version as
   * enabled and `importers.setEnabled` throws.
   */
  importerEnablement?: ImporterEnablementService;
  /**
   * Test seam: a pre-built Vercel AI SDK `LanguageModel` to use instead of
   * constructing one from stored credentials. When set, the `llm.startReview`
   * handler skips the `createBedrockModel` call entirely.
   *
   * Production wiring leaves this `undefined`. Unit and property tests
   * inject a fake `LanguageModel` so the streaming pump can be exercised
   * without a live network call or real credentials.
   *
   * @see Requirement 11.2 — handler dependencies
   */
  llmModel?: LanguageModel;
  /**
   * Sink for one-way `llm.stream` push events.
   *
   * The Electron host injects the focused window's
   * {@link Electron.WebContents}; the CLI bridge injects an
   * `EventEmitter`-backed adapter; tests inject a `vi.fn()`-backed fake.
   * Optional because most handlers do not push events back to the
   * renderer; the `llm.startReview` handler is the only consumer today.
   *
   * Kept loose (`WebContentsLike`) so neither the worker nor the CLI
   * pulls in Electron types.
   *
   * @see Requirement 8.3, 11.2 — Stream events flow back to the renderer
   *      over a one-way push channel.
   */
  llmStreamSink?: WebContentsLike;
  /**
   * Override for the in-memory {@link ReviewRunRegistry}.
   *
   * Production wiring leaves this `undefined` and the
   * `registerLlmChannels` site instantiates one at module scope so the
   * `cancelReview` handler can reach in-flight runs registered by
   * earlier `startReview` invocations on the same dispatcher. Tests
   * substitute their own registry to inspect lifecycle transitions.
   *
   * @see Requirement 9.3, 9.5, 9.6
   */
  reviewRunRegistry?: ReviewRunRegistry;
  /**
   * Absolute path to the bundled `packages/profiles` directory used by
   * the FM_List loader (Requirement 14).
   *
   * Optional: when omitted the handler resolves the path the same way
   * `profile-registry.ts` does (walking up from `__dirname`). Tests
   * inject a fixture path so the loader can be driven through both
   * success and failure cases without touching the bundled file.
   *
   * @see Requirement 14.1, 14.2
   */
  profileRoot?: string;
}

export interface DispatchContext {
  /** Get cached containment rels for a metamodel, or query and cache them. */
  getContainmentRels(dbModule: IDbModule, metamodel: string): Promise<string[]>;
  /** Get cached hidden concept names for a metamodel, or query and cache them. */
  getHiddenConcepts(dbModule: IDbModule, metamodel: string): Promise<Set<string>>;
  /** Clear the containment cache. */
  clearContainmentCache(): void;
  /** Get the active import source ID. */
  getActiveImportSourceId(): string | null;
  /** Set the active import source ID. */
  setActiveImportSourceId(sourceId: string | null): void;

  // ── Diff result cache (server-side storage for paginated access) ──────────
  storeDiffResult(diffId: string, result: NamespaceDiffResult): void;
  getDiffResult(diffId: string): NamespaceDiffResult | undefined;
  storeThreeWayDiffResult(diffId: string, result: ThreeWayDiffResult): void;
  getThreeWayDiffResult(diffId: string): ThreeWayDiffResult | undefined;

  // ── Check run cache (server-side storage for paginated check results) ─────
  storeCheckRun(runId: string, state: CheckRunState): void;
  getCheckRun(runId: string): CheckRunState | undefined;
}
