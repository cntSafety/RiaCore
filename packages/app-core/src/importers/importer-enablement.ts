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
 * importer-enablement.ts — which installed importer versions may run
 * (importer plug-in plan WP13, proposal §2 "Enable and disable").
 *
 * - **Per-user disable store.** A JSON file in the host's per-user settings
 *   directory (Electron `userData` in the desktop app, its mirror in the CLI;
 *   see `settings/user-data-dir.ts`), never in a workspace and never in the
 *   snapshot: disabling an importer is the current user's choice on this
 *   machine and does not travel with a workspace. Keys are exact
 *   `id@version` pairs, so disabling one version leaves the others alone.
 * - **Default rule** (check 5): without a setting, a version is enabled if it
 *   is the newest installed version of its importer, or if a source of the
 *   open workspace is bound to it.
 * - **Effective state.** Check 4 (the user disabled it) before check 5.
 *   Checks 1–3 (distribution policy, trust, approval) arrive with WP16.
 *
 * Nothing here loads importer code: the state is computed from manifests,
 * the settings file and the workspace's source rows only. The store is read
 * again for every check, so a change made in another process (the CLI, or
 * the desktop app while a CLI run is in progress) applies to the next spawn
 * and to the next publication.
 *
 * An unreadable settings file fails closed: every importer is disabled with
 * reason `settings-unreadable` until the user saves a setting, which moves the
 * unreadable file aside and writes a new one.
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import type {
  ImporterEffectiveState,
  ImporterSettingsEntry,
  ImporterSettingsList,
  ImporterSourceUse,
} from '@riacore/app-contracts';
import { isReservedNamespaceName } from '@riacore/app-contracts';
import { keyFingerprint } from '@riacore/importer-sdk/dist/package/index.js';
import type { IDbModule } from '../db/db-module.js';
import { createImporterCatalog, type ImporterCatalogEntry } from './importer-catalog.js';
import { createImporterRegistry, type CatalogImporterRegistry } from './importer-registry.js';
import {
  DEFAULT_POLICY,
  ImporterTrustStore,
  currentUserName,
  loadEd25519PublicKey,
  policySummary,
  workspaceIdentity,
  type ImporterApproval,
} from './importer-policy.js';
import { approvalFor, resolveEffectiveStates, scanImporterPlugins, unavailableReason, type EffectiveState, type PluginRecord, type PluginScan } from './importer-plugins.js';

export const IMPORTER_ENABLEMENT_FILENAME = 'importer-enablement.json';
export const IMPORTER_ENABLEMENT_ENCODING = 'ria-importer-enablement/1';

/** The stored document. */
interface EnablementDocument {
  encoding: typeof IMPORTER_ENABLEMENT_ENCODING;
  /** Exact `id@version` keys the user disabled, sorted. */
  disabled: string[];
}

export { importerVersionKey, compareImporterVersions } from './importer-version.js';
import { importerVersionKey, compareImporterVersions } from './importer-version.js';

/** What the store holds, or why it cannot be read. */
export type EnablementRead =
  | { ok: true; disabled: ReadonlySet<string> }
  | { ok: false; problem: string };

export interface ImporterEnablementStoreOptions {
  /** The per-user settings directory; read on every access, as the other settings stores do. */
  userDataDir: () => string;
}

export class ImporterEnablementStore {
  private readonly userDataDir: () => string;

  constructor(opts: ImporterEnablementStoreOptions) {
    this.userDataDir = opts.userDataDir;
  }

  /** Absolute path of the settings file. */
  settingsPath(): string {
    return path.resolve(this.userDataDir(), IMPORTER_ENABLEMENT_FILENAME);
  }

  /** Read the settings. A missing file means nothing is disabled. */
  read(): EnablementRead {
    let raw: string;
    try {
      raw = fs.readFileSync(this.settingsPath(), 'utf-8');
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') return { ok: true, disabled: new Set() };
      return { ok: false, problem: `cannot read ${this.settingsPath()}: ${errorText(err)}` };
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw.replace(/^﻿/, ''));
    } catch (err) {
      return { ok: false, problem: `${this.settingsPath()} is not valid JSON: ${errorText(err)}` };
    }
    const doc = parsed as Partial<EnablementDocument> | null;
    if (!doc || typeof doc !== 'object' || doc.encoding !== IMPORTER_ENABLEMENT_ENCODING
      || !Array.isArray(doc.disabled) || !doc.disabled.every((k) => typeof k === 'string' && k.includes('@'))) {
      return { ok: false, problem: `${this.settingsPath()} is not a ${IMPORTER_ENABLEMENT_ENCODING} document` };
    }
    return { ok: true, disabled: new Set(doc.disabled) };
  }

  /**
   * Set one version's user setting. An unreadable file is moved aside to
   * `<name>.unreadable-<timestamp>` first, so its content is not lost.
   * Written to a temporary file and renamed, so a crash leaves either file.
   */
  setDisabled(importerId: string, version: string, disabled: boolean): void {
    const current = this.read();
    const file = this.settingsPath();
    if (!current.ok && fs.existsSync(file)) {
      const aside = `${file}.unreadable-${new Date().toISOString().replace(/[:.]/g, '-')}`;
      fs.renameSync(file, aside);
    }
    const keys = new Set(current.ok ? current.disabled : []);
    const key = importerVersionKey(importerId, version);
    if (disabled) keys.add(key); else keys.delete(key);
    const doc: EnablementDocument = { encoding: IMPORTER_ENABLEMENT_ENCODING, disabled: [...keys].sort() };
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, `${JSON.stringify(doc, null, 2)}\n`, 'utf-8');
    fs.renameSync(tmp, file);
  }
}

/** A source row with the importer version it is bound to. */
export interface BoundSource extends ImporterSourceUse {
  importerId: string;
  version: string;
}

/**
 * The importer version each source of the open workspace is bound to: the
 * envelope's `importer` (plan WP3), else the source's recorded importer
 * version, with the importer resolved from the stored source type. Sources
 * of reserved namespaces (a Git update's scratch run) are not listed.
 */
export async function boundSources(
  db: Pick<IDbModule, 'runQuery'>,
  resolveImporterId: (sourceType: string) => string | null,
): Promise<BoundSource[]> {
  const rows = await db.runQuery(
    `MATCH (s:RIA_SRC_Source)
     RETURN s.source_id AS sourceId, s.name AS name, s.target_namespace AS namespace,
            s.source_type AS sourceType, s.importer_version AS importerVersion, s.config_data AS configData`,
  );
  const result: BoundSource[] = [];
  for (const row of rows) {
    const namespace = String(row.namespace ?? '');
    if (isReservedNamespaceName(namespace)) continue;
    let importerId = '';
    let version = '';
    try {
      const envelope = JSON.parse(String(row.configData ?? '')) as { importer?: { id?: unknown; version?: unknown } };
      if (typeof envelope?.importer?.id === 'string') importerId = envelope.importer.id;
      if (typeof envelope?.importer?.version === 'string') version = envelope.importer.version;
    } catch { /* legacy or empty configuration: fall back to the columns */ }
    if (!importerId) importerId = resolveImporterId(String(row.sourceType ?? '')) ?? '';
    if (!version) version = String(row.importerVersion ?? '');
    if (!importerId) continue;
    result.push({
      sourceId: String(row.sourceId ?? ''),
      name: String(row.name ?? ''),
      namespace,
      importerId,
      version,
    });
  }
  return result;
}

/** An installed version as the resolver sees it. */
export interface InstalledImporterVersion {
  importerId: string;
  version: string;
}

/**
 * Effective state of every installed version (proposal §2): check 4, the
 * user's setting, then check 5, the default rule. Pure.
 */
export function resolveImporterEnablement(
  installed: readonly InstalledImporterVersion[],
  settings: EnablementRead,
  bound: readonly Pick<BoundSource, 'importerId' | 'version'>[],
): Map<string, ImporterEffectiveState & { enabledByDefault: boolean; userDisabled: boolean }> {
  const newest = new Map<string, string>();
  for (const v of installed) {
    const prev = newest.get(v.importerId);
    if (prev === undefined || compareImporterVersions(v.version, prev) > 0) newest.set(v.importerId, v.version);
  }
  const boundKeys = new Set(bound.map((b) => importerVersionKey(b.importerId, b.version)));
  const states = new Map<string, ImporterEffectiveState & { enabledByDefault: boolean; userDisabled: boolean }>();
  for (const v of installed) {
    const key = importerVersionKey(v.importerId, v.version);
    const enabledByDefault = newest.get(v.importerId) === v.version || boundKeys.has(key);
    if (!settings.ok) {
      states.set(key, {
        enabled: false, reason: 'settings-unreadable', enabledByDefault, userDisabled: false,
        message: `Importer ${key} is disabled because the importer settings cannot be read (${settings.problem}). ` +
          'Change a setting in Settings › Importers to replace the file.',
      });
      continue;
    }
    const userDisabled = settings.disabled.has(key);
    if (userDisabled) {
      states.set(key, {
        enabled: false, reason: 'user-disabled', enabledByDefault, userDisabled,
        message: `Importer ${key} is disabled in Settings › Importers. Enable it there to run it.`,
      });
    } else if (!enabledByDefault) {
      states.set(key, {
        enabled: false, reason: 'not-default', enabledByDefault, userDisabled,
        message: `Importer ${key} is neither the newest installed version nor used by a source of this workspace.`,
      });
    } else {
      states.set(key, { enabled: true, enabledByDefault, userDisabled });
    }
  }
  return states;
}
/**
 * The orchestration's view of enablement: the effective state of one
 * installed version for the open workspace. Called before every importer
 * process spawn and again before publication. `workingDir` is the workspace
 * the run belongs to (its plug-in folder and approvals, plan WP16).
 */
export interface ImporterEnablementGate {
  stateOf(entry: ImporterCatalogEntry, context?: { workingDir?: string }): Promise<ImporterEffectiveState>;
  /**
   * The registry for a workspace: built-in packages plus the verified
   * plug-in folder packages (plan WP16). Absent: the orchestration's own
   * built-in registry.
   */
  registryFor?(workingDir: string | null): CatalogImporterRegistry;
  /** Why no usable package serves this importer ID or source type, for the refusal message (plan WP16). */
  unavailableReason?(workingDir: string | null, name: { importerId?: string; sourceType?: string }): string | null;
}

/** Every version is enabled: hosts and tests without per-user settings. */
export const ALWAYS_ENABLED: ImporterEnablementGate = {
  async stateOf() { return { enabled: true }; },
};

export interface ImporterEnablementService extends ImporterEnablementGate {
  readonly store: ImporterEnablementStore;
  readonly trust: ImporterTrustStore;
  /** Scan the built-in packages and the plug-in folders for a workspace. */
  scan(workingDir?: string | null): PluginScan;
  /** Rows of Settings › Importers; sources only when a workspace database is open. */
  list(activeRuns?: (importerId: string, version: string) => number, workingDir?: string | null): Promise<ImporterSettingsEntry[]>;
  /** Settings › Importers in full (policy, developer mode, keys, workspace). */
  settings(activeRuns?: (importerId: string, version: string) => number, workingDir?: string | null): Promise<Omit<ImporterSettingsList, 'pendingPublications'>>;
  /**
   * Approve a workspace importer version for the current user and this
   * workspace: exactly its digest, key and capability set. Throws when there
   * is nothing to approve (not a workspace importer, or unusable).
   */
  approve(importerId: string, version: string, workingDir: string): ImporterApproval;
  revokeApproval(importerId: string, version: string, workingDir: string): void;
  setDeveloperMode(enabled: boolean): void;
  addUserKey(name: string, publicKeyPem: string): void;
  removeUserKey(fingerprint: string): void;
}

export interface ImporterEnablementOptions {
  /** The store; or `userDataDir`, from which one is created. */
  store?: ImporterEnablementStore;
  /** The importer state directory (plan WP15): enablement and trust files. */
  userDataDir?: () => string;
  /**
   * Legacy: the built-in entries only, without plug-in folders (tests and
   * hosts that predate WP16). Ignored when `plugins` is given.
   */
  catalog?: () => readonly ImporterCatalogEntry[];
  /** Plug-in folders (plan WP16). */
  plugins?: {
    /** `<resources>/plugins`, or null when the installation has none. */
    pluginsDir: () => string | null;
    cacheDir: () => string;
    /** Built-in package directories; defaults to the catalog's. */
    builtinDirs?: () => string[];
  };
  db?: Pick<IDbModule, 'runQuery' | 'getStatus'> | null;
  /** The open workspace's root, when no `workingDir` is passed. */
  workspaceRoot?: () => string | null;
}

/**
 * Enablement over the catalog, the plug-in folders, the per-user stores and
 * the open workspace's sources. `db` may be closed; without an open database
 * no source binds a version.
 */
export function createImporterEnablementService(opts: ImporterEnablementOptions): ImporterEnablementService {
  const store = opts.store ?? (opts.userDataDir ? new ImporterEnablementStore({ userDataDir: opts.userDataDir }) : null);
  if (!store) throw new Error('createImporterEnablementService needs a store or a userDataDir');
  const stateDir = opts.userDataDir ?? (() => path.dirname(store.settingsPath()));
  const trust = new ImporterTrustStore(stateDir);

  const scan = (workingDir?: string | null): PluginScan => {
    const root = workingDir ?? opts.workspaceRoot?.() ?? null;
    if (opts.plugins) {
      return scanImporterPlugins({
        pluginsDir: opts.plugins.pluginsDir(),
        workspaceRoot: root,
        cacheDir: opts.plugins.cacheDir(),
        ...(opts.plugins.builtinDirs ? { builtinDirs: opts.plugins.builtinDirs() } : {}),
        trustStore: trust,
      });
    }
    // Legacy: the given entries as built-in packages, the default policy.
    const entries = opts.catalog?.() ?? [];
    const catalog = createImporterCatalog({ packageDirs: entries.map((e) => e.packageDir) });
    const records: PluginRecord[] = entries.map((entry) => ({
      key: importerVersionKey(entry.manifest.id, entry.manifest.version),
      importerId: entry.manifest.id, version: entry.manifest.version,
      displayName: entry.manifest.displayName, publisher: entry.manifest.publisher,
      folder: 'installation', builtIn: true, signature: { state: 'built-in' },
      names: [entry.manifest.sourceType, ...(entry.manifest.aliases ?? [])],
      capabilities: Object.entries(entry.manifest.capabilities ?? {}).filter(([k, v]) => v === true && k !== 'maxHeapMb').map(([k]) => k).sort(),
      status: 'usable', problems: [], entry,
    }));
    return {
      policy: { path: '', exists: false, policy: { ...DEFAULT_POLICY }, keys: [], problems: [] },
      trust: trust.read(), trustedKeys: [], developerModeActive: false, records, catalog,
      registry: createImporterRegistry(catalog), workspace: null,
    };
  };

  const resolveIdFrom = (records: readonly PluginRecord[]) => (sourceType: string): string | null => {
    const entry = records.map((r) => r.entry).find((e) => e && (e.manifest.sourceType === sourceType || (e.manifest.aliases ?? []).includes(sourceType)));
    return entry?.manifest.id ?? null;
  };
  const sources = async (records: readonly PluginRecord[]): Promise<BoundSource[]> => {
    const db = opts.db;
    if (!db || db.getStatus().state !== 'open') return [];
    try { return await boundSources(db, resolveIdFrom(records)); } catch { return []; }
  };
  const evaluate = async (workingDir?: string | null) => {
    const s = scan(workingDir);
    const bound = await sources(s.records);
    const root = s.workspace?.root ?? null;
    const states = resolveEffectiveStates(s, { userSettings: store.read(), bound, workspaceId: root ? workspaceIdentity(root) : null });
    return { s, bound, states, root };
  };
  const recordOf = (s: PluginScan, importerId: string, version: string, folder?: 'installation' | 'workspace'): PluginRecord | undefined =>
    s.records.find((r) => r.importerId === importerId && r.version === version && (!folder || r.folder === folder) && r.status === 'usable')
    ?? s.records.find((r) => r.importerId === importerId && r.version === version && (!folder || r.folder === folder));

  const entryRows = (s: PluginScan, states: Map<PluginRecord, EffectiveState>, bound: BoundSource[], root: string | null,
    activeRuns?: (importerId: string, version: string) => number): ImporterSettingsEntry[] =>
    s.records.map((r): ImporterSettingsEntry => {
      const st = states.get(r)!;
      const approval = r.folder === 'workspace' && root && s.trust.ok ? approvalFor(s.trust.doc.approvals, r, workspaceIdentity(root)) : null;
      return {
        importerId: r.importerId,
        version: r.version,
        displayName: r.displayName,
        publisher: r.publisher,
        folder: r.folder,
        builtIn: r.builtIn,
        ...(r.file ? { file: r.file } : {}),
        ...(r.digest ? { digest: r.digest } : {}),
        signature: r.signature,
        problems: [...r.problems],
        ...(r.folder === 'workspace' ? { approval: approval ? { approvedAt: approval.approvedAt, user: approval.user } : null } : {}),
        capabilities: r.capabilities,
        sources: bound
          .filter((b) => b.importerId === r.importerId && b.version === r.version)
          .map(({ sourceId, name, namespace }) => ({ sourceId, name, namespace })),
        enabledByDefault: st.enabledByDefault,
        userDisabled: st.userDisabled,
        state: { enabled: st.enabled, ...(st.reason ? { reason: st.reason } : {}), ...(st.message ? { message: st.message } : {}) },
        activeRuns: activeRuns?.(r.importerId, r.version) ?? 0,
      };
    });

  return {
    store,
    trust,
    scan,
    registryFor: opts.plugins ? (workingDir) => scan(workingDir).registry : undefined,
    unavailableReason: (workingDir, name) => unavailableReason(scan(workingDir), name),

    async stateOf(entry, context) {
      const { s, states } = await evaluate(context?.workingDir);
      const record = s.records.find((r) => r.entry && r.importerId === entry.manifest.id && r.version === entry.manifest.version
        && r.folder === entry.origin.folder && (r.digest ?? '') === (entry.origin.digest ?? ''));
      if (!record) {
        return { enabled: false, reason: 'invalid', message: `Importer ${importerVersionKey(entry.manifest.id, entry.manifest.version)} is no longer installed as verified; scan again and retry.` };
      }
      const st = states.get(record)!;
      return { enabled: st.enabled, ...(st.reason ? { reason: st.reason } : {}), ...(st.message ? { message: st.message } : {}) };
    },

    async list(activeRuns, workingDir) {
      const { s, bound, states, root } = await evaluate(workingDir);
      return entryRows(s, states, bound, root, activeRuns);
    },

    async settings(activeRuns, workingDir) {
      const { s, bound, states, root } = await evaluate(workingDir);
      const entries = entryRows(s, states, bound, root, activeRuns);
      const read = store.read();
      const policy = policySummary(s.policy);
      return {
        entries,
        settingsPath: store.settingsPath(),
        ...(read.ok ? {} : { settingsProblem: read.problem }),
        policy,
        developerMode: {
          available: policy.allowDeveloperMode,
          enabled: s.developerModeActive,
          unverifiedActive: s.records.some((r) => r.signature.state === 'unsigned' && r.status === 'usable' && states.get(r)?.enabled),
        },
        userKeys: s.trust.doc.userKeys.map(({ name, fingerprint, addedAt }) => ({ name, fingerprint, addedAt })),
        trustPath: trust.trustPath(),
        ...(s.trust.ok ? {} : { trustProblem: s.trust.problem }),
        ...(s.workspace ? {
          workspace: {
            root: s.workspace.root,
            pluginsDir: s.workspace.pluginsDir,
            settingsPath: s.workspace.settings.path,
            ...(s.workspace.settings.ok ? {} : { settingsProblem: s.workspace.settings.problem }),
          },
        } : {}),
      };
    },

    approve(importerId, version, workingDir) {
      const s = scan(workingDir);
      const record = recordOf(s, importerId, version, 'workspace');
      if (!record) throw new Error(`${importerVersionKey(importerId, version)} is not a workspace importer of ${workingDir}`);
      if (record.status !== 'usable' || !record.digest) {
        throw new Error(`${record.key} cannot be approved: ${record.problems.join('; ') || record.status}`);
      }
      const workspaceId = workspaceIdentity(workingDir);
      const approval: ImporterApproval = {
        importerId, version, digest: record.digest,
        keyFingerprint: record.signature.keyFingerprint ?? null,
        capabilities: [...record.capabilities],
        workspaceId, workspaceRoot: path.resolve(workingDir),
        user: currentUserName(), approvedAt: new Date().toISOString(),
      };
      trust.update((doc) => {
        // One approval per id@version and workspace: other bytes replace it.
        doc.approvals = doc.approvals.filter((a) => !(a.importerId === importerId && a.version === version && a.workspaceId === workspaceId));
        doc.approvals.push(approval);
      });
      return approval;
    },

    revokeApproval(importerId, version, workingDir) {
      const workspaceId = workspaceIdentity(workingDir);
      trust.update((doc) => {
        doc.approvals = doc.approvals.filter((a) => !(a.importerId === importerId && a.version === version && a.workspaceId === workspaceId));
      });
    },

    setDeveloperMode(enabled) {
      const s = scan(null);
      if (enabled && !policySummary(s.policy).allowDeveloperMode) {
        throw new Error('Developer mode is not available: the distribution policy does not allow it (allowDeveloperMode)');
      }
      trust.update((doc) => { doc.developerMode = enabled; });
    },

    addUserKey(name, publicKeyPem) {
      const s = scan(null);
      if (!policySummary(s.policy).allowUserKeys) {
        throw new Error('User keys are not available: the distribution policy does not allow them (allowUserKeys)');
      }
      if (!/^[A-Za-z0-9][A-Za-z0-9._ -]{0,63}$/.test(name)) throw new Error('A key name has 1–64 letters, digits, spaces, dots, dashes or underscores');
      const fingerprint = keyFingerprint(loadEd25519PublicKey(publicKeyPem));
      trust.update((doc) => {
        doc.userKeys = doc.userKeys.filter((k) => k.fingerprint !== fingerprint);
        doc.userKeys.push({ name, fingerprint, publicKeyPem, addedAt: new Date().toISOString() });
      });
    },

    removeUserKey(fingerprint) {
      trust.update((doc) => { doc.userKeys = doc.userKeys.filter((k) => k.fingerprint !== fingerprint); });
    },
  };
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
