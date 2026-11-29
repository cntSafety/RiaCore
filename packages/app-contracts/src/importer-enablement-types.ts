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
 * Importer enablement (importer plug-in plan WP13, proposal §2 "Enable and
 * disable"): the effective state of every installed importer version, the
 * per-user disable setting and the statuses a source reports.
 *
 * P1 implemented checks 4 (the user disabled it) and 5 (the default rule) of
 * the proposal's effective-state order; WP16 adds the distribution policy
 * (check 1), signature, trust, validation and digest conflicts (check 2),
 * per-user approval of workspace importers (check 3), the workspace setting
 * (check 5), developer mode and user keys.
 */

/** Why an importer version is not enabled. */
export type ImporterDisabledReason =
  /** Blocked by the distribution policy (check 1): `blockedImporters`, `workspaceImporters: deny`, or an unreadable policy. No setting changes it. */
  | 'blocked-by-policy'
  /** Signature, trust or validation failed (check 2). */
  | 'invalid'
  /** The same `id@version` exists with different bytes (check 2); remove one copy. */
  | 'conflicted'
  /** A workspace importer the current user has not approved for this workspace (check 3). */
  | 'awaiting-approval'
  /** Disabled by the workspace setting `ria-config/importers.yaml` (check 5, workspace importers only). */
  | 'workspace-disabled'
  /** The current user disabled it in Settings › Importers (check 4). */
  | 'user-disabled'
  /**
   * Default rule (check 5): neither the newest installed version of its
   * importer nor a version a source of the open workspace is bound to.
   */
  | 'not-default'
  /** The per-user settings file cannot be read; every importer stays disabled until it is saved again. */
  | 'settings-unreadable';

/** Effective state of one installed importer version. */
export interface ImporterEffectiveState {
  enabled: boolean;
  /** Present when `enabled` is false. */
  reason?: ImporterDisabledReason;
  /** One sentence for the user, naming the remedy. */
  message?: string;
}

/** A source of the open workspace that uses an importer version. */
export interface ImporterSourceUse {
  sourceId: string;
  name: string;
  namespace: string;
}

/** One row of Settings › Importers. */
export interface ImporterSettingsEntry {
  importerId: string;
  version: string;
  displayName: string;
  publisher: string;
  /**
   * Where the package was found: the installation (a package built into the
   * application, or a `.riaimporter` file in `<resources>/plugins/importers/`)
   * or the open workspace's `ria-plugins/importers/` (plan WP16).
   */
  folder: 'installation' | 'workspace';
  /** True for a package built into this application (no `.riaimporter` file). */
  builtIn: boolean;
  /** Absolute path of the `.riaimporter` file, when there is one. */
  file?: string;
  /** SHA-256 of the archive bytes: the identity an approval covers. */
  digest?: string;
  /** Signature state of the package. */
  signature: ImporterSignatureInfo;
  /** Verification, validation or conflict problems; empty for a usable package. */
  problems: string[];
  /** Workspace importers: the current user's approval for this workspace, or null. */
  approval?: { approvedAt: string; user: string } | null;
  /** Declared capabilities that need approval (child processes, workers, native addons). */
  capabilities: string[];
  /** Sources of the open workspace bound to this version (empty without an open workspace). */
  sources: ImporterSourceUse[];
  /** True when the default rule enables this version (newest, or bound by a source). */
  enabledByDefault: boolean;
  /** True when the current user disabled this version. */
  userDisabled: boolean;
  state: ImporterEffectiveState;
  /** Import runs of this version that are running now. */
  activeRuns: number;
}

export interface ImporterSignatureInfo {
  /**
   * `built-in`: part of the application; `trusted`: signed by a trusted key;
   * `unsigned`: accepted in developer mode; `failed`: verification failed;
   * `not-read`: ignored by policy (`workspaceImporters: deny`).
   */
  state: 'built-in' | 'trusted' | 'unsigned' | 'failed' | 'not-read';
  /** SHA-256 fingerprint of the signing key's SPKI DER. */
  keyFingerprint?: string;
  /** The key's name in the distribution policy or among the user's keys. */
  keyName?: string;
}

/** The distribution policy as Settings › Importers shows it (plan WP16). */
export interface ImporterPolicySummary {
  /** Absolute path of `policy.json`; when it does not exist the defaults apply. */
  path: string;
  exists: boolean;
  workspaceImporters: 'allow' | 'signed' | 'deny';
  allowUserKeys: boolean;
  allowDeveloperMode: boolean;
  /** Whether `import run --approve-workspace-importers` may approve during a run. */
  allowApproveOnRun: boolean;
  blockedImporters: string[];
  trustedKeys: Array<{ name: string; fingerprint: string }>;
  /** Set when the policy cannot be read or is invalid: every importer is blocked (fail closed). */
  problems: string[];
}

/** A key the user added (only where the policy sets `allowUserKeys`). */
export interface ImporterUserKey {
  name: string;
  fingerprint: string;
  addedAt: string;
}

/** A finished run waiting for the user's decision (D5). */
export interface PendingImportPublication {
  runId: string;
  sourceId: string;
  namespace: string;
  importerId: string;
  version: string;
  /** Why it waits, for the confirmation text. */
  message: string;
  stagedAt: string;
}

/** What `importers.listSettings` returns. */
export interface ImporterSettingsList {
  entries: ImporterSettingsEntry[];
  /** Absolute path of the per-user settings file. */
  settingsPath: string;
  /** Set when the settings file exists but cannot be read; saving replaces it. */
  settingsProblem?: string;
  /** Finished runs whose importer was disabled while they ran. */
  pendingPublications: PendingImportPublication[];
  /** Distribution policy (plan WP16); absent in hosts without plug-in folders. */
  policy?: ImporterPolicySummary;
  /** Developer mode: available only where the policy allows it. */
  developerMode?: { available: boolean; enabled: boolean; unverifiedActive: boolean };
  userKeys?: ImporterUserKey[];
  /** Absolute path of the per-user trust file (approvals, developer mode, user keys). */
  trustPath?: string;
  /** Set when the trust file cannot be read: no approval, user key or developer mode applies until it is saved again. */
  trustProblem?: string;
  /** The open workspace's plug-in folder and setting, when a workspace is open. */
  workspace?: { root: string; pluginsDir: string; settingsPath: string; settingsProblem?: string };
}

export interface ApproveImporterParams {
  importerId: string;
  version: string;
}

export interface SetDeveloperModeParams {
  enabled: boolean;
}

export interface AddImporterUserKeyParams {
  name: string;
  /** Ed25519 public key, SPKI PEM. */
  publicKeyPem: string;
}

export interface RemoveImporterUserKeyParams {
  fingerprint: string;
}

export interface SetImporterEnabledParams {
  importerId: string;
  version: string;
  enabled: boolean;
}

export interface ConfirmImportPublicationParams {
  runId: string;
  /** True publishes the staged result; false discards it and keeps the previous import. */
  publish: boolean;
}

/**
 * Status of a source's importer (proposal §2 "Workspace importer record").
 * P1 reports `ok`, `disabled` and `missing`; WP16 adds the policy, approval
 * and conflict statuses; WP17 the two version offers. A status
 * never blocks opening; it gates run, re-import and Git update.
 */
export type SourceImporterStatus =
  | 'ok' | 'disabled' | 'missing' | 'blocked-by-policy' | 'awaiting-approval' | 'conflicted'
  /** Plan WP17, an offer: a newer enabled version of the importer is installed. Runs are unaffected. */
  | 'newer-version-available'
  /** Plan WP17, an offer: the bound version writes a newer metamodel version than the namespace uses. Runs keep the version. */
  | 'metamodel-update-available';

// ── Version-change preview (importer plug-in plan WP17, proposal §2) ──

export interface PropertySchemaChange {
  key: string;
  changes: string[];
}

export interface VersionChangePreview {
  sourceId: string;
  namespace: string;
  from: { importerId: string; version: string } | null;
  to: { importerId: string; version: string; folder: 'installation' | 'workspace'; builtIn: boolean; digest: string | null };
  /** False when the change is refused; `refusal` says why. */
  allowed: boolean;
  refusal?: string;
  properties: {
    configVersion: { from: number | null; to: number };
    added: string[];
    removed: string[];
    changed: PropertySchemaChange[];
    /** Migration steps the stored configuration would go through. */
    migration: string[];
    /** Problems migrating the stored configuration; a non-empty list refuses the change. */
    migrationProblems: string[];
  };
  metamodel: {
    family: string;
    /** The namespace's current version, or null for a namespace not yet bound to the family. */
    current: number | null;
    fromWrites: number[];
    toWrites: number[];
    /** Whether the target writes the current version (the run keeps it). */
    canKeep: boolean;
    /** The newest version the target writes. */
    toNewest: number;
  };
  capabilities: { added: string[]; removed: string[] };
  /** The target's effective state for this workspace (an approval may still be needed). */
  targetState: ImporterEffectiveState;
  categorization: string;
  views: string;
  note: string;
}


export interface SetImporterVersionParams {
  sourceId: string;
  version: string;
}

export interface SetImporterVersionResult {
  preview: VersionChangePreview;
  /** True when the source is now bound to the target version. */
  applied: boolean;
}
