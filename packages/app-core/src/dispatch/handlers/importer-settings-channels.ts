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
 * Importer enablement channels (importer plug-in plan WP13, proposal §2):
 *
 * - `importers.listSettings` and `importers.setEnabled` back Settings ›
 *   Importers. The per-user store lives in the host's settings directory
 *   (`deps.importerEnablement`, injected by the worker, the CLI and the
 *   browser development server), so the worker answers them directly, as it
 *   does for the cross-namespace link settings. They need no workspace; with
 *   one open, the sources bound to each version are listed and count for the
 *   default rule.
 * - `imports.confirmPublication` and `imports.listPendingPublications` handle
 *   decision D5: a run whose importer was disabled while it ran is published
 *   only after the user confirms.
 *
 * - `importers.approve`, `importers.revokeApproval`, `importers.setDeveloperMode`,
 *   `importers.addUserKey` and `importers.removeUserKey` (plan WP16) change the
 *   per-user trust store. Approvals need an open workspace: they cover a
 *   workspace importer's exact bytes in that workspace.
 *
 * No channel here loads or runs importer code.
 */

import type { ImporterSettingsEntry, ImporterSettingsList } from '@riacore/app-contracts';
import { afterImportPersisted } from './import-store-hooks.js';
import type { createRegistry } from '../channel-registry.js';
import type { ServiceDependencies } from '../types.js';
import { activeRuns } from '../../importers/active-runs.js';

function runningCount(deps: ServiceDependencies): (importerId: string, version: string) => number {
  const runs = activeRuns(deps.dbModule).filter((r) => r.phase === 'running');
  return (importerId, version) => runs.filter((r) => r.importerId === importerId && r.version === version).length;
}

/** The open workspace's root, or null. */
async function openWorkingDir(deps: ServiceDependencies): Promise<string | null> {
  try {
    const status = await deps.workspaceService?.getStatus();
    return status?.state === 'open' ? status.info.workingDir : null;
  } catch {
    return null;
  }
}

async function requireWorkingDir(deps: ServiceDependencies, channel: string): Promise<string> {
  const dir = await openWorkingDir(deps);
  if (!dir) throw new Error(`${channel} needs an open workspace: an approval covers a workspace importer in one workspace`);
  return dir;
}

function versionParams(payload: unknown, channel: string): { importerId: string; version: string } {
  const p = payload as { importerId?: unknown; version?: unknown } | undefined;
  if (typeof p?.importerId !== 'string' || p.importerId === '' || typeof p.version !== 'string' || p.version === '') {
    throw new Error(`${channel} needs { importerId: string, version: string }`);
  }
  return { importerId: p.importerId, version: p.version };
}

async function settingsList(deps: ServiceDependencies): Promise<ImporterSettingsList> {
  const pendingPublications = deps.orchestration?.listPendingPublications() ?? [];
  if (deps.importerEnablement) {
    return { ...(await deps.importerEnablement.settings(runningCount(deps), await openWorkingDir(deps))), pendingPublications };
  }
  // A host without per-user settings: every installed version is enabled.
  const entries = (deps.registry?.catalog?.list() ?? []).map((entry): ImporterSettingsEntry => ({
    importerId: entry.manifest.id,
    version: entry.manifest.version,
    displayName: entry.manifest.displayName,
    publisher: entry.manifest.publisher,
    folder: 'installation',
    builtIn: entry.origin.builtIn,
    signature: { state: 'built-in' },
    problems: [],
    capabilities: [],
    sources: [],
    enabledByDefault: true,
    userDisabled: false,
    state: { enabled: true },
    activeRuns: 0,
  }));
  return { entries, settingsPath: '', pendingPublications };
}

export function registerImporterSettingsChannels(
  registry: ReturnType<typeof createRegistry>,
): void {
  registry.register('importers.listSettings', async (_payload, deps, _ctx) => settingsList(deps), {
    requiresWorkspace: false,
    category: 'importers',
  });

  // A per-user setting, not workspace content: no `mutates`, so nothing is
  // stored and the workspace revision does not advance. Every spawn and every
  // publication reads the store again, so the change applies to the next one.
  registry.register('importers.setEnabled', async (payload, deps, _ctx) => {
    if (!deps.importerEnablement) throw new Error('Importer settings are not available in this host');
    const p = payload as { importerId?: unknown; version?: unknown; enabled?: unknown } | undefined;
    if (typeof p?.importerId !== 'string' || p.importerId === '' || typeof p.version !== 'string' || p.version === ''
      || typeof p.enabled !== 'boolean') {
      throw new Error('importers.setEnabled needs { importerId: string, version: string, enabled: boolean }');
    }
    const known = await deps.importerEnablement.list(undefined, await openWorkingDir(deps));
    const exists = known.some((e) => e.importerId === p.importerId && e.version === p.version);
    if (!exists) throw new Error(`Importer ${p.importerId}@${p.version} is not installed`);
    deps.importerEnablement.store.setDisabled(p.importerId, p.version, !p.enabled);
    return settingsList(deps);
  }, {
    requiresWorkspace: false,
    category: 'importers',
  });

  // Trust settings (plan WP16): per user, never workspace content.
  registry.register('importers.approve', async (payload, deps, _ctx) => {
    if (!deps.importerEnablement) throw new Error('Importer settings are not available in this host');
    const { importerId, version } = versionParams(payload, 'importers.approve');
    deps.importerEnablement.approve(importerId, version, await requireWorkingDir(deps, 'importers.approve'));
    return settingsList(deps);
  }, { requiresWorkspace: true, category: 'importers' });

  registry.register('importers.revokeApproval', async (payload, deps, _ctx) => {
    if (!deps.importerEnablement) throw new Error('Importer settings are not available in this host');
    const { importerId, version } = versionParams(payload, 'importers.revokeApproval');
    deps.importerEnablement.revokeApproval(importerId, version, await requireWorkingDir(deps, 'importers.revokeApproval'));
    return settingsList(deps);
  }, { requiresWorkspace: true, category: 'importers' });

  registry.register('importers.setDeveloperMode', async (payload, deps, _ctx) => {
    if (!deps.importerEnablement) throw new Error('Importer settings are not available in this host');
    const p = payload as { enabled?: unknown } | undefined;
    if (typeof p?.enabled !== 'boolean') throw new Error('importers.setDeveloperMode needs { enabled: boolean }');
    deps.importerEnablement.setDeveloperMode(p.enabled);
    return settingsList(deps);
  }, { requiresWorkspace: false, category: 'importers' });

  registry.register('importers.addUserKey', async (payload, deps, _ctx) => {
    if (!deps.importerEnablement) throw new Error('Importer settings are not available in this host');
    const p = payload as { name?: unknown; publicKeyPem?: unknown } | undefined;
    if (typeof p?.name !== 'string' || typeof p.publicKeyPem !== 'string') throw new Error('importers.addUserKey needs { name: string, publicKeyPem: string }');
    deps.importerEnablement.addUserKey(p.name, p.publicKeyPem);
    return settingsList(deps);
  }, { requiresWorkspace: false, category: 'importers' });

  registry.register('importers.removeUserKey', async (payload, deps, _ctx) => {
    if (!deps.importerEnablement) throw new Error('Importer settings are not available in this host');
    const p = payload as { fingerprint?: unknown } | undefined;
    if (typeof p?.fingerprint !== 'string' || p.fingerprint === '') throw new Error('importers.removeUserKey needs { fingerprint: string }');
    deps.importerEnablement.removeUserKey(p.fingerprint);
    return settingsList(deps);
  }, { requiresWorkspace: false, category: 'importers' });

  registry.register('imports.confirmPublication', async (payload, deps, _ctx) => {
    if (!deps.orchestration) throw new Error('Import orchestration not configured');
    const p = payload as { runId?: unknown; publish?: unknown } | undefined;
    if (typeof p?.runId !== 'string' || p.runId === '' || typeof p.publish !== 'boolean') {
      throw new Error('imports.confirmPublication needs { runId: string, publish: boolean }');
    }
    const result = await deps.orchestration.confirmPublication(p.runId, p.publish);
    if (!result.ok) throw new Error(result.error);
    const status = await deps.workspaceService.getStatus();
    await afterImportPersisted(deps, status.state === 'open' ? status.info.workingDir : undefined, result.data);
    return result.data;
  }, { mutates: 'namespace', requiresWorkspace: true, category: 'imports' });

  registry.register('imports.listPendingPublications', async (_payload, deps, _ctx) =>
    deps.orchestration?.listPendingPublications() ?? [], {
    requiresWorkspace: false,
    category: 'imports',
  });
}
