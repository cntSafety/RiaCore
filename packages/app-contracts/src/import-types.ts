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
import type { ImporterConfigEnvelope } from './importer-config-envelope.js';
import type { ImporterPropertySchema } from './importer-properties.js';
import type { PendingImportPublication, SourceImporterStatus } from './importer-enablement-types.js';
import type { StoreResult } from './persistor-types.js';
export interface ImportSession {
  sessionId: string;
  runId: string;
  sourceId: string;
  namespace: string;
  metamodel: string;
  startedAt: string;
  triggeredBy: 'cli' | 'gui';
}

export interface BeginSessionParams {
  namespace: string;
  metamodel: string;
  sourceName: string;
  sourceType: string;
  /**
   * The config YAML's path in **stored form** — workspace-relative whenever the
   * file lives inside the workspace, which it does for every provisioned source.
   *
   * This is the value that gets persisted on the Source node, so it must not be
   * absolute: `ria-data/sourcemaster/RIA_SRC_Source.json` is committed, and an
   * absolute path there makes the workspace unusable on another machine (and
   * unusable even on the same machine from a different checkout). The caller
   * relativises at the orchestration boundary, where the workspace root is
   * known; the importer receives the absolute form in `initialize.configPath`.
   */
  configPath: string;
  configDigest: string;
  /**
   * Content digest of the metamodel the importer was built against.
   *
   * Content-addressed on purpose: the metamodel ships inside the application
   * (`packages/importers/*‍/importer-data/metamodel/`), so its *path* is a
   * property of the install, not of the workspace, and recording it would write
   * an absolute application path into a committed file. The digest identifies
   * the metamodel wherever it is installed.
   */
  metamodelDigest: string;
  triggeredBy: 'cli' | 'gui';
  importerVersion: string;
  /**
   * The schema identity this run writes (importer plug-in plan WP9), recorded
   * on the `ImportRun`. Absent for callers that register no identity.
   */
  schemaId?: string;
  namespaceRole: 'imported' | 'authored' | 'supervised_update_temp';
  namespaceOwningApplication: string;
  /**
   * The source's configuration envelope, stored as `config_data` on the
   * Source node (importer plug-in plan WP3).
   */
  configData?: ImporterConfigEnvelope;
  /**
   * The property schema the configuration was saved against. Stored with the
   * source as a snapshot, so the configuration stays describable when the
   * importer is missing or changes.
   */
  propertySchema?: ImporterPropertySchema;
  /**
   * When true, the write service will NOT overwrite config_data for existing
   * sources. Propagated from RunImportParams.preserveStoredConfigData.
   */
  preserveStoredConfigData?: boolean;
}

export interface ConceptBatch {
  concept: string;
  items: Array<{
    stablePath: string;
    attributes: Record<string, unknown>;
  }>;
}

export interface RelationshipBatch {
  relationship: string;
  items: Array<{
    sourceStablePath: string;
    targetStablePath: string;
    attributes?: Record<string, unknown>;
  }>;
}

export type NodeIdMap = Map<string, number>;

export interface ImportStats {
  conceptsCreated: number;
  relationshipsCreated: number;
  errors: number;
  filesProcessed: number;
  durationMs: number;
  boundaryNodesChecked?: number;
  orphanedBoundaryNodes?: number;
  modifiedBoundaryNodes?: number;
  /** The exact importer a run used and what it wrote (importer plug-in plan WP17). */
  provenance?: ImportRunProvenance;
}

/**
 * Which importer produced a run and what it wrote (proposal §2 "Workspace
 * importer record", plan WP17). Recorded on the run (in its stats) and, after
 * publication, as the source's last published provenance. A failed attempt
 * never changes the source's published provenance.
 */
export interface ImportRunProvenance {
  importerId: string;
  version: string;
  /** SHA-256 of the `.riaimporter` archive; null for a package built into the application. */
  digest: string | null;
  folder: 'installation' | 'workspace';
  builtIn: boolean;
  /** The linear metamodel version the run wrote. */
  metamodelVersion: number;
  /** The schema identity the run wrote (plan WP9); empty when none was registered. */
  schemaId: string;
  /** The staging generation that was published; empty for a run in place. */
  generationId: string;
}

export interface ImportRunSummary {
  runId: string;
  sourceId: string;
  namespace: string;
  metamodel: string;
  /**
   * `awaiting-confirmation` (plan WP13, decision D5): the run finished staging
   * but its importer was disabled while it ran, so it is not published until
   * the user confirms through `imports.confirmPublication`. The previous
   * import is unchanged meanwhile; `pendingPublication` says why.
   */
  status: 'completed' | 'failed' | 'awaiting-confirmation';
  stats: ImportStats;
  startedAt: string;
  completedAt: string;
  triggeredBy: 'cli' | 'gui';
  /** Present only with status `awaiting-confirmation`. */
  pendingPublication?: PendingImportPublication;
  impactReport?: ImpactReport;
  /**
   * What the core's batch validation at the importer boundary found (plan
   * WP8). Present only when an item was rejected, dropped or written with a warning.
   */
  validation?: ImportValidationSummary;
  /**
   * Timings of the publication that swapped the staged generation in (plan
   * WP12): the exclusive DB lock hold and the wall time per phase. Absent for
   * a run written in place (a Git update's scratch namespace).
   */
  publication?: {
    lockHeldMs: number;
    phaseMs: Record<string, number>;
    /**
     * The snapshot store of phase 5, when it ran: hosts run their post-store
     * steps (lifecycle state, the Git auto-commit hook) after it, as after a
     * `persistor.store`.
     */
    stored?: StoreResult;
  };
}

/** Findings of the core's batch validation for one run. Rule names are stable IDs. */
export interface ImportValidationSummary {
  /** Items not written because a rejecting rule found them. */
  rejectedItems: number;
  /** Items written with at least one warning. */
  warnedItems: number;
  /** Relationships dropped for an endpoint the run did not write, without failing it. */
  droppedItems: number;
  /** Findings that rejected an item, by rule. */
  rejected: Partial<Record<string, number>>;
  /** Findings on written items, by rule. */
  warnings: Partial<Record<string, number>>;
  /** A bounded sample of the findings. */
  diagnostics: ImportDiagnostic[];
  /** Findings beyond that sample. */
  diagnosticsDropped: number;
}

/**
 * The import the dispatcher is running (`imports.getActiveImport`).
 * `written` counts the rows acknowledged so far. A run writes a reserved
 * staging namespace until publication, so per-namespace statistics do not
 * show them; it is absent when the run has no held entry yet.
 */
export interface ActiveImportInfo {
  sourceId: string;
  written?: { concepts: number; relationships: number };
}

export interface ImportRunStatus {
  runId: string;
  status: 'running' | 'completed' | 'failed';
  progress?: ImportProgress;
  stats?: ImportStats;
}

export interface ImportProgress {
  phase: 'parsing' | 'metamodel' | 'namespace' | 'concepts' | 'relationships' | 'finalizing' | 'skipped';
  message: string;
  current?: number;
  total?: number;
}

export interface RunImportParams {
  configPath: string;
  workingDir: string;
  triggeredBy: 'cli' | 'gui';
  /** The source's configuration envelope — when provided, the YAML file is not read. */
  configData?: ImporterConfigEnvelope;
  /**
   * Optional namespace role override. Defaults to 'imported'.
   * Use 'supervised_update_temp' for supervised-update temporary namespaces
   * so they can be distinguished from regular imported namespaces and excluded
   * from normal user-facing views.
   */
  namespaceRole?: 'imported' | 'authored' | 'supervised_update_temp';
  /**
   * When true, the write service will NOT overwrite the stored config_data
   * on the Source node in the DB for existing sources.
   *
   * Use this for git-ref branch imports where configData.project_dir has been
   * temporarily remapped to a checkout directory and must NOT be persisted —
   * the source's canonical project_dir (already in the DB) must be preserved.
   */
  preserveStoredConfigData?: boolean;
  /**
   * Write the metamodel of this namespace (its registered name, version and,
   * for a generated schema, its source identity) instead of the metamodel the
   * run would choose for its own namespace. A Git update imports into a
   * scratch namespace and merges the result into the original one, so it
   * writes the original's metamodel (plan WP10).
   */
  metamodelOf?: string;
  onProgress?: (progress: { phase: string; message: string; current?: number; total?: number }) => void;
}

export interface ImportDiagnostic {
  level: 'info' | 'warning' | 'error';
  message: string;
  source?: string;
}

/** A SourceMaster source record — one per imported namespace in the DB. */
export interface ImportSourceInfo {
  sourceId: string;
  name: string;
  sourceType: string;
  targetNamespace: string;
  targetMetamodel: string;
  importerVersion: string;
  updatedAt: string;
  lastRunStatus: 'completed' | 'failed' | 'running' | null;
  lastRunAt: string | null;
  /** True when the saved DB config no longer matches the last successfully imported state. */
  configDirty: boolean;
  /** Branch name from which data was last imported via git ref. */
  lastImportBranch?: string;
  /** Commit hash from which data was last imported via git ref. */
  lastImportCommitId?: string;
  /**
   * Status of the source's importer (plan WP13). Absent when the host has no
   * enablement settings (tests), which means `ok`. Anything but `ok` gates
   * run, re-import and Git update; it never hides the namespace.
   */
  importerStatus?: SourceImporterStatus;
  /** One sentence naming the remedy, when `importerStatus` is not `ok`. */
  importerStatusMessage?: string;
}

/**
 * A source's stored configuration as the UI edits it (importer plug-in plan
 * WP4). Properties are keyed by the importer's property schema; the core
 * fields are named here. No field names an importer property.
 */
export interface ImportConfigView {
  sourceId: string;
  sourceType: string;
  namespace: string;
  sourceName: string;
  /**
   * Stored property values by schema key, as stored and editable: a path is
   * absolute or relative to the workspace root. An unset property with a
   * schema `default` shows that default; a `multiEnum` is a boolean map over
   * its options; an unset `globList` without a default is an empty list.
   */
  properties: Record<string, unknown>;
  /**
   * Each set `path` property resolved to an absolute filesystem path against
   * the workspace root. Derived and read-only — never sent back on save. The UI
   * uses this whenever it hands a path to a filesystem- or git-facing channel,
   * since the renderer has no working directory to resolve a relative value.
   */
  resolvedPaths: Record<string, string>;
  /** Absolute path to the YAML config file on disk (optional). */
  configPath?: string;
  /** Manifest ID of the importer the stored configuration is written for. */
  importerId?: string;
  /** Importer version recorded in the stored configuration envelope. */
  importerVersion?: string;
  /** Property-schema version the stored properties follow. */
  configVersion?: number;
  /** Validated saved schema for inspecting a configuration whose exact importer package is unavailable. */
  propertySchema?: ImporterPropertySchema;
  /** Present when configuration inspection is read-only; stored values are returned without migration or defaults. */
  readOnlyReason?: string;
}

export interface SaveImportConfigParams {
  sourceId: string;
  /** Fallback when the stored source records no source type. */
  sourceType?: string;
  namespace: string;
  sourceName: string;
  configPath?: string;
  /**
   * Property values by schema key. Every property the importer declares is
   * taken from here (absent or empty means unset); stored properties the
   * importer does not declare are always kept (plan WP3).
   */
  properties: Record<string, unknown>;
}

export interface RunFromSourceParams {
  sourceId: string;
  workingDir: string;
}


/** Params for exporting config from DB to YAML. */
export interface ExportConfigParams {
  sourceId: string;
  outputPath?: string;
}

/** Params for importing config from YAML into DB. */
export interface ImportConfigParams {
  sourceId: string;
  filePath: string;
}

/** A single node in the ARXML tree — flat representation. */
export interface ArxmlTreeNode {
  /** Stable unique identifier — the stable path (e.g. /Components/MySwc). */
  stable_path: string;
  /** AUTOSAR metamodel concept type (e.g. 'application_swc', 'ar_package'). */
  concept: string;
  /** stable_path of the parent node; null for top-level ar_package nodes. */
  parentId: string | null;
  /** All stored attributes for this node, including 'uuid' when present. */
  attributes: Record<string, unknown>;
}

/** Import run and source metadata shown in the viewer header. */
export interface ArxmlImportDetails {
  sourceId: string;
  sourceName: string;
  metamodelName: string;
  metamodelVersion: string;
  lastRunStatus: 'completed' | 'failed' | 'running' | null;
  lastRunAt: string | null;
  errorSummary?: string;
}

/** Full payload returned by imports.getArxmlTree. */
export interface ArxmlTreeData {
  sourceId: string;
  namespace: string;
  importDetails: ArxmlImportDetails;
  /** Flat array of all concept nodes; renderer builds hierarchy via parentId. */
  nodes: ArxmlTreeNode[];
}

/** Metadata about a cross-NS edge connecting a boundary node to an authored node. */
export interface AffectedEdge {
  relationship: string;
  metamodel: string;
  sourceNamespace: string;
  targetNamespace: string;
  authoredNodeId: number;
  authoredNamespace: string;
  authoredConcept: string;
  authoredName: string;
  /**
   * Stable identifier of the authored-side node (e.g. uuid for SAFETY_ANALYSIS).
   * Stored at snapshot time so reconnect can populate `source_external_id` /
   * `target_external_id` in the CrossNSRelationshipInstance attributes without
   * an extra DB round-trip.
   */
  authoredStableId: string;
}

/** A single boundary node captured before the namespace wipe. */
export interface BoundaryNodeSnapshot {
  stablePath: string;
  concept: string;
  attributes: Record<string, unknown>;
  affectedEdges: AffectedEdge[];
  /**
   * UCM categories of the imported node when the snapshot was taken; absent
   * when its namespace had no UCM categorization.
   */
  categories?: string[];
}

/** The pre-wipe capture of all boundary nodes for a namespace. */
export interface CrossNsSnapshot {
  namespace: string;
  boundaryNodes: BoundaryNodeSnapshot[];
  /** ISO timestamp of when the snapshot was taken. */
  capturedAt: string;
}

/** Hint for a probable rename when a uuid match is found in the new namespace. */
export interface PossibleRenameTarget {
  stablePath: string;
  nodeId: number;
}

/** A boundary node that no longer exists in the new namespace. */
export interface OrphanedEntry {
  stablePath: string;
  concept: string;
  attributes: Record<string, unknown>;
  affectedEdges: AffectedEdge[];
  possibleRenameTarget?: PossibleRenameTarget;
}

/** A boundary node that exists but has changed attributes. */
export interface ModifiedEntry {
  stablePath: string;
  concept: string;
  changedKeys: string[];
  oldAttributes: Record<string, unknown>;
  newAttributes: Record<string, unknown>;
  newNodeId: number;
  affectedEdges: AffectedEdge[];
}

/**
 * A boundary node whose new UCM categories differ from its previous ones and
 * no longer satisfy the category link policy of some of its links (UCM
 * proposal: the `category-changed` outcome). In `warn` mode those links are
 * reconnected and reported; in `enforce` mode they are not reconnected.
 */
export interface CategoryChangedEntry {
  stablePath: string;
  concept: string;
  newNodeId: number;
  /** Categories before the update (empty when the namespace was not categorized). */
  before: string[];
  after: string[];
  /** The links whose policy the new categories fail. */
  affectedEdges: AffectedEdge[];
  reconnected: boolean;
}

/** The structured impact report produced after re-import. */
export interface ImpactReport {
  namespace: string;
  runId: string;
  orphaned: OrphanedEntry[];
  modified: ModifiedEntry[];
  stableCount: number;
  /** Links whose imported endpoint changed category and fails its policy. */
  categoryChanged?: CategoryChangedEntry[];
}

/**
 * An orphaned entry enriched with the namespace it came from.
 * Returned by `imports.listOrphanedEntries` for display in the reconnect picker.
 */
export interface OrphanedEntryWithContext extends OrphanedEntry {
  /** The imported namespace the orphaned element belonged to (e.g. 'SafetySystem'). */
  importedNamespace: string;
  /** The run ID of the import that produced this orphan. */
  runId: string;
}

/** Scope for discovering reconnectable orphaned malfunctions from the live DB. */
export interface ListOrphanedEntriesParams {
  analysisNamespace?: string;
  targetNodeId?: number;
}

/** Result of imports.updateFromImportedBranch (UC-12 direct). */
export type UpdateFromImportedBranchResult =
  | { upToDate: true; branch: string; latestCommitId: string }
  | {
      upToDate: false;
      branch: string;
      latestCommitId: string;
      previousCommitId: string | undefined;
      runSummary: ImportRunSummary;
    };
