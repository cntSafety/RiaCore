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
import { createPersistorService, requireCompleteStore } from '../../persistor/persistor.js';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { afterImportPersisted } from './import-store-hooks.js';
import * as crypto from 'node:crypto';
import type { ImportSourceInfo, ImportConfigView, DiffSummary, NamespaceDiffResult, ArxmlTreeData, ImporterConfigEnvelope, ImporterPropertySchema } from '@riacore/app-contracts';
import { describeDiffSummaryCounts, isImporterConfigEnvelope, migrateImporterConfigEnvelope, pathPropertyKeys, propertySchemaProblems, validateImporterProperties } from '@riacore/app-contracts';
import { parse as parseYaml } from 'yaml';
import type { IGitService } from '@riacore/git-service';
import { normalizeStoredPath, resolveWorkspacePath, toWorkspaceRelative } from '@riacore/importer-sdk';
import type { createRegistry } from '../channel-registry.js';
import { e } from '../utils/cypher.js';
import { deleteNamespace } from '../../persistor/persistor-helpers.js';
import { createDiffService } from '../../diff/diff-service.js';
import { createImportLogger } from '../../infra/logger.js';
import type { IImporterRegistry } from '../../importers/importer-registry.js';
import { resolveDeclaredPaths } from '../../importers/generic-preflight.js';
import {
  configDataJson,
  configYaml,
  envelopeForInstalledImporter,
  importerNamedByDocument,
  mergeSchemaSnapshot,
  multiEnumMapWithDefaults,
  readConfigYamlText,
  readStoredConfigData,
  sourceConfigBinding,
  boundVersionOf,
  stringProperty,
  unknownImporterError,
  type SourceConfigBinding,
} from '../../importers/source-config.js';
import { compareImporterVersions } from '../../importers/importer-version.js';
import { namespaceFamilyVersion } from '../../importers/orchestration-service.js';
import { notReservedNamespace } from '../../namespaces/reserved-namespaces.js';
import { activeRuns, holdActiveRun } from '../../importers/active-runs.js';
import { dbModuleOwner } from '../../db/exclusive-scope.js';
import { findEngineNamespace, inNamespace } from '../../namespaces/engine-namespaces.js';
import { reservedNamespaceName } from '@riacore/app-contracts';
import type { IDbModule } from '../../db/db-module.js';

/**
 * Remove a Git update's scratch namespace with its source record and the
 * import runs of that source. Best-effort: the update has already succeeded or
 * failed by the time it runs, and the cleanup step at workspace open removes
 * any leftover by its role.
 */
async function discardScratchNamespace(dbModule: IDbModule, namespace: string): Promise<void> {
  try { await deleteNamespace(namespace, dbModule); } catch { /* best-effort */ }
  try {
    await dbModule.runQuery(
      `MATCH (r:RIA_SRC_ImportRun)-[:RIA_SRC_RUN_FOR]->(s:RIA_SRC_Source)
       WHERE s.target_namespace = $ns DETACH DELETE r`,
      { ns: namespace },
    );
    await dbModule.runQuery(
      `MATCH (s:RIA_SRC_Source) WHERE s.target_namespace = $ns DETACH DELETE s`,
      { ns: namespace },
    );
  } catch { /* best-effort */ }
}

// ── Source config helpers ──────────────────────────────────────────────────────

interface SourceConfigMeta {
  /**
   * The config YAML's path in **stored form**: workspace-relative whenever the
   * file lives inside the workspace, which it does for every provisioned source.
   *
   * Stored relative because this blob is exported to
   * `ria-data/sourcemaster/RIA_SRC_Source.json`, which is committed. Always read
   * it back through `getSourceConfigPath`, never directly — that resolves it
   * against the workspace root and passes a legacy absolute value through
   * unchanged, so workspaces written before this change keep working.
   */
  configPath?: string;
  configDigest?: string;
  /**
   * Content digest of the metamodel. There is deliberately no `metamodelPath`
   * companion — see `RETIRED_CONFIG_META_KEYS`.
   */
  metamodelDigest?: string;
  configDirty?: boolean;
  lastAppliedAt?: string;
  /** Branch or tag name from which the last successful git-based import was loaded. */
  lastImportBranch?: string;
  /** Full commit hash at the time of the last successful git-based import. */
  lastImportCommitId?: string;
  /**
   * Snapshot of the importer property schema the configuration was saved
   * against (importer plug-in plan WP3). Written with every configuration.
   */
  propertySchema?: unknown;
}

/**
 * Keys earlier versions wrote and that must now be removed on sight.
 *
 * Kept in sync with `RETIRED_CONFIG_META_KEYS` in
 * `importers/import-write-service.ts` — both functions write the same blob, so a
 * key retired in one and not the other comes back on the next write from the
 * other path. `metamodelPath` held an absolute path into the installed
 * application; nothing ever read it, and it made committed `ria-data/`
 * machine-specific.
 */
const RETIRED_CONFIG_META_KEYS = ['metamodelPath'] as const;

// ── Import git metadata file helpers ─────────────────────────────────────────

interface ImportGitMetadataSource {
  /** Absent when the import ran from a detached HEAD (no branch to record). */
  lastImportBranch?: string;
  lastImportCommitId: string;
  lastImportAt: string;
}

interface ImportGitMetadataFile {
  version: 1;
  sources: Record<string, ImportGitMetadataSource>;
}

function readImportGitMetadata(workingDir: string): ImportGitMetadataFile {
  const filePath = path.join(workingDir, 'ria-config', 'import-git-metadata.json');
  try {
    const raw = fs.readFileSync(filePath, 'utf-8');
    const parsed = JSON.parse(raw) as ImportGitMetadataFile;
    if (parsed && typeof parsed === 'object' && parsed.version === 1 && parsed.sources) {
      return parsed;
    }
    return { version: 1, sources: {} };
  } catch {
    return { version: 1, sources: {} };
  }
}

function writeImportGitMetadata(workingDir: string, data: ImportGitMetadataFile): void {
  const dir = path.join(workingDir, 'ria-config');
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  const filePath = path.join(dir, 'import-git-metadata.json');
  fs.writeFileSync(filePath, JSON.stringify(data, null, 2), 'utf-8');
}

/**
 * Records the branch and commit provenance for a source after a successful
 * git-based import. Updates both the DB source config meta and the
 * ria-config/import-git-metadata.json file.
 *
 * Pass `null` for `branch`/`commitId` to CLEAR the recorded value. Clearing
 * matters: stale provenance is not merely a wrong label on the card — it is the
 * input to `imports.updateFromImportedBranch`, which would otherwise keep
 * pulling from a branch the source is no longer pointed at.
 */
async function recordGitImportProvenance(
  dbModule: { runQuery(q: string, p?: Record<string, unknown>): Promise<Record<string, unknown>[]> },
  sourceId: string,
  branch: string | null,
  commitId: string | null,
  workingDir: string,
  fallbackConfigRaw: unknown,
): Promise<void> {
  // Import completion updates this metadata (including configDirty and
  // lastAppliedAt). Re-read it here rather than merging into the snapshot that
  // the import channel loaded before the import began.
  const currentRows = await dbModule.runQuery(
    `MATCH (s:RIA_SRC_Source) WHERE s.source_id = $sourceId RETURN s.config AS config`,
    { sourceId },
  );
  const currentConfigRaw = currentRows[0]?.config ?? fallbackConfigRaw;
  const newMeta = serializeSourceConfigMeta(currentConfigRaw, {
    lastImportBranch: branch,
    lastImportCommitId: commitId,
  });
  await dbModule.runQuery(
    `MATCH (s:RIA_SRC_Source) WHERE s.source_id = '${e(sourceId)}'
     SET s.config = '${e(newMeta)}'`,
  );

  // Update the JSON provenance file (best-effort — do not throw if it fails)
  try {
    const meta = readImportGitMetadata(workingDir);
    if (commitId === null) {
      delete meta.sources[sourceId];
    } else {
      meta.sources[sourceId] = {
        ...(branch !== null ? { lastImportBranch: branch } : {}),
        lastImportCommitId: commitId,
        lastImportAt: new Date().toISOString(),
      };
    }
    writeImportGitMetadata(workingDir, meta);
  } catch (err) {
    console.warn(`[recordGitImportProvenance] Failed to write import-git-metadata.json: ${String(err)}`);
  }
}

/**
 * Captures provenance for a plain import run, which reads the source's working
 * tree as-is rather than a caller-supplied ref. The branch is therefore whatever
 * is currently checked out, not what was recorded by an earlier branch-based run.
 *
 * Best-effort by design: a plain import must keep working for sources that are
 * not in a git repository at all, so every failure path clears the provenance
 * instead of throwing. This is the one behavioural difference from the ref-based
 * flows, which legitimately fail hard when git is unavailable.
 */
async function resolveWorkingTreeProvenance(
  deps: { gitService?: IGitService },
  projectDir: string,
): Promise<{ branch: string | null; commitId: string | null }> {
  let branch: string | null = null;
  let commitId: string | null = null;

  if (deps.gitService && projectDir) {
    const rootResult = await deps.gitService.getRepoRoot(projectDir);
    const gitRoot = rootResult.ok ? rootResult.data : null;
    if (gitRoot) {
      const branchResult = await deps.gitService.getCurrentBranch(gitRoot);
      // null on a detached HEAD — record the commit, leave the branch unset.
      if (branchResult.ok && branchResult.data) branch = branchResult.data;

      const commitResult = await deps.gitService.getCommit(gitRoot, branch ?? 'HEAD');
      if (commitResult.ok && commitResult.data) commitId = commitResult.data.hash;
    }
  }
  return { branch, commitId };
}

function parseSourceConfigMeta(raw: unknown): SourceConfigMeta {
  try {
    const parsed = JSON.parse(String(raw ?? '{}')) as SourceConfigMeta;
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

/**
 * Merges `patch` into the source's existing config meta so unrelated keys
 * (digests, configDirty, lastAppliedAt) survive.
 *
 * `undefined` means "leave untouched"; `null` means "remove the key". The two
 * are distinct on purpose — clearing stale git provenance requires actual
 * removal, and a caller omitting a field must not silently wipe it.
 */
function serializeSourceConfigMeta(
  raw: unknown,
  patch: { [K in keyof SourceConfigMeta]?: SourceConfigMeta[K] | null },
): string {
  const merged: Record<string, unknown> = { ...parseSourceConfigMeta(raw) };
  for (const [key, value] of Object.entries(patch)) {
    if (value === undefined) continue;
    if (value === null) delete merged[key];
    else merged[key] = value;
  }
  for (const key of RETIRED_CONFIG_META_KEYS) delete merged[key];
  return JSON.stringify(merged);
}

/** The absolute workspace root, or `''` when no workspace is open. */
async function currentWorkspaceRoot(
  deps: { workspaceService: { getStatus(): Promise<{ state: string; info?: { workingDir: string } }> } },
): Promise<string> {
  try {
    const status = await deps.workspaceService.getStatus();
    return status.state === 'open' ? status.info?.workingDir ?? '' : '';
  } catch {
    return '';
  }
}

/**
 * The config YAML's absolute path, resolved from whatever form is stored.
 *
 * Stored values are workspace-relative; `resolveWorkspacePath` returns an
 * absolute value verbatim, so a workspace written before paths were relativised
 * resolves unchanged and needs no migration.
 *
 * Returns the stored value as-is when no workspace root is available. That only
 * happens outside an open workspace, where there is nothing to anchor against
 * and every caller is about to fail on the path anyway.
 */
function getSourceConfigPath(
  row: Record<string, unknown>,
  workspaceRoot?: string,
): string | undefined {
  const stored = getStoredSourceConfigPath(row);
  if (stored === undefined) return undefined;
  return workspaceRoot ? resolveWorkspacePath(workspaceRoot, stored) : stored;
}

/** The raw stored form, without resolution. For writing the value back. */
function getStoredSourceConfigPath(row: Record<string, unknown>): string | undefined {
  const directPath = row['s.config_path'];
  if (typeof directPath === 'string' && directPath.length > 0) return directPath;
  if (directPath !== undefined && directPath !== null) {
    const coerced = String(directPath);
    if (coerced.length > 0) return coerced;
  }
  const meta = parseSourceConfigMeta(row['s.config']);
  return typeof meta.configPath === 'string' && meta.configPath.length > 0
    ? meta.configPath
    : undefined;
}

/**
 * The form a config path is persisted in: workspace-relative when the file is
 * inside the workspace, unchanged when there is no workspace root to anchor to.
 */
function toStoredConfigPath(workspaceRoot: string, configPath: string): string {
  return workspaceRoot ? toWorkspaceRelative(workspaceRoot, configPath) : configPath;
}

/** Resolve an existing envelope exactly; only legacy documents use a default version. */
function bindingForStoredConfig(registry: IImporterRegistry | undefined, sourceType: string, stored: unknown): SourceConfigBinding {
  let document = stored;
  if (typeof document === 'string') {
    try { document = JSON.parse(document); } catch { document = null; }
  }
  const named = importerNamedByDocument(document) ?? sourceType;
  const version = boundVersionOf(document);
  const binding = sourceConfigBinding(registry, named, version);
  if (!binding) throw unknownImporterError(version ? `${named}@${version}` : named);
  return binding;
}

/**
 * `workspaceRoot` resolves the stored (workspace-relative) config path to an
 * absolute one. It is optional so external callers compile unchanged, but every
 * caller that touches the filesystem with the returned `configPath` must pass
 * it — without it a relative value is resolved against the process working
 * directory by whatever does the eventual `fs` call.
 *
 * Two distinct conditions lead to the YAML re-hydration path below, and they are
 * deliberately not treated alike:
 *
 *   - **`config_data` absent** — normal. A freshly provisioned source has a
 *     config YAML but no serialized blob yet; re-hydrating from YAML is how the
 *     blob first comes into existence. Silent.
 *   - **`config_data` present but unparseable** — a defect, and logged at WARN.
 *     `config_data` is serialized DB state exported to
 *     `ria-data/sourcemaster/RIA_SRC_Source.json`, which is covered by
 *     `manifest.sourcemaster_hashes`. Re-hydrating from YAML and writing the
 *     result back would overwrite the corrupt record with a YAML-derived
 *     reconstruction, re-hash it, and leave no trace that anything was wrong —
 *     and `ria-config/` is not guaranteed to be committed, so the YAML is not a
 *     trustworthy recovery source. The fallback still runs (it is the only way
 *     forward from here), but the corruption becomes visible.
 */
export async function ensureSourceConfigData(
  dbModule: { runQuery(q: string, p?: Record<string, unknown>): Promise<Record<string, unknown>[]> },
  sourceId: string,
  row: Record<string, unknown>,
  missingConfigMessage: string,
  workspaceRoot?: string,
  registry?: IImporterRegistry,
): Promise<{ configData: ImporterConfigEnvelope; configPath?: string; binding: SourceConfigBinding }> {
  const configDataRaw = row['s.config_data'] ? String(row['s.config_data']) : '';
  const fallback = { namespace: String(row['s.target_namespace'] ?? ''), sourceName: String(row['s.name'] ?? '') };
  if (configDataRaw) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(configDataRaw);
    } catch (error) {
      // `console.warn`, not a workspace logger, and that is a considered choice:
      // this function takes a structural `dbModule`, not `ServiceDependencies`,
      // so neither `deps.loggers` nor `openWorkspaceLogger(deps)` is reachable
      // from inside it. Threading one in means an extra parameter passed at all
      // five call sites — one of which is `imports.getConfig`, a read the
      // renderer issues every time the config drawer opens — and
      // `deps.loggers.workspace()` is eager: it mkdirs, opens a write stream,
      // emits a "logger started" line and prunes the log directory on
      // construction. Paying that on every config read to carry a line that
      // fires only on corruption is the wrong trade. `console.warn` goes to
      // stderr, so the CLI's stdout JSON contract is unaffected — see
      // CoreArchPrinciples.md §Logger creation rules, which sanctions
      // console.warn for genuine fail-safe paths.
      console.warn(
        `[ImportConfig] Source '${sourceId}' has a config_data value that is not valid JSON ` +
        `(${error instanceof Error ? error.message : String(error)}). This is serialized DB state ` +
        `covered by manifest.sourcemaster_hashes, so the record in ria-data/sourcemaster/ is ` +
        `corrupt. Re-hydrating from the config YAML and overwriting it; verify the result and ` +
        `re-run 'persistor store'.`,
      );
      // Fall through to YAML re-hydration below.
    }
    if (parsed !== undefined) {
      // The stored record is an envelope, or a flat blob written before the
      // envelope. A flat blob is converted in memory here; the load-time
      // conversion and the next write persist it.
      // The source's bound version (plan WP17), not the newest installed one.
      const binding = bindingForStoredConfig(registry, String(row['s.source_type'] ?? ''), parsed);
      const { envelope } = readStoredConfigData(configDataRaw, binding, fallback);
      return { configData: envelope, configPath: getSourceConfigPath(row, workspaceRoot), binding };
    }
  }

  const configPath = getSourceConfigPath(row, workspaceRoot);
  if (!configPath || !fs.existsSync(configPath)) {
    throw new Error(missingConfigMessage);
  }

  let yamlText: string;
  try {
    yamlText = fs.readFileSync(configPath, 'utf-8');
  } catch {
    throw new Error(missingConfigMessage);
  }
  const binding = bindingForStoredConfig(registry, String(row['s.source_type'] ?? ''), parseYaml(yamlText));
  let configData: ImporterConfigEnvelope;
  try {
    ({ envelope: configData } = readConfigYamlText(yamlText, binding, fallback));
  } catch {
    throw new Error(missingConfigMessage);
  }

  // Persist the relative form; keep the absolute one for the return value, which
  // callers hand to the orchestration service and to `fs`.
  const storedConfigPath = toStoredConfigPath(workspaceRoot ?? '', configPath);
  const sourceMetaJson = serializeSourceConfigMeta(row['s.config'], {
    configPath: storedConfigPath,
    propertySchema: binding.schema,
  });
  const now = new Date().toISOString();
  await dbModule.runQuery(
    `MATCH (s:RIA_SRC_Source) WHERE s.source_id = '${e(sourceId)}'
     SET s.config_data = '${e(configDataJson(configData))}',
         s.config_path = '${e(storedConfigPath)}',
         s.config = '${e(sourceMetaJson)}',
         s.updated_at = '${e(now)}'`,
  );

  return { configData, configPath, binding };
}

function parseAttributes(raw: unknown): Record<string, unknown> {
  try {
    return JSON.parse(String(raw ?? '{}')) as Record<string, unknown>;
  } catch {
    return {};
  }
}

/**
 * Parse a configuration file the user imports into a source: an envelope or a
 * flat legacy file. Refuses a file for another importer or bound version,
 * and malformed property values; missing required values
 * are accepted, because readiness is reported separately.
 */
export function parseImportedConfigYaml(
  text: string,
  binding: SourceConfigBinding,
  fallback: { namespace?: string; sourceName?: string },
  registry?: IImporterRegistry,
): ImporterConfigEnvelope {
  let parsedDoc: unknown;
  try {
    parsedDoc = parseYaml(text);
  } catch (err) {
    throw new Error(`Failed to parse YAML: ${err instanceof Error ? err.message : String(err)}`);
  }
  const named = importerNamedByDocument(parsedDoc);
  if (named) {
    const namedBinding = sourceConfigBinding(registry, named);
    if (namedBinding && namedBinding.importer.id !== binding.importer.id) {
      throw new Error(`The file configures importer '${namedBinding.importer.id}', but this source uses '${binding.importer.id}'.`);
    }
  }
  let envelope: ImporterConfigEnvelope;
  try {
    ({ envelope } = readConfigYamlText(text, binding, fallback));
  } catch (err) {
    throw new Error(`Failed to parse YAML: ${err instanceof Error ? err.message : String(err)}`);
  }
  if (envelope.importer.version && envelope.importer.version !== binding.importer.version) {
    throw new Error(`The file configures importer version ${envelope.importer.version}, but this source is bound to ${binding.importer.version}. ` +
      'Change the source version with imports.setVersion (ria import set-version) before importing its configuration.');
  }
  const installed = envelopeForInstalledImporter(envelope, binding).envelope;
  const malformed = validateImporterProperties(binding.schema, installed.properties).errors
    .filter((err) => err.kind !== 'required' && err.kind !== 'constraint');
  if (malformed.length > 0) {
    throw new Error(`The configuration has invalid values: ${malformed.map((err) => err.message).join('; ')}`);
  }
  return installed;
}

// ── Channel registration ───────────────────────────────────────────────────────

// ── Git-ref checkout helper ────────────────────────────────────────────────────

/**
 * Validates that an absolute path is within the given repo root.
 * Returns the POSIX-relative path (forward slashes, no leading `..`).
 */
function requireWithinRepo(absPath: string, repoDir: string, label: string): string {
  let rel = path.relative(repoDir, absPath);
  if (rel.startsWith('..') || path.isAbsolute(rel)) {
    try {
      // Git may return a long Windows path while TEMP uses its 8.3 alias.
      // Canonicalize existing paths before declaring them to be unrelated.
      rel = path.relative(fs.realpathSync.native(repoDir), fs.realpathSync.native(absPath));
    } catch {
      // Preserve the original relative path so the normal validation below
      // produces the existing actionable error.
    }
  }
  if (rel.startsWith('..') || path.isAbsolute(rel)) {
    throw new Error(
      `${label} '${absPath}' is not within the git repository at '${repoDir}'. ` +
      `Only source files inside the repository can be loaded from a git ref.`,
    );
  }
  // Normalize to POSIX separators for git compatibility; use '.' when the
  // path is the repo root itself (rel === '') to avoid an empty pathspec.
  const posix = rel.replace(/\\/g, '/');
  return posix === '' ? '.' : posix;
}

/**
 * Checks out the source files at a specific git ref to a temporary directory,
 * and returns the configuration envelope with its path properties remapped to
 * that temp dir.
 *
 * The git repository is auto-detected from the import source's `project_dir`
 * by walking up the directory tree to find a `.git` directory. This means
 * the source data may live in a completely different repository from the RIA
 * workspace — both layouts are supported:
 *   - Source data in a separate repo (external project repo)
 *   - Source data in the same repo as the RIA workspace
 *
 * Every `path` property the importer declares and the configuration sets is
 * checked out and remapped (plan WP3: by schema, not by a list of field
 * names). All path operations (sparse-checkout patterns, temp-dir remapping)
 * are performed relative to the auto-detected repository root.
 */
async function checkoutSourceToRef(
  gitService: IGitService,
  ref: string,
  configData: ImporterConfigEnvelope,
  binding: SourceConfigBinding,
  workspaceRoot: string,
): Promise<{ overriddenConfigData: ImporterConfigEnvelope; checkedOutTempDir: string; gitRoot: string }> {
  const configuredProjectDir = stringProperty(configData, 'project_dir') ?? '';

  if (!configuredProjectDir) {
    throw new Error(`Source has no file paths (project_dir) configured — cannot load from a git ref.`);
  }

  // Git needs real filesystem paths: resolve the workspace-relative config
  // values to absolute before any repo-root discovery or containment check.
  const projectDir = resolveWorkspacePath(workspaceRoot, configuredProjectDir);

  // Discover the git repository that owns the source data by starting at
  // project_dir and walking up. This is the key design principle: the repo
  // is determined by the source data location, not the workspace config.
  const repoRootResult = await gitService.getRepoRoot(projectDir);
  if (!repoRootResult.ok || !repoRootResult.data) {
    throw new Error(
      `The import source data at '${projectDir}' is not inside a git repository. ` +
      `Branch-based updates require the source data to be tracked in git.`,
    );
  }
  const gitRoot = repoRootResult.data;

  // project_dir first, then the other declared path properties in schema order.
  const pathKeys = ['project_dir', ...pathPropertyKeys(binding.schema).filter((k) => k !== 'project_dir')];
  const relativeByKey = new Map<string, string>();
  for (const key of pathKeys) {
    const value = stringProperty(configData, key);
    if (!value) continue;
    const absolute = key === 'project_dir' ? projectDir : resolveWorkspacePath(workspaceRoot, value);
    relativeByKey.set(key, requireWithinRepo(absolute, gitRoot, key));
  }
  const pathsToCheckout = [...relativeByKey.values()];

  const checkoutResult = await gitService.checkoutCommitToTemp({
    repoDir: gitRoot,
    commitHash: ref,
    paths: pathsToCheckout,
  });
  if (!checkoutResult.ok) {
    if (checkoutResult.error.kind === 'paths-not-found') {
      throw new Error(
        `The source data files were not found on branch/ref '${ref}'. ` +
        `The paths configured for this import source do not exist on this branch. ` +
        `Please verify that the source files were committed to this branch.`,
      );
    }
    throw new Error(checkoutResult.error.message);
  }
  const tempDir = checkoutResult.data;

  const remapAbs = (relPosixPath: string): string => path.join(tempDir, relPosixPath);
  const properties = { ...configData.properties };
  for (const [key, rel] of relativeByKey) properties[key] = remapAbs(rel);

  return {
    overriddenConfigData: { ...configData, properties },
    checkedOutTempDir: tempDir,
    gitRoot,
  };
}

/**
 * Live written counts of the held run for `sourceId` (`<type>::<namespace>`),
 * read from the in-memory active-run registry — no database query. A Git
 * update holds its scratch namespace for the original target and runs the
 * import with the scratch namespace as target, so the inner run is followed.
 */
function activeImportWritten(
  db: IDbModule,
  sourceId: string,
): { concepts: number; relationships: number } | undefined {
  const separator = sourceId.indexOf('::');
  if (separator < 0) return undefined;
  const target = sourceId.slice(separator + 2);
  const runs = activeRuns(dbModuleOwner(db)).filter((r) => r.phase === 'running');
  const outer = runs.find((r) => r.target === target);
  if (!outer) return undefined;
  const inner = outer.namespace ? runs.find((r) => r.target === outer.namespace) : undefined;
  return (inner ?? outer).written;
}

/**
 * Register import channels.
 */
export function registerImportChannels(
  registry: ReturnType<typeof createRegistry>,
): void {
  // ── imports.run ──────────────────────────────────────────────────────────────
  // Default views for the imported namespace are seeded inside
  // `orchestration.runImport` itself, not here: the CLI calls that service
  // directly and never reaches this handler.
  registry.register('imports.run', async (payload, deps, _ctx) => {
    if (!deps.orchestration) throw new Error('Import orchestration not configured');
    const result = await deps.orchestration.runImport(payload);
    if (!result.ok) throw new Error(result.error);
    await afterImportPersisted(deps, payload.workingDir, result.data);
    return result.data;
  }, { mutates: 'namespace', requiresWorkspace: true, category: 'imports' });

  // ── imports.getStatus ────────────────────────────────────────────────────────
  registry.register('imports.getStatus', async (payload, deps, _ctx) => {
    if (!deps.orchestration) return null;
    return deps.orchestration.getImportStatus(payload?.runId ?? '');
  }, { requiresWorkspace: true, category: 'imports' });

  // ── imports.listSources ──────────────────────────────────────────────────────
  // Excludes sources that target a supervised_update_temp namespace so that
  // transient supervised-update artefacts are never shown in the source list.
  // Uses a property-based namespace lookup (not an edge traversal) so the check
  // remains correct even if the RIA_SRC_TARGETS_NS edge was removed by a
  // DETACH DELETE on the namespace node during cleanup.
  registry.register('imports.listSources', async (_payload, deps, _ctx) => {
    const sourceRows = await deps.dbModule.runQuery(
      `MATCH (s:RIA_SRC_Source)
       WHERE ${notReservedNamespace('s.target_namespace')}
         AND NOT EXISTS {
         MATCH (ns:RIA_UNIV_Namespace)
         WHERE ns.name = s.target_namespace
           AND ns.namespace_role = 'supervised_update_temp'
       }
       RETURN s.source_id AS sourceId,
              s.name AS name,
              s.source_type AS sourceType,
              s.target_namespace AS targetNamespace,
              s.target_metamodel AS targetMetamodel,
              s.importer_version AS importerVersion,
              s.updated_at AS updatedAt,
              s.config AS config,
              s.config_data AS configData`,
    );

    const runRows = await deps.dbModule.runQuery(
      `MATCH (r:RIA_SRC_ImportRun)-[:RIA_SRC_RUN_FOR]->(s:RIA_SRC_Source)
       RETURN s.source_id AS sourceId,
              r.status AS status,
              r.completed_at AS completedAt
       ORDER BY r.started_at DESC`,
    );

    const latestRun = new Map<string, { status: string; completedAt: string }>();
    for (const r of runRows) {
      const sid = String(r.sourceId ?? '');
      if (!latestRun.has(sid)) {
        latestRun.set(sid, { status: String(r.status ?? ''), completedAt: String(r.completedAt ?? '') });
      }
    }

    // The importer's status per source (plans WP13, WP16, WP17). A source is
    // bound to one exact version (its envelope's importer.version); its status is
    // that version's effective state, `missing` when that version is not
    // installed, or an offer (newer-version-available, metamodel-update-available).
    // A package that is installed
    // but unusable reports why (blocked by policy, conflicted); without any
    // package for its source type the status is `missing`.
    const statusRoot = (await currentWorkspaceRoot(deps)) || null;
    const entries = deps.importerEnablement ? await deps.importerEnablement.list(undefined, statusRoot) : null;
    const scan = deps.importerEnablement && entries ? deps.importerEnablement.scan(statusRoot) : null;
    const importerStatusOf = async (sourceType: string, boundVersion: string, namespace: string): Promise<Pick<ImportSourceInfo, 'importerStatus' | 'importerStatusMessage'>> => {
      if (!entries || !scan) return {};
      const descriptor = scan.registry.findBySourceType(sourceType);
      if (!descriptor?.id) {
        const unusable = scan.records.filter((r) => r.names.includes(sourceType) && r.status !== 'usable');
        const status = unusable.find((r) => r.status === 'blocked-by-policy') ? 'blocked-by-policy'
          : unusable.find((r) => r.status === 'conflicted') ? 'conflicted' : null;
        const reason = deps.importerEnablement?.unavailableReason?.(statusRoot, { sourceType });
        return status
          ? { importerStatus: status, importerStatusMessage: reason ?? `The importer for '${sourceType}' cannot be used.` }
          : { importerStatus: 'missing', importerStatusMessage: reason ?? `No installed importer serves source type '${sourceType}'.` };
      }
      const versions = entries.filter((e) => e.importerId === descriptor.id);
      // Plan WP17: a bound source is judged by exactly its version.
      const entry = boundVersion
        ? versions.find((e) => e.version === boundVersion && e.state.enabled) ?? versions.find((e) => e.version === boundVersion)
        : versions.find((e) => e.version === descriptor.version);
      if (!entry) {
        return {
          importerStatus: 'missing',
          importerStatusMessage: boundVersion
            ? `The source is bound to ${descriptor.id}@${boundVersion}, which is not installed (installed: ${versions.map((e) => e.version).join(', ')}).`
            : `No installed importer serves source type '${sourceType}'.`,
        };
      }
      const state = entry.state;
      if (state.enabled) {
        // Plan WP17: offers, never changes. A newer enabled version, then a
        // newer metamodel version the bound one writes.
        const newer = versions
          .filter((e) => e.state.enabled && compareImporterVersions(e.version, entry.version) > 0)
          .sort((a, b) => compareImporterVersions(b.version, a.version))[0];
        if (newer) {
          return {
            importerStatus: 'newer-version-available',
            importerStatusMessage: `Importer ${newer.importerId}@${newer.version} is installed; this source keeps ${entry.version} until you change it.`,
          };
        }
        const catalogEntry = scan.catalog.findVersion(entry.importerId, entry.version);
        if (catalogEntry) {
          const current = await namespaceFamilyVersion(deps.dbModule, catalogEntry, namespace).catch(() => null);
          const newest = catalogEntry.manifest.metamodel.version;
          if (current !== null && newest > current) {
            return {
              importerStatus: 'metamodel-update-available',
              importerStatusMessage: `${catalogEntry.manifest.metamodel.name} version ${newest} is available; the namespace keeps version ${current} until you update it.`,
            };
          }
        }
        return { importerStatus: 'ok' };
      }
      const status = state.reason === 'blocked-by-policy' || state.reason === 'awaiting-approval' || state.reason === 'conflicted'
        ? state.reason : 'disabled';
      return { importerStatus: status, ...(state.message ? { importerStatusMessage: state.message } : {}) };
    };

    const statuses = await Promise.all(sourceRows.map((r) => importerStatusOf(
      String(r.sourceType ?? ''), boundVersionOf(r.configData) ?? String(r.importerVersion ?? ''), String(r.targetNamespace ?? ''),
    )));
    return sourceRows.map((r, index): ImportSourceInfo => {
      const run = latestRun.get(String(r.sourceId ?? ''));
      const sourceMeta = parseSourceConfigMeta(r.config);
      return {
        ...statuses[index],
        sourceId:        String(r.sourceId ?? ''),
        name:            String(r.name ?? ''),
        sourceType:      String(r.sourceType ?? ''),
        targetNamespace: String(r.targetNamespace ?? ''),
        targetMetamodel: String(r.targetMetamodel ?? ''),
        importerVersion: String(r.importerVersion ?? ''),
        updatedAt:       String(r.updatedAt ?? ''),
        lastRunStatus:   (run?.status as ImportSourceInfo['lastRunStatus']) ?? null,
        lastRunAt:       run?.completedAt || null,
        configDirty:         sourceMeta.configDirty === true,
        lastImportBranch:   typeof sourceMeta.lastImportBranch === 'string' ? sourceMeta.lastImportBranch : undefined,
        lastImportCommitId: typeof sourceMeta.lastImportCommitId === 'string' ? sourceMeta.lastImportCommitId : undefined,
      };
    });
  }, { requiresWorkspace: true, category: 'imports' });

  // ── imports.getConfig ────────────────────────────────────────────────────────
  // The renderer's view of the stored envelope: core fields by name, the
  // importer's properties by schema key (WP4 retired the per-field view).
  registry.register('imports.getConfig', async (payload, deps, _ctx) => {
    const { sourceId } = payload;
    const rows = await deps.dbModule.runQuery(
      `MATCH (s:RIA_SRC_Source) WHERE s.source_id = $sourceId
       RETURN s.config_data, s.name, s.target_namespace, s.source_type, s.config_path, s.config`,
      { sourceId },
    );
    if (!rows.length) throw new Error(`No source found: ${sourceId}`);
    const row = rows[0];
    // Resolved before the ensure call, which needs it to turn the stored
    // relative config path back into an absolute one.
    const workspaceRoot = await currentWorkspaceRoot(deps);
    let stored: unknown;
    try { stored = JSON.parse(String(row['s.config_data'] ?? '')); } catch { /* ordinary recovery handles corrupt records */ }
    if (isImporterConfigEnvelope(stored) && stored.importer.version
      && !sourceConfigBinding(deps.registry, stored.importer.id, stored.importer.version)) {
      // A missing package cannot describe or migrate this source. Its saved
      // values and schema still support inspection and explicit version recovery.
      const snapshot = parseSourceConfigMeta(row['s.config']).propertySchema;
      let propertySchema: ImporterPropertySchema | undefined;
      try {
        if (propertySchemaProblems(snapshot as ImporterPropertySchema).length === 0) propertySchema = snapshot as ImporterPropertySchema;
      } catch { /* damaged snapshots fall back to raw stored values */ }
      const configPath = getSourceConfigPath(row, workspaceRoot);
      return {
        sourceId, sourceType: String(row['s.source_type'] ?? ''),
        namespace: stored.core.namespace, sourceName: stored.core.source_name ?? stored.core.namespace,
        properties: stored.properties, resolvedPaths: {},
        importerId: stored.importer.id, importerVersion: stored.importer.version, configVersion: stored.configVersion,
        ...(propertySchema ? { propertySchema } : {}), ...(configPath ? { configPath } : {}),
        readOnlyReason: `Importer ${stored.importer.id}@${stored.importer.version} is not available. ` +
          'This configuration is read-only; install that exact version or change the source version through the version-change preview.',
      } satisfies ImportConfigView;
    }
    const { configData, configPath, binding } = await ensureSourceConfigData(
      deps.dbModule, sourceId, row,
      `Source '${sourceId}' has no config_data. Re-provision or use 'config import' to load configuration.`,
      workspaceRoot, deps.registry,
    );
    // Shown in the installed importer's property layout. A configuration saved
    // by a newer importer is shown as stored; saving it is refused.
    const envelope = migrateImporterConfigEnvelope(configData, binding.schema).envelope;
    const properties: Record<string, unknown> = { ...envelope.properties };
    for (const p of binding.schema.properties) {
      const value = properties[p.key];
      if (p.type === 'multiEnum') {
        // A boolean map over the options; declared default options show as
        // set for keys the stored map does not mention.
        properties[p.key] = multiEnumMapWithDefaults(value, p);
      } else if (p.type === 'globList' || p.type === 'stringList') {
        if (!Array.isArray(value)) properties[p.key] = Array.isArray(p.default) ? p.default.map(String) : [];
      } else if (value === undefined && p.default !== undefined) {
        properties[p.key] = p.default;
      }
    }

    // Each set path property resolved once, here, so the renderer can hand a
    // real filesystem path to git/fs channels. The stored values are returned
    // unchanged alongside for editing.
    const resolvedPaths = workspaceRoot ? resolveDeclaredPaths(binding.schema, properties, workspaceRoot) : {};

    const view: ImportConfigView = {
      sourceId,
      sourceType:    String(row['s.source_type'] ?? binding.sourceType),
      namespace:     envelope.core.namespace || String(row['s.target_namespace'] ?? ''),
      sourceName:    envelope.core.source_name || String(row['s.name'] ?? ''),
      properties,
      resolvedPaths,
      importerId:    envelope.importer.id,
      importerVersion: envelope.importer.version,
      configVersion: envelope.configVersion,
      ...(configPath ? { configPath } : {}),
    };
    return view;
  }, { requiresWorkspace: true, category: 'imports' });

  // ── imports.saveConfig ───────────────────────────────────────────────────────
  // Merges the submitted values into the stored envelope: every property the
  // importer declares is taken from the request's `properties` by key (absent
  // means unset), and every other stored property is kept, so a save never
  // drops a value the form does not show.
  registry.register('imports.saveConfig', async (payload, deps, _ctx) => {
    const params = payload;
    const rows = await deps.dbModule.runQuery(
      `MATCH (s:RIA_SRC_Source) WHERE s.source_id = $sourceId
       RETURN s.config AS config, s.config_data AS configData, s.source_type AS sourceType`,
      { sourceId: params.sourceId },
    );
    if (!rows.length) throw new Error(`No source found: ${params.sourceId}`);
    const sourceType = String(rows[0].sourceType || params.sourceType || '');
    // A save keeps the source's bound version (plan WP17).
    const binding = bindingForStoredConfig(deps.registry, sourceType, rows[0].configData);

    let stored: ImporterConfigEnvelope = {
      importer: { ...binding.importer },
      configVersion: binding.configVersion,
      core: { namespace: params.namespace, source_name: params.sourceName },
      properties: {},
    };
    const storedRaw = rows[0].configData ? String(rows[0].configData) : '';
    if (storedRaw) {
      try {
        stored = readStoredConfigData(storedRaw, binding).envelope;
      } catch {
        // A corrupt record is replaced by the submitted values, as before.
      }
    }
    const base = envelopeForInstalledImporter(stored, binding).envelope;

    // Store path fields exactly as entered, normalising separators only. Whether
    // a path is relative or absolute is the user's choice, decided when they pick
    // a folder (the picker returns a workspace-relative path) or when they type
    // one. Saving must never re-anchor it. An empty path is unset.
    const properties = { ...base.properties };
    const submittedProperties = params.properties ?? {};
    for (const p of binding.schema.properties) {
      let value = submittedProperties[p.key];
      if (p.type === 'path' && typeof value === 'string') value = normalizeStoredPath(value) || undefined;
      if (value === undefined || value === null) delete properties[p.key];
      else properties[p.key] = value;
    }
    const envelope: ImporterConfigEnvelope = {
      ...base,
      core: { namespace: params.namespace, source_name: params.sourceName },
      properties,
    };

    // `params.configPath` arrives absolute — `imports.getConfig` resolves it for
    // the renderer. Persist the relative form so the round trip through the UI
    // does not reintroduce an absolute path into committed ria-data/.
    const workspaceRoot = await currentWorkspaceRoot(deps);
    const storedConfigPath = params.configPath
      ? toStoredConfigPath(workspaceRoot, params.configPath)
      : undefined;

    const sourceMetaJson = serializeSourceConfigMeta(rows[0].config, {
      configPath: storedConfigPath,
      configDirty: true,
      propertySchema: binding.schema,
    });

    const configPathSet = storedConfigPath
      ? `,\n             s.config_path = '${e(storedConfigPath)}'`
      : '';

    const now = new Date().toISOString();
    await deps.dbModule.runQuery(
      `MATCH (s:RIA_SRC_Source) WHERE s.source_id = '${e(params.sourceId)}'
       SET s.config_data = '${e(configDataJson(envelope))}',
           s.config = '${e(sourceMetaJson)}',
           s.name = '${e(params.sourceName)}',
           s.updated_at = '${e(now)}'${configPathSet}`,
    );

    // Keep the YAML file on disk in sync with the DB record. The file is the
    // secondary artifact (DB is primary) and a direct serialization of the
    // envelope, so re-running via CLI or re-opening the config drawer shows the
    // saved values. Resolved, not stored form — this one is handed to `fs`.
    const storedYamlPath = params.configPath ?? parseSourceConfigMeta(rows[0].config).configPath;
    const yamlPath = storedYamlPath
      ? resolveWorkspacePath(workspaceRoot || process.cwd(), storedYamlPath)
      : undefined;
    if (yamlPath) {
      try {
        fs.mkdirSync(path.dirname(yamlPath), { recursive: true });
        fs.writeFileSync(yamlPath, configYaml(envelope), 'utf-8');
      } catch (err) {
        // YAML write is best-effort — DB record is the primary artifact.
        // Log but do not fail the save operation.
        console.warn(`[imports.saveConfig] Could not write config file '${yamlPath}': ${String(err)}`);
      }
    }
  }, { mutates: 'full', requiresWorkspace: true, category: 'imports' });

  // ── imports.getArxmlTree ─────────────────────────────────────────────────────
  registry.register('imports.getArxmlTree', async (payload, deps, _ctx) => {
    const { sourceId } = payload;

    const sourceRows = await deps.dbModule.runQuery(
      `MATCH (s:RIA_SRC_Source) WHERE s.source_id = $sourceId
       OPTIONAL MATCH (r:RIA_SRC_ImportRun)-[:RIA_SRC_RUN_FOR]->(s)
       RETURN s.name AS sourceName,
              s.target_namespace AS namespace,
              s.target_metamodel AS metamodel,
              r.status AS runStatus,
              r.completed_at AS completedAt,
              r.stats AS stats
       ORDER BY r.started_at DESC
       LIMIT 1`,
      { sourceId },
    );
    if (!sourceRows.length) throw new Error(`No source found: ${sourceId}`);

    const sourceRow = sourceRows[0];
    const namespace = String(sourceRow.namespace ?? '');
    const sourceName = String(sourceRow.sourceName ?? sourceId);
    const metamodel = String(sourceRow.metamodel ?? '');
    const runStatus = sourceRow.runStatus != null ? String(sourceRow.runStatus) : null;
    const completedAt = sourceRow.completedAt != null ? String(sourceRow.completedAt) : null;

    const atIdx = metamodel.indexOf('@');
    const metamodelName = atIdx >= 0 ? metamodel.slice(0, atIdx) : metamodel;
    const metamodelVersion = atIdx >= 0 ? metamodel.slice(atIdx + 1) : '';

    let errorSummary: string | undefined;
    if (runStatus === 'failed' && sourceRow.stats != null) {
      try {
        const statsObj = JSON.parse(String(sourceRow.stats)) as Record<string, unknown>;
        if (typeof statsObj.errorSummary === 'string') errorSummary = statsObj.errorSummary;
      } catch { /* ignore */ }
    }

    // The target namespace's content (docs/knowledge/persistence/native-namespaces.md);
    // a target namespace that does not exist (yet) has none.
    const engineNamespace = namespace ? await findEngineNamespace(deps.dbModule, namespace) : null;
    const sel = engineNamespace === null ? null : inNamespace(engineNamespace);

    const conceptRows = sel === null ? [] : await deps.dbModule.runQuery(
      `MATCH (ci:RIA_UNIV_ConceptInstance ${sel})
       RETURN ci.node_id AS nodeId,
              ci.concept AS concept,
              ci.attributes AS attributes`,
    );

    const relRows = sel === null ? [] : await deps.dbModule.runQuery(
      `MATCH (src:RIA_UNIV_ConceptInstance ${sel})-[r:RIA_UNIV_INSTANCE_REL]->(dst:RIA_UNIV_ConceptInstance ${sel})
       WHERE r.relationship STARTS WITH 'contains_' OR r.relationship STARTS WITH 'has_'
       RETURN src.node_id AS srcId,
              dst.node_id AS dstId`,
    );

    const nodeById = new Map<number, { concept: string; attributes: Record<string, unknown> }>();
    for (const row of conceptRows) {
      const nodeId = Number(row.nodeId);
      if (!Number.isFinite(nodeId)) continue;
      nodeById.set(nodeId, { concept: String(row.concept ?? ''), attributes: parseAttributes(row.attributes) });
    }

    const parentByNodeId = new Map<number, number>();
    for (const row of relRows) {
      const srcId = Number(row.srcId);
      const dstId = Number(row.dstId);
      if (!Number.isFinite(srcId) || !Number.isFinite(dstId)) continue;
      parentByNodeId.set(dstId, srcId);
    }

    const stablePathByNodeId = new Map<number, string>();
    for (const [nodeId, entry] of nodeById) {
      const stablePath = typeof entry.attributes.stable_path === 'string' ? entry.attributes.stable_path : '';
      if (stablePath) stablePathByNodeId.set(nodeId, stablePath);
    }

    const nodes: ArxmlTreeData['nodes'] = [];
    for (const [nodeId, entry] of nodeById) {
      const stablePath = stablePathByNodeId.get(nodeId) ?? '';
      const parentNodeId = parentByNodeId.get(nodeId);
      const parentId = parentNodeId !== undefined ? (stablePathByNodeId.get(parentNodeId) ?? null) : null;
      nodes.push({ stable_path: stablePath, concept: entry.concept, parentId, attributes: entry.attributes });
    }

    const result: ArxmlTreeData = {
      sourceId,
      namespace,
      importDetails: {
        sourceId, sourceName, metamodelName, metamodelVersion,
        lastRunStatus: runStatus as ArxmlTreeData['importDetails']['lastRunStatus'],
        lastRunAt: completedAt,
        ...(errorSummary !== undefined ? { errorSummary } : {}),
      },
      nodes,
    };
    return result;
  }, { requiresWorkspace: true, category: 'imports' });

  // ── imports.exportConfig ─────────────────────────────────────────────────────
  // Writes the stored envelope as YAML, unchanged: export is lossless.
  registry.register('imports.exportConfig', async (payload, deps, _ctx) => {
    const { sourceId, outputPath } = payload;
    const rows = await deps.dbModule.runQuery(
      `MATCH (s:RIA_SRC_Source) WHERE s.source_id = $sourceId
       RETURN s.config_data, s.source_type, s.target_namespace, s.config_path, s.config, s.name`,
      { sourceId },
    );
    if (!rows.length) throw new Error(`No source found: ${sourceId}`);

    const { configData } = await ensureSourceConfigData(
      deps.dbModule, sourceId, rows[0],
      `No config_data on source '${sourceId}'. Save config first.`,
      await currentWorkspaceRoot(deps), deps.registry,
    );
    const yamlContent = configYaml(configData);

    let writePath: string;
    if (outputPath) {
      writePath = outputPath;
    } else {
      const sourceType = String(rows[0]['s.source_type'] ?? 'unknown');
      const namespace = String(rows[0]['s.target_namespace'] ?? 'default');
      const safeName = namespace.replace(/[^a-zA-Z0-9_-]/g, '_');
      const wsStatus = await deps.workspaceService.getStatus();
      const workingDir = wsStatus.state === 'open' ? wsStatus.info.workingDir : '.';
      writePath = path.join(workingDir, 'ria-config', 'importer-config', sourceType, `${sourceType}-${safeName}-import-config.yaml`);
    }

    try {
      fs.mkdirSync(path.dirname(writePath), { recursive: true });
      fs.writeFileSync(writePath, yamlContent, 'utf-8');
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      throw new Error(`Cannot write to ${writePath}: ${message}`);
    }
    return writePath;
  }, { requiresWorkspace: true, category: 'imports' });

  // ── imports.importConfig ─────────────────────────────────────────────────────
  // Reads an envelope YAML file, or a flat legacy one, into the source. A file
  // for another importer or bound version, or one with
  // malformed property values is refused with field-level messages.
  registry.register('imports.importConfig', async (payload, deps, _ctx) => {
    const { sourceId, filePath } = payload;
    const rows = await deps.dbModule.runQuery(
      `MATCH (s:RIA_SRC_Source) WHERE s.source_id = $sourceId
       RETURN s.source_type AS sourceType, s.config AS config, s.config_data AS configData,
              s.target_namespace AS namespace, s.name AS name`,
      { sourceId },
    );
    if (!rows.length) throw new Error(`No source found: ${sourceId}`);
    const sourceType = String(rows[0].sourceType ?? '');
    const binding = bindingForStoredConfig(deps.registry, sourceType, rows[0].configData);

    if (!fs.existsSync(filePath)) throw new Error(`File not found: ${filePath}`);
    let raw: string;
    try {
      raw = fs.readFileSync(filePath, 'utf-8');
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      throw new Error(`Cannot read file ${filePath}: ${message}`);
    }

    const envelope = parseImportedConfigYaml(raw, binding, {
      namespace: String(rows[0].namespace ?? ''),
      sourceName: String(rows[0].name ?? ''),
    }, deps.registry);

    const storedConfigPath = toStoredConfigPath(await currentWorkspaceRoot(deps), filePath);
    const sourceMetaJson = serializeSourceConfigMeta(rows[0].config, {
      configPath: storedConfigPath,
      configDirty: true,
      propertySchema: binding.schema,
    });

    const now = new Date().toISOString();
    await deps.dbModule.runQuery(
      `MATCH (s:RIA_SRC_Source) WHERE s.source_id = '${e(sourceId)}'
       SET s.config_data = '${e(configDataJson(envelope))}',
           s.config = '${e(sourceMetaJson)}',
           s.config_path = '${e(storedConfigPath)}',
           s.updated_at = '${e(now)}'`,
    );
  }, { mutates: 'full', requiresWorkspace: true, category: 'imports' });

  // ── imports.getImpactReport ────────────────────────────────────────────────────
  registry.register('imports.getImpactReport', async (payload, deps, _ctx) => {
    if (!deps.orchestration) return null;
    return deps.orchestration.getImpactReport(payload.runId ?? '');
  }, { requiresWorkspace: true, category: 'imports' });

  // ── imports.listOrphanedEntries ────────────────────────────────────────────────
  registry.register('imports.listOrphanedEntries', async (payload, deps, _ctx) => {
    if (!deps.orchestration) return [];
    return deps.orchestration.listAllOrphanedEntries(payload || undefined);
  }, { requiresWorkspace: true, category: 'imports' });

  // ── imports.reconnectOrphanedEntry ────────────────────────────────────────────
  registry.register('imports.reconnectOrphanedEntry', async (payload, deps, _ctx) => {
    if (!deps.orchestration) throw new Error('Orchestration service not available');
    const { entry, newImportedNodeId } = payload;
    return deps.orchestration.reconnectOrphanedEntry(entry, newImportedNodeId);
  }, { mutates: 'namespace', requiresWorkspace: true, category: 'imports' });

  // ── Active import channels ────────────────────────────────────────────────────

  registry.register('imports.getActiveImport', async (_payload, deps, ctx) => {
    const sourceId = ctx.getActiveImportSourceId();
    if (!sourceId) return null;
    const written = activeImportWritten(deps.dbModule, sourceId);
    return written ? { sourceId, written } : { sourceId };
  }, { requiresWorkspace: true, category: 'imports' });

  registry.register('imports.runFromSource', async (payload, deps, ctx) => {
    const { sourceId, workingDir } = payload;

    // Acquire the lock synchronously — before any await — so that concurrent IPC
    // calls (e.g. from a double-click) cannot both pass the guard and start
    // parallel imports that race on the single-write-transaction KuzuDB limit.
    const currentActive = ctx.getActiveImportSourceId();
    if (currentActive) {
      throw new Error(`Import already running for source '${currentActive}'`);
    }
    ctx.setActiveImportSourceId(sourceId);

    try {
      const rows = await deps.dbModule.runQuery(
        `MATCH (s:RIA_SRC_Source) WHERE s.source_id = $sourceId
         RETURN s.config_data, s.source_type, s.config_path, s.name, s.target_namespace, s.config`,
        { sourceId },
      );
      if (!rows.length) throw new Error(`No source found: ${sourceId}`);

      const { configData, configPath } = await ensureSourceConfigData(
        deps.dbModule,
        sourceId,
        rows[0],
        `No config_data on source '${sourceId}'. Re-provision or use 'config import'.`,
        workingDir, deps.registry,
      );
      if (!deps.orchestration) throw new Error('Import orchestration not configured');

      // The stored envelope, as is: the orchestration migrates it and applies
      // the schema defaults (plan WP3).
      // Refresh git provenance from the working tree being imported once the
      // run is published. A plain run reads whatever is checked out, so any
      // branch/commit recorded by an earlier branch-based run is then wrong
      // and must not be left in place. A run awaiting confirmation (plan
      // WP13) records it when the user confirms; a discarded one never does.
      //
      // The working tree is read before the run and the provenance is written
      // inside the publication, before its snapshot is persisted, so the
      // publication's store includes it and no second store is needed.
      const configuredProjectDir = stringProperty(configData, 'project_dir') ?? '';
      const provenance = await resolveWorkingTreeProvenance(
        deps,
        configuredProjectDir ? resolveWorkspacePath(workingDir, configuredProjectDir) : '',
      );
      const result = await deps.orchestration.runImport({
        configPath: configPath ?? '',
        workingDir,
        triggeredBy: 'gui',
        configData,
      }, {
        beforePersist: (db) => recordGitImportProvenance(
          db, sourceId, provenance.branch, provenance.commitId, workingDir, rows[0]['s.config'],
        ),
      });
      if (!result.ok) throw new Error(result.error);
      await afterImportPersisted(deps, workingDir, result.data);

      return result.data;
    } finally {
      ctx.setActiveImportSourceId(null);
    }
  }, { mutates: 'namespace', requiresWorkspace: true, category: 'imports' });

  // ── imports.deleteSource ──────────────────────────────────────────────────
  registry.register('imports.deleteSource', async (payload, deps, _ctx) => {
    const { sourceId } = payload;

    // 1. Look up source to get targetNamespace and configPath
    const sourceRows = await deps.dbModule.runQuery(
      `MATCH (s:RIA_SRC_Source {source_id: $sourceId})
       RETURN s.target_namespace AS targetNamespace, s.config AS config`,
      { sourceId },
    );
    if (sourceRows.length === 0) throw new Error(`Source '${sourceId}' not found`);

    const targetNamespace = String(sourceRows[0].targetNamespace ?? '');
    const configMeta = parseSourceConfigMeta(sourceRows[0].config);
    // Stored relative; resolve before handing it to fs.unlinkSync below.
    const workspaceRoot = await currentWorkspaceRoot(deps);
    const configPath = configMeta.configPath && workspaceRoot
      ? resolveWorkspacePath(workspaceRoot, configMeta.configPath)
      : configMeta.configPath;

    // 2. Delete the namespace (nodes, edges, namespace node)
    if (targetNamespace) {
      await deleteNamespace(targetNamespace, deps.dbModule);
    }

    // 3. Delete SourceMaster edges and nodes
    await deps.dbModule.runQuery(
      `MATCH (r:RIA_SRC_ImportRun)-[e:RIA_SRC_RUN_FOR]->(s:RIA_SRC_Source {source_id: $sourceId})
       DELETE e, r`,
      { sourceId },
    );
    await deps.dbModule.runQuery(
      `MATCH (s:RIA_SRC_Source {source_id: $sourceId})-[e:RIA_SRC_TARGETS_NS]->()
       DELETE e`,
      { sourceId },
    );
    await deps.dbModule.runQuery(
      `MATCH (s:RIA_SRC_Source {source_id: $sourceId}) DELETE s`,
      { sourceId },
    );
    await deps.dbModule.checkpoint();

    // 4. Remove config YAML — best effort
    if (configPath) {
      try {
        fs.unlinkSync(configPath);
      } catch (err) {
        console.warn(`[imports.deleteSource] Could not remove config file '${configPath}': ${String(err)}`);
      }
    }
  }, { mutates: 'full', requiresWorkspace: true, category: 'imports' });

  // ── imports.runFromSourceAtRef ────────────────────────────────────────────
  // Runs the importer for a source against files at a specific git ref
  // (branch or tag), writing the result directly into the source's regular
  // namespace.
  // UC2: "Update from Branch"
  registry.register('imports.runFromSourceAtRef', async (payload, deps, ctx) => {
    const { sourceId, ref, workingDir } = payload;

    // The git repository is auto-detected from the source's project_dir inside
    // checkoutSourceToRef — we no longer rely on the workspace git config here.

    const currentActive = ctx.getActiveImportSourceId();
    if (currentActive) {
      throw new Error(`Import already running for source '${currentActive}'`);
    }
    ctx.setActiveImportSourceId(sourceId);

    let tempDir: string | undefined;
    try {
      const rows = await deps.dbModule.runQuery(
        `MATCH (s:RIA_SRC_Source) WHERE s.source_id = $sourceId
         RETURN s.config_data, s.source_type, s.config_path, s.name, s.target_namespace, s.config`,
        { sourceId },
      );
      if (!rows.length) throw new Error(`No source found: ${sourceId}`);

      const { configData, configPath, binding } = await ensureSourceConfigData(
        deps.dbModule, sourceId, rows[0],
        `No config_data on source '${sourceId}'. Re-provision or use 'config import'.`,
        workingDir, deps.registry,
      );
      if (!deps.orchestration) throw new Error('Import orchestration not configured');
      if (!deps.gitService) throw new Error('Git service not available');

      const { overriddenConfigData, checkedOutTempDir, gitRoot } = await checkoutSourceToRef(
        deps.gitService, ref, configData, binding, workingDir,
      );
      tempDir = checkedOutTempDir;

      // Resolve the actual commit hash for the given ref (best-effort)
      let resolvedCommitId = ref;
      const commitResult = await deps.gitService.getCommit(gitRoot, ref);
      if (commitResult.ok && commitResult.data) {
        resolvedCommitId = commitResult.data.hash;
      }

      // Provenance is recorded once the run is published: right away, or when
      // the user confirms a run whose importer was disabled while it ran
      // (plan WP13).
      const result = await deps.orchestration.runImport({
        configPath: configPath ?? '',
        workingDir,
        triggeredBy: 'gui',
        configData: overriddenConfigData,
        // The overriddenConfigData.project_dir points to a temporary checkout
        // directory and must NOT be persisted to the source's config_data in
        // the DB. The canonical project_dir (already stored) must be preserved.
        preserveStoredConfigData: true,
      }, {
        // Inside the publication, before its snapshot is persisted (see
        // imports.runFromSource).
        beforePersist: (db) => recordGitImportProvenance(
          db, sourceId, ref, resolvedCommitId, workingDir, rows[0]['s.config'],
        ),
        afterPublish: async () => {
          const logger = deps.loggers.workspace(workingDir);
          try {
            logger.info('Import completed from git ref', { sourceId, branch: ref, commitId: resolvedCommitId });
          } finally {
            logger.close();
          }
        },
      });
      if (!result.ok) throw new Error(result.error);
      await afterImportPersisted(deps, workingDir, result.data);

      return result.data;
    } finally {
      ctx.setActiveImportSourceId(null);
      if (tempDir) {
        try { fs.rmSync(tempDir, { recursive: true, force: true }); } catch { /* best-effort */ }
      }
    }
  }, { mutates: 'namespace', requiresWorkspace: true, category: 'imports' });

  // ── imports.updateFromImportedBranch ──────────────────────────────────────
  // UC-12 direct variant: checks if there is a newer commit on the branch
  // from which data was last imported. If so, imports from that commit and
  // records the new provenance. Returns upToDate flag + summary.
  registry.register('imports.updateFromImportedBranch', async (payload, deps, ctx) => {
    const { sourceId, workingDir } = payload;

    const currentActive = ctx.getActiveImportSourceId();
    if (currentActive) {
      throw new Error(`Import already running for source '${currentActive}'`);
    }

    // Load source and get the previously imported branch
    const rows = await deps.dbModule.runQuery(
      `MATCH (s:RIA_SRC_Source) WHERE s.source_id = $sourceId
       RETURN s.config_data, s.source_type, s.config_path, s.name, s.target_namespace, s.config`,
      { sourceId },
    );
    if (!rows.length) throw new Error(`No source found: ${sourceId}`);

    const sourceMeta = parseSourceConfigMeta(rows[0]['s.config']);
    const lastBranch = sourceMeta.lastImportBranch;
    const lastCommitId = sourceMeta.lastImportCommitId;
    if (!lastBranch) {
      throw new Error(
        `Source '${sourceId}' has no recorded import branch. ` +
        `Use 'Update from Branch' to import from a branch first.`,
      );
    }

    if (!deps.gitService) throw new Error('Git service not available');

    const { configData, configPath, binding } = await ensureSourceConfigData(
      deps.dbModule, sourceId, rows[0],
      `No config_data on source '${sourceId}'. Re-provision or use 'config import'.`,
      workingDir, deps.registry,
    );

    // Discover the repo root via the source's project_dir, resolved to an
    // absolute path first (config values may be workspace-relative).
    const configuredProjectDir = stringProperty(configData, 'project_dir') ?? '';
    if (!configuredProjectDir) throw new Error(`Source '${sourceId}' has no project_dir configured.`);
    const projectDir = resolveWorkspacePath(workingDir, configuredProjectDir);

    const repoRootResult = await deps.gitService.getRepoRoot(projectDir);
    if (!repoRootResult.ok || !repoRootResult.data) {
      throw new Error(`Source data at '${projectDir}' is not inside a git repository.`);
    }
    const gitRoot = repoRootResult.data;

    // Get the latest commit on the branch
    const latestCommitResult = await deps.gitService.getCommit(gitRoot, lastBranch);
    if (!latestCommitResult.ok || !latestCommitResult.data) {
      throw new Error(`Could not resolve branch '${lastBranch}' in repository at '${gitRoot}'.`);
    }
    const latestCommitId = latestCommitResult.data.hash;

    // A previous attempt may have advanced the DB provenance before its store failed.
    // The equality fast path also has to confirm the portable snapshot.
    const persistUpdate = async () => {
      const persistor = deps.persistorService ?? createPersistorService(deps.dbModule, deps.loggers.workspace(workingDir));
      requireCompleteStore(await persistor.store({ workingDir }));
    };
    if (lastCommitId && lastCommitId === latestCommitId) {
      await persistUpdate();
      return { upToDate: true as const, branch: lastBranch, latestCommitId };
    }

    // New commit available — run import into a temp namespace to preserve
    // original data if the import fails. On success, auto-apply all changes.
    // The temp namespace carries a reserved name (plan WP10), so no listing,
    // search, view, check or snapshot export sees it.
    const logger = deps.loggers.workspace(workingDir);
    ctx.setActiveImportSourceId(sourceId);
    const originalNamespace = configData.core.namespace;
    if (!originalNamespace) throw new Error('Source config has no target namespace');
    const suffix = crypto.randomBytes(4).toString('hex');
    const tempNamespace = reservedNamespaceName('update', suffix);
    // The scratch namespace is held for the whole update (plan WP13), so an
    // explicit cleanup cannot delete it between the import and the merge.
    const scratchHold = holdActiveRun(deps.dbModule, {
      namespace: tempNamespace,
      target: originalNamespace,
      importerId: binding.importer.id,
      version: binding.importer.version,
      phase: 'running',
    });
    let tempDir: string | undefined;
    try {
      const { overriddenConfigData, checkedOutTempDir } = await checkoutSourceToRef(
        deps.gitService, lastBranch, configData, binding, workingDir,
      );
      tempDir = checkedOutTempDir;

      if (!deps.orchestration) throw new Error('Import orchestration not configured');

      // Step 1: Import into temp namespace — preserveStoredConfigData ensures the
      // temp checkout path is NOT persisted back to the source's config_data in DB.
      logger.info('imports.updateFromImportedBranch: importing into temp namespace', {
        sourceId, originalNamespace, tempNamespace, branch: lastBranch,
      });
      const result = await deps.orchestration.runImport({
        configPath: configPath ?? '',
        workingDir,
        triggeredBy: 'gui',
        namespaceRole: 'supervised_update_temp',
        configData: { ...overriddenConfigData, core: { ...overriddenConfigData.core, namespace: tempNamespace } },
        preserveStoredConfigData: true,
        // The scratch content is diffed against and merged into the original
        // namespace, so it is written in the original's metamodel (name,
        // version and schema identity).
        metamodelOf: originalNamespace,
      });
      if (!result.ok) {
        logger.error('imports.updateFromImportedBranch: importer failed — original data preserved', {
          error: result.error, tempNamespace,
        });
        // Best-effort cleanup of the failed temp namespace + source record
        await discardScratchNamespace(deps.dbModule, tempNamespace);
        throw new Error(result.error);
      }
      logger.info('imports.updateFromImportedBranch: import into temp namespace complete', {
        tempNamespace, conceptsCreated: result.data.stats?.conceptsCreated,
      });

      // Step 2: Compute diff original → temp
      const diffSvc = createDiffService(deps.dbModule);
      let diffResult: NamespaceDiffResult;
      let diffSummary: DiffSummary;
      try {
        ({ summary: diffSummary, result: diffResult } = await diffSvc.diffNamespaces({
          leftNs: originalNamespace,
          rightNs: tempNamespace,
          workingDir,
          opts: { includeCrossNamespaceEdges: false },
        }));
      } catch (diffErr) {
        logger.error('imports.updateFromImportedBranch: diff failed — cleaning up temp', {
          tempNamespace, error: String(diffErr),
        });
        await discardScratchNamespace(deps.dbModule, tempNamespace);
        throw diffErr;
      }
      // Cross-NS counts are always 0 here by construction — this flow passes
      // includeCrossNamespaceEdges: false because the temp namespace carries no
      // authored annotations. Logged anyway so the record is uniform with the
      // other diff logs and the zeros are visibly deliberate.
      logger.info('imports.updateFromImportedBranch: diff computed', {
        diffId: diffSummary.diffId, originalNamespace, tempNamespace,
        ...describeDiffSummaryCounts(diffSummary),
      });

      // Step 3: Auto-apply ALL changes from temp into original namespace
      const { createMergeService } = await import('../../diff/merge-service.js');
      const mergeSvc = createMergeService(deps.dbModule);
      try {
        const mergeResult = await mergeSvc.applyMerge({
          diffResult,
          targetNamespace: originalNamespace,
          direction: 'right-into-left',
        });
        if (!mergeResult.mergeApplied) {
          throw new Error(
            `Merge could not be applied cleanly: ${mergeResult.warnings.join('; ') || 'unknown merge error'}`,
          );
        }
      } catch (mergeErr) {
        logger.error('imports.updateFromImportedBranch: merge apply failed', {
          error: String(mergeErr),
        });
        await discardScratchNamespace(deps.dbModule, tempNamespace);
        throw mergeErr;
      }
      logger.info('imports.updateFromImportedBranch: merge applied', {
        originalNamespace, diffId: diffSummary.diffId,
      });

      // Step 4: Clean up temp namespace
      await discardScratchNamespace(deps.dbModule, tempNamespace);

      // Step 5: Record provenance
      await recordGitImportProvenance(
        deps.dbModule, sourceId, lastBranch, latestCommitId, workingDir, rows[0]['s.config'],
      );
      await persistUpdate();
      logger.info('imports.updateFromImportedBranch: complete', {
        sourceId, branch: lastBranch, commitId: latestCommitId, previousCommitId: lastCommitId,
      });

      return {
        upToDate: false as const,
        branch: lastBranch,
        latestCommitId,
        previousCommitId: lastCommitId,
        runSummary: result.data,
      };
    } finally {
      scratchHold.release();
      ctx.setActiveImportSourceId(null);
      if (tempDir) {
        try { fs.rmSync(tempDir, { recursive: true, force: true }); } catch { /* best-effort */ }
      }
    }
  }, { mutates: 'self', requiresWorkspace: true, category: 'imports' });
}
