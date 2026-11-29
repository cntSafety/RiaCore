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
import { useQuery } from '@tanstack/react-query';
import type { ImporterInfo } from '@riacore/app-contracts';
import { api } from '../api/riacore';

/**
 * The installed importers, from the core's catalog (`importers.listAvailable`).
 *
 * Package data — labels, presentation, metamodel naming and concept
 * decoration — reaches the renderer only through this list, so no component
 * names an importer (importer plug-in plan WP4). The catalog does not depend
 * on the workspace, so the query is kept across workspace transitions (see
 * `PRESERVED_QUERY_ROOTS`) and shares its key with the Add Importer dialog.
 * While it loads, decoration falls back to the generic defaults.
 */
export function useImporterCatalog(): ImporterInfo[] | undefined {
  const { data } = useQuery<ImporterInfo[]>({
    queryKey: ['importers.listAvailable'],
    queryFn: () => api.importers.listAvailable(),
    staleTime: Infinity,
    gcTime: Infinity,
  });
  return data;
}
