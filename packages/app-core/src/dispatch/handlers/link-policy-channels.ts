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
 * IPC channel handlers for the category link policy (UCM proposal G7, plan
 * WP23). The mode is a workspace setting in
 * `ria-config/category-link-policy.yaml`, written directly (the file is its
 * persisted form); the check reads the graph only.
 */

import type { createRegistry } from '../channel-registry.js';
import type { ServiceDependencies } from '../types.js';
import {
  checkCategoryLinkPolicy,
  isCategoryLinkPolicyMode,
  readCategoryLinkPolicyMode,
  writeCategoryLinkPolicyMode,
} from '../../ucm/link-policy.js';

async function openWorkingDir(deps: ServiceDependencies): Promise<string> {
  const status = await deps.workspaceService.getStatus();
  if (status.state !== 'open') throw new Error('No workspace is open');
  return status.info.workingDir;
}

export function registerLinkPolicyChannels(
  registry: ReturnType<typeof createRegistry>,
): void {
  const CATEGORY = 'linkPolicy';

  registry.register('linkPolicy.getMode', async (_payload, deps, _ctx) => {
    return readCategoryLinkPolicyMode(await openWorkingDir(deps));
  }, { requiresWorkspace: true, category: CATEGORY });

  registry.register('linkPolicy.setMode', async (payload, deps, _ctx) => {
    const mode = (payload as { mode?: unknown } | undefined)?.mode;
    if (!isCategoryLinkPolicyMode(mode)) {
      throw new Error(`Unknown category link policy mode '${String(mode)}'; use off, warn or enforce`);
    }
    writeCategoryLinkPolicyMode(await openWorkingDir(deps), mode);
  }, { requiresWorkspace: true, category: CATEGORY });

  registry.register('linkPolicy.check', async (payload, deps, _ctx) => {
    const namespace = (payload as { namespace?: unknown } | undefined)?.namespace;
    if (namespace !== undefined && (typeof namespace !== 'string' || namespace.length === 0)) {
      throw new Error('linkPolicy.check: namespace must be a non-empty string when given');
    }
    const mode = readCategoryLinkPolicyMode(await openWorkingDir(deps));
    return checkCategoryLinkPolicy(deps.dbModule, { mode, ...(namespace ? { namespace } : {}) });
  }, { requiresWorkspace: true, category: CATEGORY });
}
