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
 * importer-policy.ts — the distribution policy, the per-user trust store and
 * the workspace importer setting (importer plug-in plan WP16, proposal §2
 * "Distribution policy", "Enable and disable", §11 "Trust and security").
 *
 * - **Distribution policy** `<resources>/plugins/policy.json`, written by
 *   whoever builds or deploys RiaCore. Missing: the defaults (workspace
 *   importers must be signed, no extra keys, no developer mode, nothing
 *   blocked). Present but unreadable or invalid: fail closed, every importer
 *   is blocked until the distribution fixes it. Trusted publisher keys are
 *   named in the policy and read from `<resources>/plugins/keys/<name>.pem`
 *   (Ed25519 SPKI PEM). User settings never override the policy.
 * - **Trust store** `importer-trust.json` in the installation's importer state
 *   directory (plan WP15): developer mode, user keys and exact-version
 *   approvals of workspace importers. Per user and machine, never in a
 *   workspace: copying or cloning a workspace approves nothing. Unreadable:
 *   fail closed (no approval, no user key, developer mode off) until saved.
 * - **Workspace setting** `<workspace>/ria-config/importers.yaml`: enables or
 *   disables workspace importers for that workspace (check 5). It never grants
 *   approval.
 *
 * Nothing here loads importer code.
 */

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { createHash, createPublicKey, type KeyObject } from 'node:crypto';
import { parse as parseYaml } from 'yaml';
import { keyFingerprint } from '@riacore/importer-sdk/dist/package/index.js';
import type { ImporterPolicySummary, ImporterUserKey } from '@riacore/app-contracts';
import { compareImporterVersions, importerVersionKey, importerVersionOrderProblem } from './importer-version.js';

export const POLICY_FILE_NAME = 'policy.json';
export const TRUST_FILE_NAME = 'importer-trust.json';
export const TRUST_ENCODING = 'ria-importer-trust/1';
export const WORKSPACE_IMPORTER_SETTINGS = path.join('ria-config', 'importers.yaml');
export const WORKSPACE_PLUGINS_DIR = path.join('ria-plugins', 'importers');
export const INSTALLATION_IMPORTERS_DIR = 'importers';
export const POLICY_KEYS_DIR = 'keys';

// ---------------------------------------------------------------------------
// Distribution policy
// ---------------------------------------------------------------------------

export interface DistributionPolicy {
  workspaceImporters: 'allow' | 'signed' | 'deny';
  trustedPublisherKeys: string[];
  allowUserKeys: boolean;
  allowDeveloperMode: boolean;
  /** `id`, `id@1.2.3` or `id@<range>` (space-separated comparators `<`, `<=`, `>`, `>=`, `=`). */
  blockedImporters: string[];
  /**
   * Whether a run may approve workspace importers itself
   * (`import run --approve-workspace-importers`). Default true; the concept
   * lets the policy forbid it (§10).
   */
  allowApproveOnRun: boolean;
}

export interface TrustedKey {
  name: string;
  fingerprint: string;
  key: KeyObject;
  source: 'policy' | 'user';
}

export interface PolicyRead {
  path: string;
  exists: boolean;
  policy: DistributionPolicy;
  keys: TrustedKey[];
  /** Non-empty: the policy is unusable and every importer is blocked. */
  problems: string[];
}

export const DEFAULT_POLICY: DistributionPolicy = {
  workspaceImporters: 'signed',
  trustedPublisherKeys: [],
  allowUserKeys: false,
  allowDeveloperMode: false,
  blockedImporters: [],
  allowApproveOnRun: true,
};

const POLICY_KEYS = new Set(Object.keys(DEFAULT_POLICY));
const KEY_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const BLOCK_RULE = /^([A-Za-z0-9][A-Za-z0-9._-]*)(?:@(.+))?$/;

/** Read the policy of an installation's `plugins` directory. Never throws. */
export function readDistributionPolicy(pluginsDir: string): PolicyRead {
  const file = path.join(pluginsDir, POLICY_FILE_NAME);
  const result: PolicyRead = { path: file, exists: false, policy: { ...DEFAULT_POLICY }, keys: [], problems: [] };
  let raw: string;
  try {
    raw = fs.readFileSync(file, 'utf-8');
    result.exists = true;
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') return result;
    result.problems.push(`cannot read ${file}: ${errorText(err)}`);
    return result;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw.replace(/^﻿/, ''));
  } catch (err) {
    result.problems.push(`${file} is not valid JSON: ${errorText(err)}`);
    return result;
  }
  if (!isRecord(parsed)) {
    result.problems.push(`${file} must be a JSON object`);
    return result;
  }
  const policy: DistributionPolicy = { ...DEFAULT_POLICY };
  for (const key of Object.keys(parsed)) if (!POLICY_KEYS.has(key)) result.problems.push(`unknown policy key ${JSON.stringify(key)}`);
  const v = parsed;
  if (v.workspaceImporters !== undefined) {
    if (v.workspaceImporters === 'allow' || v.workspaceImporters === 'signed' || v.workspaceImporters === 'deny') policy.workspaceImporters = v.workspaceImporters;
    else result.problems.push('workspaceImporters must be "allow", "signed" or "deny"');
  }
  for (const flag of ['allowUserKeys', 'allowDeveloperMode', 'allowApproveOnRun'] as const) {
    if (v[flag] === undefined) continue;
    if (typeof v[flag] === 'boolean') policy[flag] = v[flag] as boolean;
    else result.problems.push(`${flag} must be true or false`);
  }
  for (const list of ['trustedPublisherKeys', 'blockedImporters'] as const) {
    if (v[list] === undefined) continue;
    if (Array.isArray(v[list]) && (v[list] as unknown[]).every((x) => typeof x === 'string')) policy[list] = [...(v[list] as string[])];
    else result.problems.push(`${list} must be a list of strings`);
  }
  for (const rule of policy.blockedImporters) {
    const problem = blockRuleProblem(rule);
    if (problem) result.problems.push(problem);
  }
  for (const name of policy.trustedPublisherKeys) {
    if (!KEY_NAME.test(name)) { result.problems.push(`trusted key name ${JSON.stringify(name)} is not a file name`); continue; }
    const keyFile = path.join(pluginsDir, POLICY_KEYS_DIR, `${name}.pem`);
    try {
      const key = loadEd25519PublicKey(fs.readFileSync(keyFile, 'utf-8'));
      result.keys.push({ name, fingerprint: keyFingerprint(key), key, source: 'policy' });
    } catch (err) {
      result.problems.push(`trusted key ${name} (${keyFile}): ${errorText(err)}`);
    }
  }
  result.policy = policy;
  if (result.problems.length > 0) result.keys = [];
  return result;
}

/** An Ed25519 public key from SPKI PEM; throws otherwise. */
export function loadEd25519PublicKey(pem: string): KeyObject {
  const key = createPublicKey(pem);
  if (key.asymmetricKeyType !== 'ed25519') throw new Error(`not an Ed25519 public key (${String(key.asymmetricKeyType)})`);
  return key;
}

function blockRuleProblem(rule: string): string | null {
  const m = BLOCK_RULE.exec(rule.trim());
  if (!m) return `blocked importer rule ${JSON.stringify(rule)} is not "id", "id@version" or "id@<range>"`;
  if (m[2] === undefined) return null;
  for (const part of m[2].trim().split(/\s+/)) {
    const comparator = /^(<=|>=|<|>|=)?(.+)$/.exec(part);
    if (!comparator || importerVersionOrderProblem(comparator[2])) return `blocked importer rule ${JSON.stringify(rule)} has an invalid comparator ${JSON.stringify(part)}`;
  }
  return null;
}

/** Whether a blocked-importers rule list covers `id@version`. */
export function isBlockedByPolicy(rules: readonly string[], importerId: string, version: string): string | null {
  for (const rule of rules) {
    const m = BLOCK_RULE.exec(rule.trim());
    if (!m || m[1] !== importerId) continue;
    if (m[2] === undefined) return rule;
    const ok = m[2].trim().split(/\s+/).every((part) => {
      const c = /^(<=|>=|<|>|=)?(.+)$/.exec(part)!;
      const cmp = compareImporterVersions(version, c[2]);
      switch (c[1] ?? '=') {
        case '<': return cmp < 0;
        case '<=': return cmp <= 0;
        case '>': return cmp > 0;
        case '>=': return cmp >= 0;
        default: return cmp === 0;
      }
    });
    if (ok) return rule;
  }
  return null;
}

export function policySummary(read: PolicyRead): ImporterPolicySummary {
  return {
    path: read.path,
    exists: read.exists,
    workspaceImporters: read.problems.length ? 'deny' : read.policy.workspaceImporters,
    allowUserKeys: read.problems.length ? false : read.policy.allowUserKeys,
    allowDeveloperMode: read.problems.length ? false : read.policy.allowDeveloperMode,
    allowApproveOnRun: read.problems.length ? false : read.policy.allowApproveOnRun,
    blockedImporters: [...read.policy.blockedImporters],
    trustedKeys: read.keys.map((k) => ({ name: k.name, fingerprint: k.fingerprint })),
    problems: [...read.problems],
  };
}

// ---------------------------------------------------------------------------
// Per-user trust store
// ---------------------------------------------------------------------------

/** One exact-version approval of a workspace importer (proposal §2). */
export interface ImporterApproval {
  importerId: string;
  version: string;
  /** SHA-256 of the archive bytes. */
  digest: string;
  /** Fingerprint of the signing key, or null for an unsigned package (developer mode). */
  keyFingerprint: string | null;
  /** The capability set the user saw, sorted. */
  capabilities: string[];
  /** {@link workspaceIdentity} of the workspace it was approved in. */
  workspaceId: string;
  /** The workspace root, for display. */
  workspaceRoot: string;
  user: string;
  approvedAt: string;
}

interface TrustDocument {
  encoding: typeof TRUST_ENCODING;
  developerMode: boolean;
  userKeys: Array<ImporterUserKey & { publicKeyPem: string }>;
  approvals: ImporterApproval[];
}

export type TrustRead =
  | { ok: true; doc: TrustDocument }
  | { ok: false; problem: string; doc: TrustDocument };

function emptyTrust(): TrustDocument {
  return { encoding: TRUST_ENCODING, developerMode: false, userKeys: [], approvals: [] };
}

export class ImporterTrustStore {
  constructor(private readonly stateDir: () => string) {}

  trustPath(): string {
    return path.resolve(this.stateDir(), TRUST_FILE_NAME);
  }

  read(): TrustRead {
    const file = this.trustPath();
    let raw: string;
    try {
      raw = fs.readFileSync(file, 'utf-8');
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') return { ok: true, doc: emptyTrust() };
      return { ok: false, problem: `cannot read ${file}: ${errorText(err)}`, doc: emptyTrust() };
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw.replace(/^﻿/, ''));
    } catch (err) {
      return { ok: false, problem: `${file} is not valid JSON: ${errorText(err)}`, doc: emptyTrust() };
    }
    const d = parsed as Partial<TrustDocument> | null;
    const valid = !!d && typeof d === 'object' && d.encoding === TRUST_ENCODING && typeof d.developerMode === 'boolean'
      && Array.isArray(d.userKeys) && d.userKeys.every((k) => isRecord(k) && typeof k.name === 'string' && typeof k.publicKeyPem === 'string' && typeof k.fingerprint === 'string')
      && Array.isArray(d.approvals) && d.approvals.every((a) => isRecord(a) && typeof a.importerId === 'string' && typeof a.version === 'string'
        && typeof a.digest === 'string' && (a.keyFingerprint === null || typeof a.keyFingerprint === 'string')
        && Array.isArray(a.capabilities) && typeof a.workspaceId === 'string');
    if (!valid) return { ok: false, problem: `${file} is not a ${TRUST_ENCODING} document`, doc: emptyTrust() };
    return { ok: true, doc: d as TrustDocument };
  }

  /** Change the document. An unreadable file is moved aside first; written by temporary file and rename. */
  update(change: (doc: TrustDocument) => void): void {
    const current = this.read();
    const file = this.trustPath();
    if (!current.ok && fs.existsSync(file)) {
      fs.renameSync(file, `${file}.unreadable-${new Date().toISOString().replace(/[:.]/g, '-')}`);
    }
    const doc = current.ok ? current.doc : emptyTrust();
    change(doc);
    doc.approvals.sort((a, b) => importerVersionKey(a.importerId, a.version).localeCompare(importerVersionKey(b.importerId, b.version))
      || a.workspaceId.localeCompare(b.workspaceId));
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, `${JSON.stringify(doc, null, 2)}\n`, 'utf-8');
    fs.renameSync(tmp, file);
  }

  /** User keys as trusted keys; unreadable entries are skipped. */
  userKeys(doc: TrustDocument): TrustedKey[] {
    const keys: TrustedKey[] = [];
    for (const k of doc.userKeys) {
      try {
        const key = loadEd25519PublicKey(k.publicKeyPem);
        const fingerprint = keyFingerprint(key);
        if (fingerprint === k.fingerprint) keys.push({ name: k.name, fingerprint, key, source: 'user' });
      } catch { /* a damaged key is not trusted */ }
    }
    return keys;
  }
}

export function currentUserName(): string {
  try { return os.userInfo().username; } catch { return process.env.USERNAME ?? process.env.USER ?? ''; }
}

/**
 * The identity an approval is bound to: the workspace root's real path
 * (case-folded on Windows), SHA-256, first 16 hex digits. A clone in another
 * directory is another workspace, so cloning never carries an approval.
 */
export function workspaceIdentity(workspaceRoot: string): string {
  let real = path.resolve(workspaceRoot);
  try { real = fs.realpathSync.native(real); } catch { /* not created yet */ }
  if (process.platform === 'win32') real = real.toLowerCase();
  return createHash('sha256').update(real, 'utf8').digest('hex').slice(0, 16);
}

// ---------------------------------------------------------------------------
// Workspace setting (check 5 for workspace importers)
// ---------------------------------------------------------------------------

export type WorkspaceImporterSettings =
  | { ok: true; path: string; settings: ReadonlyMap<string, boolean> }
  | { ok: false; path: string; problem: string };

/**
 * `ria-config/importers.yaml`:
 *
 * ```yaml
 * importers:
 *   com.example.importer@1.2.0: enabled
 *   com.example.other@0.3.0: disabled
 * ```
 *
 * Missing: no setting. Unreadable or invalid: every workspace importer of the
 * workspace is disabled (fail closed) until it is fixed.
 */
export function readWorkspaceImporterSettings(workspaceRoot: string): WorkspaceImporterSettings {
  const file = path.join(workspaceRoot, WORKSPACE_IMPORTER_SETTINGS);
  let raw: string;
  try {
    raw = fs.readFileSync(file, 'utf-8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') return { ok: true, path: file, settings: new Map() };
    return { ok: false, path: file, problem: `cannot read ${file}: ${errorText(err)}` };
  }
  let parsed: unknown;
  try {
    parsed = parseYaml(raw);
  } catch (err) {
    return { ok: false, path: file, problem: `${file} is not valid YAML: ${errorText(err)}` };
  }
  if (parsed === null || parsed === undefined) return { ok: true, path: file, settings: new Map() };
  if (!isRecord(parsed) || Object.keys(parsed).some((k) => k !== 'importers') || (parsed.importers !== undefined && parsed.importers !== null && !isRecord(parsed.importers))) {
    return { ok: false, path: file, problem: `${file} must hold only an "importers" map of "id@version: enabled|disabled"` };
  }
  const settings = new Map<string, boolean>();
  for (const [key, value] of Object.entries((parsed.importers ?? {}) as Record<string, unknown>)) {
    if (!/^[^@\s]+@[^@\s]+$/.test(key) || (value !== 'enabled' && value !== 'disabled')) {
      return { ok: false, path: file, problem: `${file}: ${JSON.stringify(key)} must be an exact id@version set to enabled or disabled` };
    }
    settings.set(key, value === 'enabled');
  }
  return { ok: true, path: file, settings };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
