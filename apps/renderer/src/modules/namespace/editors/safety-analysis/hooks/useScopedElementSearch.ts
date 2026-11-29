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
import { useEffect, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { api } from '../../../../../api/riacore';
import { useNamespaceConnections } from '../../../../../hooks/useNamespaceConnections';
import { useWorkspaceState } from '../../../../../hooks/useWorkspaceState';

export function useScopedElementSearch(term: string, offset: number, analysisNamespace?: string, namespace?: string) {
  const workspace = useWorkspaceState();
  const { data: graph } = useNamespaceConnections();
  const inputs = analysisNamespace
    ? graph?.connections.filter(edge => edge.target === analysisNamespace).map(edge => edge.source).sort()
    : undefined;
  return useQuery({
    queryKey: ['namespaces.search', workspace.phase === 'db_open' ? workspace.workingDir : null, analysisNamespace, namespace, inputs, term, offset],
    queryFn: () => api.namespaces.search(term, offset, 50, { analysisNamespace, namespace }),
    enabled: workspace.phase === 'db_open' && Boolean(analysisNamespace || namespace) && term.length >= 2,
  });
}

export function useTreeElementSearch(analysisNamespace?: string, namespace?: string) {
  const [searchQuery, setSearchQuery] = useState('');
  const [term, setTerm] = useState('');
  useEffect(() => {
    const timer = setTimeout(() => setTerm(searchQuery), 300);
    return () => clearTimeout(timer);
  }, [searchQuery]);
  const search = useScopedElementSearch(term, 0, analysisNamespace, namespace);
  return {
    searchQuery, setSearchQuery,
    searchResults: term === searchQuery ? search.data?.results ?? [] : [],
    searchLoading: searchQuery.length >= 2 && (term !== searchQuery || search.isFetching),
  };
}
