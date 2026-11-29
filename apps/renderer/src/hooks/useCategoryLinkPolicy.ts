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
import { useCallback } from 'react';
import { App } from 'antd';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import type { CategoryLinkPolicyMode } from '@riacore/app-contracts';
import { api } from '../api/riacore';

const MODE_KEY = ['linkPolicy.mode'] as const;

/**
 * The open workspace's category link policy mode
 * (`ria-config/category-link-policy.yaml`, plan WP23). It is a workspace
 * setting, so it is refetched on mount rather than cached across workspaces.
 */
export function useCategoryLinkPolicyMode(enabled = true) {
  return useQuery<CategoryLinkPolicyMode>({
    queryKey: MODE_KEY,
    queryFn: () => api.linkPolicy.getMode(),
    enabled,
    staleTime: 0,
    retry: false,
  });
}

export function useSetCategoryLinkPolicyMode() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (mode: CategoryLinkPolicyMode) => api.linkPolicy.setMode(mode),
    onSuccess: async () => {
      await qc.invalidateQueries({ queryKey: MODE_KEY });
    },
  });
}

/**
 * Shows the category link policy warnings a link mutation returned (`warn`
 * mode creates the link and reports why its imported endpoint fails the
 * policy). Safe outside an antd `App` provider.
 */
export function usePolicyWarningNotice() {
  const { message } = App.useApp();
  return useCallback((data: unknown) => {
    const warnings = (data as { policyWarnings?: unknown } | undefined)?.policyWarnings;
    if (!Array.isArray(warnings)) return;
    for (const warning of warnings) {
      if (typeof warning === 'string' && typeof message?.warning === 'function') {
        message.warning(`Category link policy: ${warning}`);
      }
    }
  }, [message]);
}
