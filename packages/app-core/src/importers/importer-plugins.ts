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
 * importer-plugins.ts — the catalog over the plug-in folders and the
 * effective state of every installed importer version (importer plug-in plan
 * WP16, proposal §2 "Plug-in folders", "Distribution policy", "Versions in
 * parallel", "Enable and disable", §11).
 *
 * Sources of packages, in precedence order:
 *
 * 1. Built-in packages of this application (unpacked package directories,
 *    until WP18 ships them as `.riaimporter` files).
 * 2. The installation folder `<resources>/plugins/importers/*.riaimporter`.
 * 3. The open workspace's `<workspace>/ria-plugins/importers/*.riaimporter`.
 *
 * Every `.riaimporter` file is verified completely before anything else
 * happens to it (`verifyPackage`: archive safety, the file list, the
 * signature against the policy's trusted keys and, where the policy allows,
 * the user's keys), then the policy decides (blocked versions, unsigned
 * packages only in developer mode, `workspaceImporters`), and only an
 * accepted package is extracted into the per-user cache keyed by its digest
 * (`cachePackage`), from which the catalog reads its manifest. Under
 * `workspaceImporters: deny` the workspace folder is not read at all: its
 * files are listed by name as blocked. Duplicate `id@version` copies must have
 * the same digest, otherwise every copy is `conflicted`; a folder copy of a
 * built-in version is `conflicted` and the built-in one stays.
 *
 * The effective state (`resolveEffectiveStates`) applies the proposal's
 * order: 1 policy block, 2 signature/trust/validation/conflict, 3 approval
 * of a workspace importer by the current user for this workspace, 4 the
 * user's disable setting, 5 the workspace setting (workspace importers) or
 * the default rule (newest usable version, or bound by a source).
 *
 * Nothing here runs importer code. A scan is cheap enough to repeat before
 * every spawn (it rereads and reverifies each archive and cache entry), so a
 * changed file, policy or approval applies to the next spawn.
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import {
  PackageVerificationError,
  verifyPackage,
  type VerifiedPackage,
} from '@riacore/importer-sdk/dist/package/index.js';
import type { ImporterDisabledReason, ImporterEffectiveState, ImporterSignatureInfo } from '@riacore/app-contracts';
import { createImporterCatalog, readCatalogEntry, type IImporterCatalog, type ImporterCatalogEntry, type ImporterPackageOrigin } from './importer-catalog.js';
import { createImporterRegistry, type CatalogImporterRegistry } from './importer-registry.js';
import { cachePackage } from './package-cache.js';
import { readPackageArchive } from './package-file.js';
import {
  INSTALLATION_IMPORTERS_DIR,
  WORKSPACE_PLUGINS_DIR,
  isBlockedByPolicy,
  readDistributionPolicy,
  readWorkspaceImporterSettings,
  DEFAULT_POLICY,
  type ImporterApproval,
  type ImporterTrustStore,
  type PolicyRead,
  type TrustRead,
  type TrustedKey,
  type WorkspaceImporterSettings,
} from './importer-policy.js';
import { compareImporterVersions, importerVersionKey } from './importer-version.js';

export const PACKAGE_EXTENSION = '.riaimporter';

export type PluginRecordStatus = 'usable' | 'invalid' | 'conflicted' | 'blocked-by-policy';

/** One installed package as Settings › Importers and the gate see it. */
export interface PluginRecord {
  key: string;
  importerId: string;
  version: string;
  displayName: string;
  publisher: string;
  folder: 'installation' | 'workspace';
  builtIn: boolean;
  file?: string;
  digest?: string;
  signature: ImporterSignatureInfo;
  /** The source type and aliases the manifest claims (empty when it was not read). */
  names: string[];
  /** Declared capabilities that need approval, sorted. */
  capabilities: string[];
  status: PluginRecordStatus;
  problems: string[];
  /** The catalog entry, for a usable (or a blocked built-in) package. */
  entry?: ImporterCatalogEntry;
}

export interface PluginScanInput {
  /** `<resources>/plugins` (installation folder and policy), or null for none. */
  pluginsDir: string | null;
  workspaceRoot: string | null;
  /** The per-user extraction cache (plan WP15). */
  cacheDir: string;
  /** Built-in package directories (defaults to the catalog's). */
  builtinDirs?: string[];
  trustStore: ImporterTrustStore;
}

export interface PluginScan {
  policy: PolicyRead;
  trust: TrustRead;
  trustedKeys: TrustedKey[];
  /** Developer mode is on and the policy allows it. */
  developerModeActive: boolean;
  records: PluginRecord[];
  catalog: IImporterCatalog;
  registry: CatalogImporterRegistry;
  workspace: { root: string; pluginsDir: string; settings: WorkspaceImporterSettings } | null;
}

function capabilitiesOf(manifest: { capabilities?: Record<string, unknown> }): string[] {
  return Object.entries(manifest.capabilities ?? {})
    .filter(([key, value]) => value === true && key !== 'maxHeapMb')
    .map(([key]) => key)
    .sort();
}

/** `<id>-<version>.riaimporter` → id and version, for files that are not read. */
function nameParts(file: string): { importerId: string; version: string } {
  const base = path.basename(file, PACKAGE_EXTENSION);
  const m = /^(.+)-(\d[0-9A-Za-z.+-]*)$/.exec(base);
  return m ? { importerId: m[1], version: m[2] } : { importerId: base, version: '' };
}

function packageFiles(dir: string): string[] {
  try {
    return fs.readdirSync(dir, { withFileTypes: true })
      .filter((d) => d.name.toLowerCase().endsWith(PACKAGE_EXTENSION))
      .map((d) => path.join(dir, d.name))
      .sort();
  } catch {
    return [];
  }
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** Scan built-in packages and both plug-in folders. Never throws for a bad package. */
export function scanImporterPlugins(input: PluginScanInput): PluginScan {
  const policy = input.pluginsDir
    ? readDistributionPolicy(input.pluginsDir)
    : { path: '', exists: false, policy: { ...DEFAULT_POLICY }, keys: [], problems: [] };
  const failClosed = policy.problems.length > 0;
  const trust = input.trustStore.read();
  const developerModeActive = !failClosed && policy.policy.allowDeveloperMode && trust.ok && trust.doc.developerMode;
  const trustedKeys = [
    ...policy.keys,
    ...(!failClosed && policy.policy.allowUserKeys && trust.ok ? input.trustStore.userKeys(trust.doc) : []),
  ];
  const policyBlock = (importerId: string, version: string): string | null => {
    if (failClosed) return `the distribution policy cannot be used (${policy.problems.join('; ')})`;
    const rule = isBlockedByPolicy(policy.policy.blockedImporters, importerId, version);
    return rule ? `blocked by the distribution policy (${rule})` : null;
  };

  const records: PluginRecord[] = [];

  // 1. Built-in packages.
  const builtinCatalog = createImporterCatalog(input.builtinDirs ? { packageDirs: input.builtinDirs } : {});
  for (const entry of builtinCatalog.list()) {
    const { id, version } = entry.manifest;
    const blocked = policyBlock(id, version);
    records.push({
      key: importerVersionKey(id, version), importerId: id, version,
      displayName: entry.manifest.displayName, publisher: entry.manifest.publisher,
      folder: 'installation', builtIn: true, signature: { state: 'built-in' },
      capabilities: capabilitiesOf(entry.manifest),
      names: [entry.manifest.sourceType, ...(entry.manifest.aliases ?? [])],
      status: blocked ? 'blocked-by-policy' : 'usable', problems: blocked ? [blocked] : [],
      entry,
    });
  }
  for (const problem of builtinCatalog.problems()) {
    records.push({
      key: problem.location, importerId: path.basename(path.dirname(problem.location)), version: '',
      displayName: path.basename(path.dirname(problem.location)), publisher: '',
      folder: 'installation', builtIn: true, file: problem.location, signature: { state: 'built-in' },
      capabilities: [], names: [], status: 'invalid', problems: problem.errors,
    });
  }

  // 2. and 3. Plug-in folder files.
  const keyName = (fingerprint: string): string => trustedKeys.find((k) => k.fingerprint === fingerprint)?.name ?? '';
  const folderPackages: Array<{ record: PluginRecord; dir?: string; origin?: ImporterPackageOrigin }> = [];
  const readFolder = (dir: string, folder: 'installation' | 'workspace'): void => {
    for (const file of packageFiles(dir)) {
      const named = nameParts(file);
      const record: PluginRecord = {
        key: importerVersionKey(named.importerId, named.version), ...named,
        displayName: named.importerId, publisher: '', folder, builtIn: false, file,
        signature: { state: 'not-read' }, capabilities: [], names: [], status: 'invalid', problems: [],
      };
      folderPackages.push({ record });
      if (failClosed) {
        // Check 1 before check 2: an unusable policy blocks without reading.
        record.status = 'blocked-by-policy';
        record.problems.push(policyBlock(named.importerId, named.version)!);
        continue;
      }
      if (folder === 'workspace' && policy.policy.workspaceImporters === 'deny') {
        record.status = 'blocked-by-policy';
        record.problems.push('the distribution policy ignores workspace importers (workspaceImporters: deny)');
        continue;
      }
      let verified: VerifiedPackage;
      const options = { trustedKeys: trustedKeys.map((k) => k.key), allowUnsigned: true };
      try {
        verified = verifyPackage(readPackageArchive(file), options);
      } catch (err) {
        record.signature = { state: 'failed' };
        record.problems.push(...(err instanceof PackageVerificationError ? err.problems : [errorText(err)]));
        continue;
      }
      const { manifest } = verified;
      Object.assign(record, {
        key: importerVersionKey(manifest.id, manifest.version), importerId: manifest.id, version: manifest.version,
        displayName: manifest.displayName, publisher: manifest.publisher, digest: verified.archiveSha256,
        capabilities: capabilitiesOf(manifest),
        names: [manifest.sourceType, ...(manifest.aliases ?? [])],
        signature: verified.signer
          ? { state: 'trusted', keyFingerprint: verified.signer.keyFingerprint, keyName: keyName(verified.signer.keyFingerprint) }
          : { state: 'unsigned' },
      } satisfies Partial<PluginRecord>);
      if (path.basename(file) !== `${manifest.id}-${manifest.version}${PACKAGE_EXTENSION}`) {
        record.problems.push(`the file must be named ${manifest.id}-${manifest.version}${PACKAGE_EXTENSION}`);
        continue;
      }
      const blocked = policyBlock(manifest.id, manifest.version);
      if (blocked) {
        record.status = 'blocked-by-policy';
        record.problems.push(blocked);
        continue;
      }
      if (!verified.signer) {
        const allowed = developerModeActive && (folder === 'installation' || policy.policy.workspaceImporters === 'allow');
        if (!allowed) {
          record.problems.push(folder === 'workspace' && policy.policy.workspaceImporters === 'signed'
            ? 'the package is not signed, and the distribution policy accepts only signed workspace importers'
            : 'the package is not signed; unsigned packages load only in developer mode, where the distribution policy allows it');
          continue;
        }
      }
      try {
        const cached = cachePackage(file, input.cacheDir, options);
        if (cached.verified.archiveSha256 !== verified.archiveSha256) {
          record.problems.push('the file changed while it was being verified');
          continue;
        }
        const origin: ImporterPackageOrigin = {
          folder, builtIn: false, archivePath: file, digest: verified.archiveSha256, cached,
          signer: verified.signer ? { keyFingerprint: verified.signer.keyFingerprint, keyName: keyName(verified.signer.keyFingerprint) } : null,
        };
        const read = readCatalogEntry(cached.dir, origin);
        if (read.problem) { record.problems.push(...read.problem.errors); continue; }
        record.status = 'usable';
        const last = folderPackages[folderPackages.length - 1];
        last.dir = cached.dir;
        last.origin = origin;
      } catch (err) {
        record.problems.push(...(err instanceof PackageVerificationError ? err.problems : [errorText(err)]));
      }
    }
  };
  if (input.pluginsDir) readFolder(path.join(input.pluginsDir, INSTALLATION_IMPORTERS_DIR), 'installation');
  const workspacePluginsDir = input.workspaceRoot ? path.join(input.workspaceRoot, WORKSPACE_PLUGINS_DIR) : null;
  if (workspacePluginsDir) readFolder(workspacePluginsDir, 'workspace');

  // Duplicates: one id@version, one set of bytes.
  const builtinKeys = new Set(records.filter((r) => r.builtIn && r.version).map((r) => r.key));
  const byKey = new Map<string, Array<{ record: PluginRecord; dir?: string; origin?: ImporterPackageOrigin }>>();
  for (const p of folderPackages) {
    if (!p.record.digest) continue;
    const list = byKey.get(p.record.key) ?? [];
    list.push(p);
    byKey.set(p.record.key, list);
  }
  const accepted: Array<{ dir: string; origin: ImporterPackageOrigin; record: PluginRecord }> = [];
  for (const [key, list] of byKey) {
    if (builtinKeys.has(key)) {
      for (const p of list) {
        p.record.status = 'conflicted';
        p.record.problems.push(`${key} is built into this application; remove this copy`);
      }
      continue;
    }
    const digests = new Set(list.map((p) => p.record.digest));
    if (digests.size > 1) {
      for (const p of list) {
        p.record.status = 'conflicted';
        p.record.problems.push(`${key} exists with different contents in ${list.map((x) => x.record.file).join(' and ')}; remove one copy`);
      }
      continue;
    }
    // Identical copies: the first (installation before workspace) is used.
    const usable = list.filter((p) => p.record.status === 'usable' && p.dir && p.origin);
    if (usable[0]) accepted.push({ dir: usable[0].dir!, origin: usable[0].origin!, record: usable[0].record });
    for (const p of usable.slice(1)) {
      p.record.status = 'conflicted';
      p.record.problems.push(`identical to ${usable[0].record.file}, which is used`);
    }
  }

  // The catalog over built-in and accepted folder packages. Its own checks
  // (names, families, descriptors shared across versions) can still refuse one.
  const usableBuiltins = records.filter((r) => r.builtIn && r.entry).map((r) => r.entry!.packageDir);
  const catalog = createImporterCatalog({ packageDirs: usableBuiltins, packages: accepted.map(({ dir, origin }) => ({ dir, origin })) });
  for (const problem of catalog.problems()) {
    const record = records.find((r) => r.entry?.manifestPath === problem.location)
      ?? accepted.find((a) => a.origin.archivePath === problem.location)?.record;
    if (record) {
      record.status = 'invalid';
      record.problems.push(...problem.errors);
      delete record.entry;
    }
  }
  for (const a of accepted) {
    if (a.record.status !== 'usable') continue;
    a.record.entry = catalog.findVersion(a.record.importerId, a.record.version) ?? undefined;
  }
  for (const r of records) if (r.builtIn && r.entry) r.entry = catalog.findVersion(r.importerId, r.version) ?? r.entry;
  records.push(...folderPackages.map((p) => p.record));
  records.sort((a, b) => a.importerId.localeCompare(b.importerId) || compareImporterVersions(a.version, b.version)
    || (a.folder === b.folder ? 0 : a.folder === 'installation' ? -1 : 1));

  return {
    policy, trust, trustedKeys, developerModeActive, records, catalog,
    registry: createImporterRegistry(catalog),
    workspace: input.workspaceRoot && workspacePluginsDir
      ? { root: input.workspaceRoot, pluginsDir: workspacePluginsDir, settings: readWorkspaceImporterSettings(input.workspaceRoot) }
      : null,
  };
}

/**
 * Why no usable package serves an importer ID or source type: the message of
 * the newest installed copy that is blocked, invalid or conflicted, or null.
 */
export function unavailableReason(
  scan: Pick<PluginScan, 'records'>,
  name: { importerId?: string; sourceType?: string },
): string | null {
  const matching = scan.records.filter((r) => r.status !== 'usable'
    && ((name.importerId && r.importerId === name.importerId) || (name.sourceType && r.names.includes(name.sourceType))));
  if (matching.length === 0) return null;
  const r = matching.sort((a, b) => compareImporterVersions(b.version, a.version))[0];
  return `importer ${r.key} cannot be used: ${r.problems.join('; ') || r.status}`;
}

/** The approval that covers `record` in `workspaceId`, if any. */
export function approvalFor(
  approvals: readonly ImporterApproval[],
  record: Pick<PluginRecord, 'importerId' | 'version' | 'digest' | 'signature' | 'capabilities'>,
  workspaceId: string,
): ImporterApproval | null {
  return approvals.find((a) => a.importerId === record.importerId && a.version === record.version
    && a.digest === record.digest && a.workspaceId === workspaceId
    && a.keyFingerprint === (record.signature.keyFingerprint ?? null)
    && a.capabilities.join(',') === record.capabilities.join(',')) ?? null;
}

export interface EffectiveStateInput {
  /** Exact keys the user disabled, or why the setting cannot be read. */
  userSettings: { ok: true; disabled: ReadonlySet<string> } | { ok: false; problem: string };
  /** Versions sources of the open workspace are bound to. */
  bound: ReadonlyArray<{ importerId: string; version: string }>;
  /** The open workspace's identity, for approvals; null without a workspace. */
  workspaceId: string | null;
}

export type EffectiveState = ImporterEffectiveState & { enabledByDefault: boolean; userDisabled: boolean };

/** Effective state of every record, in the proposal's order. Pure. */
export function resolveEffectiveStates(scan: Pick<PluginScan, 'records' | 'trust' | 'workspace'>, input: EffectiveStateInput): Map<PluginRecord, EffectiveState> {
  const newest = new Map<string, string>();
  for (const r of scan.records) {
    if (r.status !== 'usable' || !r.version) continue;
    const prev = newest.get(r.importerId);
    if (prev === undefined || compareImporterVersions(r.version, prev) > 0) newest.set(r.importerId, r.version);
  }
  const boundKeys = new Set(input.bound.map((b) => importerVersionKey(b.importerId, b.version)));
  const states = new Map<PluginRecord, EffectiveState>();
  const off = (reason: ImporterDisabledReason, message: string, extra: { enabledByDefault: boolean; userDisabled: boolean }): EffectiveState =>
    ({ enabled: false, reason, message, ...extra });
  for (const r of scan.records) {
    const enabledByDefault = newest.get(r.importerId) === r.version || boundKeys.has(r.key);
    const userDisabled = input.userSettings.ok && input.userSettings.disabled.has(r.key);
    const extra = { enabledByDefault, userDisabled };
    const where = r.folder === 'workspace' ? 'workspace importer' : 'importer';
    let state: EffectiveState;
    if (r.status === 'blocked-by-policy') {
      state = off('blocked-by-policy', `The ${where} ${r.key} is ${r.problems[0] ?? 'blocked by the distribution policy'}; no setting can change that.`, extra);
    } else if (r.status === 'conflicted') {
      state = off('conflicted', `The ${where} ${r.key} cannot be used: ${r.problems.join('; ')}.`, extra);
    } else if (r.status === 'invalid') {
      state = off('invalid', `The ${where} ${r.key} cannot be used: ${r.problems.join('; ')}.`, extra);
    } else if (r.folder === 'workspace' && !(input.workspaceId && scan.trust.ok && approvalFor(scan.trust.doc.approvals, r, input.workspaceId))) {
      state = off('awaiting-approval', `The workspace importer ${r.key} has not been approved by you for this workspace${
        scan.trust.ok ? '' : ` (the trust settings cannot be read: ${scan.trust.problem})`
      }. Approve it in Settings › Importers or with \`ria importer approve ${r.key}\`.`, extra);
    } else if (!input.userSettings.ok) {
      state = off('settings-unreadable', `Importer ${r.key} is disabled because the importer settings cannot be read (${input.userSettings.problem}). Change a setting in Settings › Importers to replace the file.`, extra);
    } else if (userDisabled) {
      state = off('user-disabled', `Importer ${r.key} is disabled in Settings › Importers. Enable it there to run it.`, extra);
    } else if (r.folder === 'workspace' && scan.workspace && !scan.workspace.settings.ok) {
      state = off('workspace-disabled', `The workspace importer ${r.key} is disabled because ${scan.workspace.settings.problem}.`, extra);
    } else if (r.folder === 'workspace' && scan.workspace?.settings.ok && scan.workspace.settings.settings.has(r.key)) {
      state = scan.workspace.settings.settings.get(r.key)
        ? { enabled: true, ...extra }
        : off('workspace-disabled', `The workspace importer ${r.key} is disabled by the workspace setting ${scan.workspace.settings.path}.`, extra);
    } else if (!enabledByDefault) {
      state = off('not-default', `Importer ${r.key} is neither the newest installed version nor used by a source of this workspace.`, extra);
    } else {
      state = { enabled: true, ...extra };
    }
    states.set(r, state);
  }
  return states;
}
