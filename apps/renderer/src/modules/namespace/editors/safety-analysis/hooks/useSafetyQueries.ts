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
import type { SafetyRequirementRole } from '@riacore/app-contracts';
import { useQuery } from '@tanstack/react-query';
import { api } from '../../../../../api/riacore';
import { useWorkspaceQueryEnabled } from '../../../../../hooks/useWorkspaceQueryEnabled';

export function useMalfunctions(namespace: string) {
  const workspaceQueryEnabled = useWorkspaceQueryEnabled();

  return useQuery({
    queryKey: ['safety.malfunctions', namespace],
    queryFn: () => api.safety.getMalfunctions(namespace),
    enabled: workspaceQueryEnabled,
  });
}

export function useMalfunctionsForElement(targetNodeId: number | undefined) {
  const workspaceQueryEnabled = useWorkspaceQueryEnabled();

  return useQuery({
    queryKey: ['safety.malfunctionsForElement', targetNodeId],
    queryFn: () => api.safety.getMalfunctionsForElement(targetNodeId!),
    enabled: workspaceQueryEnabled && targetNodeId !== undefined,
  });
}

export function useMalfunction(nodeId: number | undefined) {
  const workspaceQueryEnabled = useWorkspaceQueryEnabled();

  return useQuery({
    queryKey: ['safety.malfunction', nodeId],
    queryFn: () => api.safety.getMalfunction(nodeId!),
    enabled: workspaceQueryEnabled && nodeId !== undefined,
  });
}

export function useRiskRating(fmNodeId: number | undefined) {
  const workspaceQueryEnabled = useWorkspaceQueryEnabled();

  return useQuery({
    queryKey: ['safety.riskRating', fmNodeId],
    queryFn: () => api.safety.getRiskRating(fmNodeId!),
    enabled: workspaceQueryEnabled && fmNodeId !== undefined,
  });
}

export function useAllSafetyTasks(namespace: string) {
  const workspaceQueryEnabled = useWorkspaceQueryEnabled();

  return useQuery({
    queryKey: ['safety.allSafetyTasks', namespace],
    queryFn: () => api.safety.getAllSafetyTasks(namespace),
    enabled: workspaceQueryEnabled,
  });
}

export function useSafetyTasks(fmNodeId: number | undefined) {
  const workspaceQueryEnabled = useWorkspaceQueryEnabled();

  return useQuery({
    queryKey: ['safety.safetyTasks', fmNodeId],
    queryFn: () => api.safety.getSafetyTasks(fmNodeId!),
    enabled: workspaceQueryEnabled && fmNodeId !== undefined,
  });
}

// SOTIF: functional insufficiencies linked to a malfunction.
export function useFunctionalInsufficiencies(fmNodeId: number | undefined) {
  const workspaceQueryEnabled = useWorkspaceQueryEnabled();

  return useQuery({
    queryKey: ['safety.functionalInsufficiencies', fmNodeId],
    queryFn: () => api.safety.getFunctionalInsufficiencies(fmNodeId!),
    enabled: workspaceQueryEnabled && fmNodeId !== undefined,
  });
}

// SOTIF: triggering conditions linked to a malfunction.
export function useTriggeringConditions(fmNodeId: number | undefined) {
  const workspaceQueryEnabled = useWorkspaceQueryEnabled();

  return useQuery({
    queryKey: ['safety.triggeringConditions', fmNodeId],
    queryFn: () => api.safety.getTriggeringConditions(fmNodeId!),
    enabled: workspaceQueryEnabled && fmNodeId !== undefined,
  });
}

// SOTIF: all functional insufficiencies in a namespace (for the "link existing" picker).
export function useAllFunctionalInsufficiencies(namespace: string, enabled = true) {
  const workspaceQueryEnabled = useWorkspaceQueryEnabled();

  return useQuery({
    queryKey: ['safety.allFunctionalInsufficiencies', namespace],
    queryFn: () => api.safety.getAllFunctionalInsufficiencies(namespace),
    enabled: workspaceQueryEnabled && enabled,
  });
}

// SOTIF: all triggering conditions in a namespace (for the "link existing" picker).
export function useAllTriggeringConditions(namespace: string, enabled = true) {
  const workspaceQueryEnabled = useWorkspaceQueryEnabled();

  return useQuery({
    queryKey: ['safety.allTriggeringConditions', namespace],
    queryFn: () => api.safety.getAllTriggeringConditions(namespace),
    enabled: workspaceQueryEnabled && enabled,
  });
}

// SOTIF: reverse 1-to-n — malfunctions that reference a functional insufficiency.
export function useMalfunctionsForFunctionalInsufficiency(fiNodeId: number | undefined) {
  const workspaceQueryEnabled = useWorkspaceQueryEnabled();

  return useQuery({
    queryKey: ['safety.malfunctionsForFunctionalInsufficiency', fiNodeId],
    queryFn: () => api.safety.getMalfunctionsForFunctionalInsufficiency(fiNodeId!),
    enabled: workspaceQueryEnabled && fiNodeId !== undefined,
  });
}

// SOTIF: reverse 1-to-n — malfunctions that reference a triggering condition.
export function useMalfunctionsForTriggeringCondition(tcNodeId: number | undefined) {
  const workspaceQueryEnabled = useWorkspaceQueryEnabled();

  return useQuery({
    queryKey: ['safety.malfunctionsForTriggeringCondition', tcNodeId],
    queryFn: () => api.safety.getMalfunctionsForTriggeringCondition(tcNodeId!),
    enabled: workspaceQueryEnabled && tcNodeId !== undefined,
  });
}

export function useMalfunctionForRiskRating(riskRatingNodeId: number | undefined) {
  const workspaceQueryEnabled = useWorkspaceQueryEnabled();

  return useQuery({
    queryKey: ['safety.malfunctionForRiskRating', riskRatingNodeId],
    queryFn: () => api.safety.getMalfunctionForRiskRating(riskRatingNodeId!),
    enabled: workspaceQueryEnabled && riskRatingNodeId !== undefined,
  });
}

export function useMalfunctionForReviewItem(reviewItemNodeId: number | undefined) {
  const workspaceQueryEnabled = useWorkspaceQueryEnabled();

  return useQuery({
    queryKey: ['safety.malfunctionForReviewItem', reviewItemNodeId],
    queryFn: () => api.safety.getMalfunctionForReviewItem(reviewItemNodeId!),
    enabled: workspaceQueryEnabled && reviewItemNodeId !== undefined,
  });
}

export function useRequirements(namespace: string) {
  const workspaceQueryEnabled = useWorkspaceQueryEnabled();

  return useQuery({
    queryKey: ['safety.requirements', namespace],
    queryFn: () => api.safety.getRequirements(namespace),
    enabled: workspaceQueryEnabled,
  });
}

export function useSafetyNotes(namespace: string) {
  const workspaceQueryEnabled = useWorkspaceQueryEnabled();

  return useQuery({
    queryKey: ['safety.safetyNotes', namespace],
    queryFn: () => api.safety.getSafetyNotes(namespace),
    enabled: workspaceQueryEnabled,
  });
}

export function useAllReviewItems(namespace: string) {
  const workspaceQueryEnabled = useWorkspaceQueryEnabled();

  return useQuery({
    queryKey: ['safety.allReviewItems', namespace],
    queryFn: () => api.safety.getAllReviewItems(namespace),
    enabled: workspaceQueryEnabled,
  });
}

export function useReviewItems(elementNodeId: number | undefined) {
  const workspaceQueryEnabled = useWorkspaceQueryEnabled();

  return useQuery({
    queryKey: ['safety.reviewItems', elementNodeId],
    queryFn: () => api.safety.getReviewItems(elementNodeId!),
    enabled: workspaceQueryEnabled && elementNodeId !== undefined,
  });
}

export function usePropagations(fmNodeId: number | undefined) {
  const workspaceQueryEnabled = useWorkspaceQueryEnabled();

  return useQuery({
    queryKey: ['safety.propagations', fmNodeId],
    queryFn: () => api.safety.getPropagations(fmNodeId!),
    enabled: workspaceQueryEnabled && fmNodeId !== undefined,
  });
}

export function usePropagationsForComponent(structuralNodeId: number | undefined, safetyNamespace?: string) {
  const workspaceQueryEnabled = useWorkspaceQueryEnabled();

  return useQuery({
    queryKey: ['safety.propagationsForComponent', structuralNodeId, safetyNamespace],
    queryFn: () => api.safety.getPropagationsForComponent(structuralNodeId!, safetyNamespace),
    enabled: workspaceQueryEnabled && structuralNodeId !== undefined,
  });
}

export function useRequirementsForFm(fmNodeId: number | undefined, role?: SafetyRequirementRole) {
  const workspaceQueryEnabled = useWorkspaceQueryEnabled();

  return useQuery({
    queryKey: ['safety.requirementsForFm', fmNodeId, ...(role ? [role] : [])],
    queryFn: () => role ? api.safety.getRequirementsForFm(fmNodeId!, role) : api.safety.getRequirementsForFm(fmNodeId!),
    enabled: workspaceQueryEnabled && fmNodeId !== undefined,
  });
}

export function useNotesForFm(fmNodeId: number | undefined) {
  const workspaceQueryEnabled = useWorkspaceQueryEnabled();

  return useQuery({
    queryKey: ['safety.notesForFm', fmNodeId],
    queryFn: () => api.safety.getNotesForFm(fmNodeId!),
    enabled: workspaceQueryEnabled && fmNodeId !== undefined,
  });
}

export function useNotesForElement(elementNodeId: number | undefined) {
  const workspaceQueryEnabled = useWorkspaceQueryEnabled();

  return useQuery({
    queryKey: ['safety.notesForElement', elementNodeId],
    queryFn: () => api.safety.getNotesForElement(elementNodeId!),
    enabled: workspaceQueryEnabled && elementNodeId !== undefined,
  });
}

export function useInstance(nodeId: number | undefined) {
  const workspaceQueryEnabled = useWorkspaceQueryEnabled();

  return useQuery({
    queryKey: ['safety.instance', nodeId],
    queryFn: () => api.safety.getInstance(nodeId!),
    enabled: workspaceQueryEnabled && nodeId !== undefined,
  });
}

export function useNoteParent(noteNodeId: number | undefined) {
  const workspaceQueryEnabled = useWorkspaceQueryEnabled();

  return useQuery({
    queryKey: ['safety.noteParent', noteNodeId],
    queryFn: () => api.safety.getNoteParent(noteNodeId!),
    enabled: workspaceQueryEnabled && noteNodeId !== undefined,
  });
}

export function useDirectRequirementsForFm(fmNodeId: number | undefined, role?: SafetyRequirementRole) {
  const workspaceQueryEnabled = useWorkspaceQueryEnabled();

  return useQuery({
    queryKey: ['safety.directRequirementsForFm', fmNodeId, ...(role ? [role] : [])],
    queryFn: () => role ? api.safety.getDirectRequirementsForFm(fmNodeId!, role) : api.safety.getDirectRequirementsForFm(fmNodeId!),
    enabled: workspaceQueryEnabled && fmNodeId !== undefined,
  });
}

export function useImportedRequirementSources(namespace: string, connectedSources: string[], enabled: boolean) {
  const workspaceQueryEnabled = useWorkspaceQueryEnabled();
  return useQuery({
    queryKey: ['safety.importedRequirementSources', namespace, connectedSources],
    queryFn: () => api.safety.listImportedRequirementSources(namespace),
    enabled: workspaceQueryEnabled && !!namespace && enabled,
  });
}

/** Rerun the picker search when the analysis gains or loses an input namespace. */
export function useSearchRequirementsAcrossNamespaces(
  query: string, namespace: string, connectedSources: string[], role?: SafetyRequirementRole,
) {
  const workspaceQueryEnabled = useWorkspaceQueryEnabled();

  return useQuery({
    queryKey: ['safety.requirementSearch', 'connectedRequirements', query, namespace, connectedSources, role],
    queryFn: () => api.safety.searchRequirementsAcrossNamespaces(query, namespace, role, 'connectedRequirements'),
    enabled: workspaceQueryEnabled && connectedSources.length > 0 && query.trim().length >= 2,
    staleTime: 30_000,
  });
}
