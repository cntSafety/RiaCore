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
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import type { ImporterSettingsList, SetImporterEnabledParams } from '@riacore/app-contracts';
import { api } from '../api/riacore';

/**
 * Settings › Importers (plan WP13): every installed importer version with its
 * effective state. The list depends on the open workspace (the sources bound
 * to each version), so the key is workspace-scoped and dropped on a workspace
 * transition; the per-user settings themselves live outside any workspace.
 */
export const IMPORTER_SETTINGS_QUERY_KEY = ['importers.listSettings'] as const;

export function useImporterSettings() {
  return useQuery<ImporterSettingsList>({
    queryKey: IMPORTER_SETTINGS_QUERY_KEY,
    queryFn: () => api.importers.listSettings(),
    staleTime: 5_000,
  });
}

/**
 * A trust-settings change (plan WP16: approve, revoke, developer mode, user
 * keys). Like the enable switch, the returned list replaces the cached one
 * and the source list is refetched.
 */
export function useImporterTrustChange<P>(change: (params: P) => Promise<ImporterSettingsList>) {
  const queryClient = useQueryClient();
  return useMutation<ImporterSettingsList, Error, P>({
    mutationFn: change,
    onSuccess: (list) => {
      queryClient.setQueryData(IMPORTER_SETTINGS_QUERY_KEY, list);
      void queryClient.invalidateQueries({ queryKey: ['imports.listSources'] });
    },
  });
}

/**
 * Enable or disable one importer version. On success the settings list is
 * replaced by the returned one, and the source list (whose run actions follow
 * each source's importer status) is refetched.
 */
export function useSetImporterEnabled() {
  const queryClient = useQueryClient();
  return useMutation<ImporterSettingsList, Error, SetImporterEnabledParams>({
    mutationFn: ({ importerId, version, enabled }) => api.importers.setEnabled(importerId, version, enabled),
    onSuccess: (list) => {
      queryClient.setQueryData(IMPORTER_SETTINGS_QUERY_KEY, list);
      void queryClient.invalidateQueries({ queryKey: ['imports.listSources'] });
    },
  });
}
