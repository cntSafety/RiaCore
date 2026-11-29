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
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { api } from '../../../../../api/riacore';
import type { CreateMalfunctionParams, CreateRiskRatingParams } from '@riacore/app-contracts';
import type { CopiedMalfunctionData } from '../../../../../store/workspaceStore';
import { treeChildrenQueryKey } from './useTreeQueries';
import { requestCrossWindowInvalidation } from '../../../../../lib/cache-invalidation-subscriber';
import { beginOpTrace, type OpTrace } from '../../../../../lib/opTrace';
import { invalidateModelViewQueries } from '../../../../../hooks/useModelView';
import { usePolicyWarningNotice } from '../../../../../hooks/useCategoryLinkPolicy';

// ---------------------------------------------------------------------------
// Diagnostics helper: how many tree.children queries are currently cached for a
// namespace. The tree keeps its nodes in a local reducer and does NOT mount
// observers for loaded branches, so these queries are inactive and eligible for
// garbage collection. When the count is 0, a mutation's tree.children
// invalidation matches nothing and the tree-sync subscription never fires — the
// branch is not refreshed. Logging this count makes that failure mode visible
// in the lifecycle log.
// ---------------------------------------------------------------------------
function countTreeChildrenCached(
  qc: ReturnType<typeof useQueryClient>,
  workspaceKey: string | null,
  namespace: string,
): { cached: number; rootCached: boolean } {
  if (!workspaceKey) return { cached: 0, rootCached: false };
  let rootCached = false;
  const queries = qc.getQueryCache().findAll({
    predicate: (q) => {
      const key = q.queryKey;
      const match = Array.isArray(key)
        && key[0] === 'tree.children'
        && key[1] === workspaceKey
        && key[2] === namespace;
      if (match && (key as unknown[])[3] === undefined) rootCached = true;
      return match;
    },
  });
  return { cached: queries.length, rootCached };
}

// ---------------------------------------------------------------------------
// Helper: broadcast the derived propagation cache keys to OTHER windows.
//
// propagationGraph (aggregate BFS result) and the per-node safety.propagations*
// lists only exist in a window that is currently showing a propagation view.
// The automatic QueryCache-event broadcaster therefore never emits them from a
// window that isn't — so a malfunction edited in the spawn window (which shows
// no propagation view) would refresh the tree in the main window but leave its
// open propagation diagram stale. These explicit broadcasts close that gap.
// They do not invalidate locally — each mutation's onSuccess already invalidates
// the same keys in the originating window.
// ---------------------------------------------------------------------------
function broadcastPropagationInvalidations() {
  requestCrossWindowInvalidation(['propagationGraph']);
  requestCrossWindowInvalidation(['safety.propagations']);
  requestCrossWindowInvalidation(['safety.propagationsForComponent']);
}

// ---------------------------------------------------------------------------
// Helper: invalidate tree.children for a namespace root and optionally a
// specific structural parent (for cross-namespace reference nodes).
// Returns a Promise so callers can await it in onSuccess.
// ---------------------------------------------------------------------------
async function invalidateTreeChildren(
  qc: ReturnType<typeof useQueryClient>,
  workspaceKey: string | null,
  namespace: string,
  parentNodeId?: number,
) {
  if (!workspaceKey) return;
  await qc.invalidateQueries({ queryKey: treeChildrenQueryKey(workspaceKey, namespace, parentNodeId) });
}

// ---------------------------------------------------------------------------
// Helper: invalidate ALL tree.children keys for a single namespace, regardless
// of parentNodeId. Use this as a robust safety net when the exact structural
// parent of an affected node cannot be determined cheaply — the tree only
// re-fetches parents that are currently loaded, so the cost is bounded.
// ---------------------------------------------------------------------------
async function invalidateAllTreeChildrenForNamespace(
  qc: ReturnType<typeof useQueryClient>,
  workspaceKey: string | null,
  namespace: string,
) {
  if (!workspaceKey) return;
  await qc.invalidateQueries({
    predicate: (q) => {
      const key = q.queryKey;
      return Array.isArray(key)
        && key[0] === 'tree.children'
        && key[1] === workspaceKey
        && key[2] === namespace;
    },
  });
}

// ---------------------------------------------------------------------------
// Standardized helper: invalidate the tree for an element that may appear both
// (a) in its own authored namespace (as a node and/or under a parent element),
// and (b) as a cross-namespace reference child under a structural parent in an
// imported namespace (e.g. a malfunction's occurs_at port).
//
// This replaces the fragile pattern of reading occursAtTarget from the query
// cache (which silently no-ops on a cold cache). It is robust because:
//   1. It always invalidates ALL tree.children for the element's own namespace
//      (covers the namespace root AND any expanded parent element subtree).
//   2. If an explicit structural parent is known, it invalidates that namespace too (including parent expandability).
//   3. If the structural parent is NOT supplied, it resolves it on demand from
//      the malfunction record (never depending on cache warmth).
//
// `resolveOccursAtFor` is an optional node id; when provided and no explicit
// structuralParent is given, the malfunction's occurs_at target is fetched and
// invalidated. Pass it for malfunction create/update/delete.
// ---------------------------------------------------------------------------
async function invalidateElementInTree(
  qc: ReturnType<typeof useQueryClient>,
  workspaceKey: string | null,
  namespace: string,
  opts: {
    /** Explicit structural parent (imported namespace) if already known. */
    structuralParent?: { nodeId: number; namespace: string } | null;
    /** Malfunction node id whose occurs_at target should be resolved + invalidated. */
    resolveOccursAtFor?: number;
  } = {},
) {
  if (!workspaceKey) return;

  const tasks: Promise<void>[] = [
    // (1) Robust net: every loaded parent in the element's own namespace.
    invalidateAllTreeChildrenForNamespace(qc, workspaceKey, namespace),
    // Imported branches scoped to this analysis display its notes/tags as well
    // as malfunctions. Refresh their declaration and usage appearances together.
    qc.invalidateQueries({ predicate: q => {
      const key = q.queryKey;
      if (key[0] !== 'tree.children' || key[1] !== workspaceKey || key[2] === namespace) return false;
      const data = q.state.data as { references?: { sourceNamespace: string }[] } | undefined;
      return key[5] === namespace || !!data?.references?.some(ref => ref.sourceNamespace === namespace);
    } }),
  ];

  // (2) Explicit structural parent, if the caller already knows it.
  if (opts.structuralParent) {
    tasks.push(
      invalidateAllTreeChildrenForNamespace(qc, workspaceKey, opts.structuralParent.namespace),
    );
  } else if (opts.resolveOccursAtFor !== undefined) {
    // (3) Resolve occurs_at without depending on cache warmth.
    tasks.push(
      (async () => {
        let target =
          qc.getQueryData<import('@riacore/app-contracts').MalfunctionData>(
            ['safety.malfunction', opts.resolveOccursAtFor!],
          )?.occursAtTarget ?? null;
        if (!target) {
          try {
            const fm = await api.safety.getMalfunction(opts.resolveOccursAtFor!);
            target = fm.occursAtTarget ?? null;
          } catch {
            // Best effort — the namespace-wide net above still covers the
            // authored-side reference; a missing imported-side refresh will
            // self-heal on next expand.
          }
        }
        if (target) {
          await invalidateAllTreeChildrenForNamespace(qc, workspaceKey, target.namespace);
        }
      })(),
    );
  }

  // The model view draws the same "which element carries what" facts the tree
  // does — a malfunction shows up there as a warning marker and an ASIL colour
  // — so anything that refreshes the tree has to refresh it too. Doing it here
  // rather than at each call site is what keeps the two from drifting apart;
  // the drift is exactly how the view came to need several switches before a
  // new malfunction appeared (spec-view.md Phase 5.2).
  tasks.push(invalidateModelViewQueries(qc));
  // The window editing a malfunction may never have opened a relationship view.
  requestCrossWindowInvalidation(['safety.relationships']);

  await Promise.all(tasks);
}

// ── Malfunction mutations ──────────────────────────────────────────────────

export function useCreateMalfunction(
  namespace: string,
  workspaceKey: string | null = null,
  occursAtNamespace?: string,
  triggerAutoSave?: () => void,
) {
  const qc = useQueryClient();
  const notifyPolicy = usePolicyWarningNotice();
  return useMutation({
    onMutate: (params: CreateMalfunctionParams): { trace: OpTrace } => ({
      trace: beginOpTrace('malfunction.create', 'Malfunction create requested', {
        namespace,
        occursAtNodeId: params.occursAtNodeId,
        workspaceKeyPresent: !!workspaceKey,
      }),
    }),
    mutationFn: (params: CreateMalfunctionParams) => api.safety.createMalfunction(params),
    onError: (error, _params, ctx) => {
      ctx?.trace.fail(error);
    },
    onSuccess: async (_data, params, ctx) => {
      notifyPolicy(_data);
      ctx?.trace.backend('DB updated — malfunction created', {
        newNodeId: (_data as { node_id?: number } | undefined)?.node_id,
      });
      const invalidations: Promise<void>[] = [
        qc.invalidateQueries({ queryKey: ['safety.malfunctions', namespace] }),
        // Keep the table view (MalfunctionTableView) in sync — it uses
        // propagationsForComponent as its data source.
        qc.invalidateQueries({ queryKey: ['safety.propagationsForComponent'] }),
      ];
      if (params.occursAtNodeId !== undefined) {
        invalidations.push(
          qc.invalidateQueries({ queryKey: ['safety.malfunctionsForElement', params.occursAtNodeId] }),
        );
      }
      // Refresh the authored namespace (all loaded parents) and, when known, the
      // imported structural parent where the new malfunction appears as a
      // reference child.
      invalidations.push(
        invalidateElementInTree(qc, workspaceKey, namespace, {
          structuralParent:
            params.occursAtNodeId !== undefined && occursAtNamespace
              ? { nodeId: params.occursAtNodeId, namespace: occursAtNamespace }
              : null,
        }),
      );
      await Promise.all(invalidations);
      // Cross-window: a newly created malfunction should appear in propagation
      // views in other windows (e.g. scoped diagrams for its occurs_at element).
      broadcastPropagationInvalidations();
      const treeCache = countTreeChildrenCached(qc, workspaceKey, namespace);
      ctx?.trace.frontend('Tree refresh requested (invalidations dispatched)', treeCache);
      ctx?.trace.end();
      triggerAutoSave?.();
    },
  });
}

export function useUpdateMalfunction(namespace: string, workspaceKey: string | null = null, triggerAutoSave?: () => void) {
  const qc = useQueryClient();
  return useMutation({
    onMutate: ({ nodeId }: { nodeId: number; updates: Record<string, unknown> }): { trace: OpTrace } => ({
      trace: beginOpTrace('malfunction.update', 'Malfunction update requested', {
        nodeId,
        namespace,
        workspaceKeyPresent: !!workspaceKey,
      }),
    }),
    mutationFn: ({ nodeId, updates }: { nodeId: number; updates: Record<string, unknown> }) =>
      api.safety.updateMalfunction(nodeId, updates),
    onError: (error, _vars, ctx) => {
      // A failure here with "ConceptInstance with node_id N not found" means the
      // node is gone from the DB but was still selectable in the tree — i.e. a
      // stale tree node. This is the user-visible symptom of the delete/tree-sync
      // bug; logging it ties the error to the node id for post-mortem analysis.
      ctx?.trace.fail(error);
    },
    onSuccess: async (_data, { nodeId }, ctx) => {
      ctx?.trace.backend('DB updated — malfunction updated', { nodeId });
      await Promise.all([
        qc.invalidateQueries({ queryKey: ['safety.malfunctions', namespace] }),
        qc.invalidateQueries({ queryKey: ['safety.malfunction', nodeId] }),
        qc.invalidateQueries({ queryKey: ['propagationGraph'] }),
        qc.invalidateQueries({ queryKey: ['safety.propagationsForComponent'] }),
        // Per-node propagation lists feed the propagation graph (usePropagationGraph
        // rebuilds neighbour names from ['safety.propagations', id]). The renamed
        // malfunction appears in its own list AND in every neighbour's list, so a
        // broad prefix invalidation is required — otherwise the graph refetches but
        // reads stale names from these un-invalidated per-node caches.
        qc.invalidateQueries({ queryKey: ['safety.propagations'] }),
        // Robustly refresh the authored namespace AND the imported-namespace
        // reference node under the malfunction's occurs_at port. The occurs_at
        // target is resolved on demand, so the reference title never goes stale
        // due to a cold cache.
        invalidateElementInTree(qc, workspaceKey, namespace, { resolveOccursAtFor: nodeId }),
      ]);
      // Cross-window: refresh propagation views in other windows (e.g. the main
      // window) when the rename/edit happened in a window with no propagation
      // view of its own. See broadcastPropagationInvalidations.
      broadcastPropagationInvalidations();
      const treeCache = countTreeChildrenCached(qc, workspaceKey, namespace);
      ctx?.trace.frontend('Tree refresh requested (invalidations dispatched)', treeCache);
      ctx?.trace.end();
      triggerAutoSave?.();
    },
  });
}

export function useDeleteMalfunction(namespace: string, workspaceKey: string | null = null, triggerAutoSave?: () => void) {
  const qc = useQueryClient();
  return useMutation({
    onMutate: (nodeId: number): { trace: OpTrace } => ({
      trace: beginOpTrace('malfunction.delete', 'Malfunction delete requested', {
        nodeId,
        namespace,
        workspaceKeyPresent: !!workspaceKey,
      }),
    }),
    // Resolve the occurs_at target BEFORE deleting — afterwards the malfunction
    // record is gone and can no longer be fetched. Prefer the cache, fall back
    // to a live read so the result never depends on cache warmth.
    mutationFn: async (nodeId: number) => {
      let structuralParent: { nodeId: number; namespace: string } | null = null;
      let target =
        qc.getQueryData<import('@riacore/app-contracts').MalfunctionData>(
          ['safety.malfunction', nodeId],
        )?.occursAtTarget ?? null;
      if (!target) {
        try {
          const fm = await api.safety.getMalfunction(nodeId);
          target = fm.occursAtTarget ?? null;
        } catch {
          // ignore — namespace-wide net below still covers the authored side
        }
      }
      if (target) structuralParent = { nodeId: target.node_id, namespace: target.namespace };

      await api.safety.deleteMalfunction(nodeId);
      return { nodeId, structuralParent };
    },
    onError: (error, _nodeId, ctx) => {
      ctx?.trace.fail(error);
    },
    onSuccess: async ({ nodeId, structuralParent }, _vars, ctx) => {
      ctx?.trace.backend('DB updated — malfunction deleted', { nodeId, structuralParent });
      await Promise.all([
        qc.invalidateQueries({ queryKey: ['safety.malfunctions', namespace] }),
        qc.invalidateQueries({ queryKey: ['safety.malfunction', nodeId] }),
        // Keep the table view (MalfunctionTableView) in sync — it uses
        // propagationsForComponent as its data source.
        qc.invalidateQueries({ queryKey: ['safety.propagationsForComponent'] }),
        // Robustly remove the node from the authored namespace AND its reference
        // node under the imported occurs_at port (captured before deletion).
        invalidateElementInTree(qc, workspaceKey, namespace, { structuralParent }),
      ]);
      // Cross-window: a deleted malfunction must disappear from propagation
      // views in other windows too.
      broadcastPropagationInvalidations();
      const treeCache = countTreeChildrenCached(qc, workspaceKey, namespace);
      ctx?.trace.frontend('Tree refresh requested (invalidations dispatched)', treeCache);
      triggerAutoSave?.();

      // Verify against the authoritative source whether the node is still served
      // as a child of the namespace root. If it is, the tree will keep showing
      // it — the stale-node symptom. Logging this distinguishes a backend delete
      // failure from a frontend tree-sync miss.
      if (workspaceKey) {
        try {
          const root = await api.namespaces.getChildren(namespace, undefined, 0, 200);
          const stillPresent = root.children.some((c) => c.node_id === nodeId);
          ctx?.trace.step('verify', stillPresent
            ? 'Node still present in namespace root after delete'
            : 'Node absent from namespace root (delete confirmed)', {
            nodeId,
            stillPresentInRootChildren: stillPresent,
            rootChildCount: root.children.length,
            rootHasMore: root.hasMore,
          });
        } catch (err) {
          ctx?.trace.step('verify', 'Verification fetch failed', { nodeId, error: String(err) });
        }
      }
      ctx?.trace.end();
    },
  });
}

// ── Risk Rating mutations ───────────────────────────────────────────────────
// Risk ratings are not tree nodes — no tree.children invalidation needed.

export function useCreateRiskRating(triggerAutoSave?: () => void) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (params: CreateRiskRatingParams) => api.safety.createRiskRating(params),
    onSuccess: async (_data, params) => {
      await Promise.all([
        qc.invalidateQueries({ queryKey: ['safety.riskRating', params.failureModeNodeId] }),
        qc.invalidateQueries({ queryKey: ['safety.malfunction', params.failureModeNodeId] }),
      ]);
      triggerAutoSave?.();
    },
  });
}

export function useUpdateRiskRating(fmNodeId: number | undefined, triggerAutoSave?: () => void) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ nodeId, updates, resetAxes }: import('@riacore/app-contracts').SafetyPayload<'safety.updateRiskRating'>) =>
      api.safety.updateRiskRating(nodeId, updates, resetAxes),
    onSuccess: async () => {
      if (fmNodeId !== undefined) {
        await Promise.all([
          qc.invalidateQueries({ queryKey: ['safety.riskRating', fmNodeId] }),
          qc.invalidateQueries({ queryKey: ['safety.malfunction', fmNodeId] }),
        ]);
      }
      triggerAutoSave?.();
    },
  });
}

export function useDeleteRiskRating(fmNodeId: number | undefined, triggerAutoSave?: () => void) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (nodeId: number) => api.safety.deleteRiskRating(nodeId),
    onSuccess: async () => {
      if (fmNodeId !== undefined) {
        await Promise.all([
          qc.invalidateQueries({ queryKey: ['safety.riskRating', fmNodeId] }),
          qc.invalidateQueries({ queryKey: ['safety.malfunction', fmNodeId] }),
        ]);
      }
      triggerAutoSave?.();
    },
  });
}

/** Tree-level delete for risk_rating nodes. Invalidates tree.children so the
 *  node disappears from the namespace tree. The fmNodeId-scoped invalidations
 *  (safety.riskRating, safety.malfunction) are not needed here because the
 *  malfunction editor re-fetches on selection, not on tree change. */
export function useDeleteRiskRatingFromTree(namespace: string, workspaceKey: string | null = null, triggerAutoSave?: () => void) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (nodeId: number) => api.safety.deleteRiskRating(nodeId),
    onSuccess: async () => {
      await Promise.all([
        invalidateElementInTree(qc, workspaceKey, namespace),
      ]);
      triggerAutoSave?.();
    },
  });
}

// ── Safety Task mutations ───────────────────────────────────────────────────

export function useCreateSafetyTask(namespace: string, workspaceKey: string | null = null, triggerAutoSave?: () => void) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (params: { failureModeNodeId: number; name: string; description: string; status: string; type: string }) =>
      api.safety.createSafetyTask(namespace, params.name, params.description, params.status, params.type)
        .then(async (created) => {
          await api.safety.linkSafetyTaskToFm(params.failureModeNodeId, created.node_id);
          return created;
        }),
    onSuccess: async (_data, params) => {
      await Promise.all([
        qc.invalidateQueries({ queryKey: ['safety.safetyTasks', params.failureModeNodeId] }),
        qc.invalidateQueries({ queryKey: ['safety.allSafetyTasks', namespace] }),
        // Covers a flat authored namespace (task at root) AND a structured one
        // (task nested under the expanded malfunction).
        invalidateElementInTree(qc, workspaceKey, namespace),
      ]);
      triggerAutoSave?.();
    },
  });
}

export function useLinkSafetyTaskToFm(namespace: string, triggerAutoSave?: () => void) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ failureModeNodeId, safetyTaskNodeId }: { failureModeNodeId: number; safetyTaskNodeId: number }) =>
      api.safety.linkSafetyTaskToFm(failureModeNodeId, safetyTaskNodeId),
    onSuccess: async (_data, { failureModeNodeId }) => {
      await Promise.all([
        qc.invalidateQueries({ queryKey: ['safety.safetyTasks', failureModeNodeId] }),
        qc.invalidateQueries({ queryKey: ['safety.allSafetyTasks', namespace] }),
      ]);
      triggerAutoSave?.();
    },
  });
}

export function useUnlinkSafetyTaskFromFm(namespace: string, triggerAutoSave?: () => void) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ failureModeNodeId, safetyTaskNodeId }: { failureModeNodeId: number; safetyTaskNodeId: number }) =>
      api.safety.unlinkSafetyTaskFromFm(failureModeNodeId, safetyTaskNodeId),
    onSuccess: async (_data, { failureModeNodeId }) => {
      await Promise.all([
        qc.invalidateQueries({ queryKey: ['safety.safetyTasks', failureModeNodeId] }),
        qc.invalidateQueries({ queryKey: ['safety.allSafetyTasks', namespace] }),
      ]);
      triggerAutoSave?.();
    },
  });
}

export function useUpdateSafetyTask(namespace: string, workspaceKey: string | null = null, triggerAutoSave?: () => void) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ nodeId, updates }: { nodeId: number; updates: Record<string, unknown>; fmNodeId?: number }) =>
      api.safety.updateSafetyTask(nodeId, updates),
    onSuccess: async (_data, { fmNodeId }) => {
      await Promise.all([
        fmNodeId !== undefined
          ? qc.invalidateQueries({ queryKey: ['safety.safetyTasks', fmNodeId] })
          : Promise.resolve(),
        qc.invalidateQueries({ queryKey: ['safety.allSafetyTasks', namespace] }),
        invalidateElementInTree(qc, workspaceKey, namespace),
      ]);
      triggerAutoSave?.();
    },
  });
}

// spec: safety-task-risk-rating-delete §3.1 — no changes needed here.
// When called with { nodeId } (no fmNodeId) from NamespaceTreePanel the
// fmNodeId-conditional safety.safetyTasks invalidation is intentionally
// skipped; safety.allSafetyTasks and tree.children are always invalidated.
// Requirements: 3.3, 3.4, 4.3, 4.4
export function useDeleteSafetyTask(namespace: string, workspaceKey: string | null = null, triggerAutoSave?: () => void) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ nodeId }: { nodeId: number; fmNodeId?: number }) =>
      api.safety.deleteSafetyTask(nodeId),
    onSuccess: async (_data, { fmNodeId }) => {
      await Promise.all([
        fmNodeId !== undefined
          ? qc.invalidateQueries({ queryKey: ['safety.safetyTasks'] })
          : Promise.resolve(),
        qc.invalidateQueries({ queryKey: ['safety.allSafetyTasks', namespace] }),
        invalidateElementInTree(qc, workspaceKey, namespace),
      ]);
      triggerAutoSave?.();
    },
  });
}

// ── SOTIF: Functional Insufficiency mutations ───────────────────────────────

// Shared invalidation for a functional-insufficiency change affecting one fm.
async function invalidateFi(
  qc: ReturnType<typeof useQueryClient>,
  workspaceKey: string | null,
  namespace: string,
  fmNodeId?: number,
) {
  await Promise.all([
    fmNodeId !== undefined
      ? qc.invalidateQueries({ queryKey: ['safety.functionalInsufficiencies', fmNodeId] })
      : Promise.resolve(),
    qc.invalidateQueries({ queryKey: ['safety.allFunctionalInsufficiencies', namespace] }),
    // Reverse 1-to-n mapping may change for any FI node.
    qc.invalidateQueries({ queryKey: ['safety.malfunctionsForFunctionalInsufficiency'] }),
    invalidateElementInTree(qc, workspaceKey, namespace),
  ]);
}

/**
 * Add a functional insufficiency to a malfunction with 1-to-n reuse: if a node
 * with the same name already exists in the namespace, link it; otherwise create
 * a new shared node and link it. This makes "Heavy rain"-style entries a single
 * shared node referenced by many malfunctions.
 */
export function useAddFunctionalInsufficiency(namespace: string, workspaceKey: string | null = null, triggerAutoSave?: () => void) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: async (params: { failureModeNodeId: number; name: string; description?: string; source?: string }) => {
      const existing = (await api.safety.getAllFunctionalInsufficiencies(namespace))
        .find((x) => String(x.attributes?.has_name ?? '').trim().toLowerCase() === params.name.trim().toLowerCase());
      const nodeId = existing
        ? existing.node_id
        : (await api.safety.createFunctionalInsufficiency(namespace, params.name, params.description, params.source)).node_id;
      await api.safety.linkFunctionalInsufficiencyToFm(params.failureModeNodeId, nodeId);
      return { node_id: nodeId, reused: Boolean(existing) };
    },
    onSuccess: async (_data, params) => {
      await invalidateFi(qc, workspaceKey, namespace, params.failureModeNodeId);
      triggerAutoSave?.();
    },
  });
}

/** Link an existing (shared) functional insufficiency to another malfunction. */
export function useLinkFunctionalInsufficiencyToFm(namespace: string, workspaceKey: string | null = null, triggerAutoSave?: () => void) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ failureModeNodeId, functionalInsufficiencyNodeId }: { failureModeNodeId: number; functionalInsufficiencyNodeId: number }) =>
      api.safety.linkFunctionalInsufficiencyToFm(failureModeNodeId, functionalInsufficiencyNodeId),
    onSuccess: async (_data, { failureModeNodeId }) => {
      await invalidateFi(qc, workspaceKey, namespace, failureModeNodeId);
      triggerAutoSave?.();
    },
  });
}

/** Unlink a functional insufficiency from ONE malfunction (the shared node is kept). */
export function useUnlinkFunctionalInsufficiencyFromFm(namespace: string, workspaceKey: string | null = null, triggerAutoSave?: () => void) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ failureModeNodeId, functionalInsufficiencyNodeId }: { failureModeNodeId: number; functionalInsufficiencyNodeId: number }) =>
      api.safety.unlinkFunctionalInsufficiencyFromFm(failureModeNodeId, functionalInsufficiencyNodeId),
    onSuccess: async (_data, { failureModeNodeId }) => {
      await invalidateFi(qc, workspaceKey, namespace, failureModeNodeId);
      triggerAutoSave?.();
    },
  });
}

export function useUpdateFunctionalInsufficiency(namespace: string, workspaceKey: string | null = null, triggerAutoSave?: () => void) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ nodeId, updates }: { nodeId: number; updates: Record<string, unknown>; fmNodeId?: number }) =>
      api.safety.updateFunctionalInsufficiency(nodeId, updates),
    onSuccess: async (_data, { fmNodeId }) => {
      await invalidateFi(qc, workspaceKey, namespace, fmNodeId);
      triggerAutoSave?.();
    },
  });
}

/** Delete the shared functional-insufficiency node entirely (removes it from every malfunction). */
export function useDeleteFunctionalInsufficiency(namespace: string, workspaceKey: string | null = null, triggerAutoSave?: () => void) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ nodeId }: { nodeId: number; fmNodeId?: number }) =>
      api.safety.deleteFunctionalInsufficiency(nodeId),
    onSuccess: async (_data, { fmNodeId }) => {
      await invalidateFi(qc, workspaceKey, namespace, fmNodeId);
      triggerAutoSave?.();
    },
  });
}

// ── SOTIF: Triggering Condition mutations ───────────────────────────────────

async function invalidateTc(
  qc: ReturnType<typeof useQueryClient>,
  workspaceKey: string | null,
  namespace: string,
  fmNodeId?: number,
) {
  await Promise.all([
    fmNodeId !== undefined
      ? qc.invalidateQueries({ queryKey: ['safety.triggeringConditions', fmNodeId] })
      : Promise.resolve(),
    qc.invalidateQueries({ queryKey: ['safety.allTriggeringConditions', namespace] }),
    qc.invalidateQueries({ queryKey: ['safety.malfunctionsForTriggeringCondition'] }),
    invalidateElementInTree(qc, workspaceKey, namespace),
  ]);
}

/** Add a triggering condition to a malfunction with 1-to-n reuse (see useAddFunctionalInsufficiency). */
export function useAddTriggeringCondition(namespace: string, workspaceKey: string | null = null, triggerAutoSave?: () => void) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: async (params: { failureModeNodeId: number; name: string; description?: string; source?: string }) => {
      const existing = (await api.safety.getAllTriggeringConditions(namespace))
        .find((x) => String(x.attributes?.has_name ?? '').trim().toLowerCase() === params.name.trim().toLowerCase());
      const nodeId = existing
        ? existing.node_id
        : (await api.safety.createTriggeringCondition(namespace, params.name, params.description, params.source)).node_id;
      await api.safety.linkTriggeringConditionToFm(params.failureModeNodeId, nodeId);
      return { node_id: nodeId, reused: Boolean(existing) };
    },
    onSuccess: async (_data, params) => {
      await invalidateTc(qc, workspaceKey, namespace, params.failureModeNodeId);
      triggerAutoSave?.();
    },
  });
}

export function useLinkTriggeringConditionToFm(namespace: string, workspaceKey: string | null = null, triggerAutoSave?: () => void) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ failureModeNodeId, triggeringConditionNodeId }: { failureModeNodeId: number; triggeringConditionNodeId: number }) =>
      api.safety.linkTriggeringConditionToFm(failureModeNodeId, triggeringConditionNodeId),
    onSuccess: async (_data, { failureModeNodeId }) => {
      await invalidateTc(qc, workspaceKey, namespace, failureModeNodeId);
      triggerAutoSave?.();
    },
  });
}

export function useUnlinkTriggeringConditionFromFm(namespace: string, workspaceKey: string | null = null, triggerAutoSave?: () => void) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ failureModeNodeId, triggeringConditionNodeId }: { failureModeNodeId: number; triggeringConditionNodeId: number }) =>
      api.safety.unlinkTriggeringConditionFromFm(failureModeNodeId, triggeringConditionNodeId),
    onSuccess: async (_data, { failureModeNodeId }) => {
      await invalidateTc(qc, workspaceKey, namespace, failureModeNodeId);
      triggerAutoSave?.();
    },
  });
}

export function useUpdateTriggeringCondition(namespace: string, workspaceKey: string | null = null, triggerAutoSave?: () => void) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ nodeId, updates }: { nodeId: number; updates: Record<string, unknown>; fmNodeId?: number }) =>
      api.safety.updateTriggeringCondition(nodeId, updates),
    onSuccess: async (_data, { fmNodeId }) => {
      await invalidateTc(qc, workspaceKey, namespace, fmNodeId);
      triggerAutoSave?.();
    },
  });
}

export function useDeleteTriggeringCondition(namespace: string, workspaceKey: string | null = null, triggerAutoSave?: () => void) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ nodeId }: { nodeId: number; fmNodeId?: number }) =>
      api.safety.deleteTriggeringCondition(nodeId),
    onSuccess: async (_data, { fmNodeId }) => {
      await invalidateTc(qc, workspaceKey, namespace, fmNodeId);
      triggerAutoSave?.();
    },
  });
}

// ── Requirement mutations ───────────────────────────────────────────────────

export function useCreateRequirement(namespace: string, workspaceKey: string | null = null, triggerAutoSave?: () => void) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (params: { name: string; reqId: string; reqText: string; asil?: string; linkedToUrl?: string; fmNodeId?: number; linkRole?: SafetyRequirementRole }) =>
      api.safety.createRequirement(namespace, params.name, params.reqId, params.reqText, params.asil, params.linkedToUrl,
        params.fmNodeId !== undefined && params.linkRole ? { failureModeNodeId: params.fmNodeId, role: params.linkRole } : undefined),
    onSuccess: async (_data, { fmNodeId, linkRole }) => {
      await Promise.all([
        qc.invalidateQueries({ queryKey: ['safety.requirements', namespace] }),
        fmNodeId !== undefined
          ? linkRole
            ? invalidateRequirementLinks(qc, fmNodeId, 'safety.requirementsForFm', undefined, linkRole === 'riskReduction')
            : qc.invalidateQueries({ queryKey: ['safety.requirementsForFm', fmNodeId] })
          : Promise.resolve(),
        invalidateElementInTree(qc, workspaceKey, namespace),
      ]);
      triggerAutoSave?.();
    },
  });
}

export function useUpdateRequirement(namespace: string, workspaceKey: string | null = null, triggerAutoSave?: () => void) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ nodeId, updates }: { nodeId: number; updates: Record<string, unknown>; fmNodeId?: number }) =>
      api.safety.updateRequirement(nodeId, updates),
    onSuccess: async (_data, { fmNodeId }) => {
      await Promise.all([
        qc.invalidateQueries({ queryKey: ['safety.requirements', namespace] }),
        fmNodeId !== undefined
          ? qc.invalidateQueries({ queryKey: ['safety.requirementsForFm', fmNodeId] })
          : Promise.resolve(),
        invalidateElementInTree(qc, workspaceKey, namespace),
      ]);
      triggerAutoSave?.();
    },
  });
}

export function useDeleteRequirement(namespace: string, workspaceKey: string | null = null, triggerAutoSave?: () => void) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (nodeId: number) => api.safety.deleteRequirement(nodeId),
    onSuccess: async () => {
      await Promise.all([
        qc.invalidateQueries({ queryKey: ['safety.requirements', namespace] }),
        qc.invalidateQueries({ queryKey: ['safety.requirementsForFm'] }),
        qc.invalidateQueries({ queryKey: ['requirements.details'] }),
        invalidateElementInTree(qc, workspaceKey, namespace),
      ]);
      triggerAutoSave?.();
    },
  });
}

// ── Safety Note mutations ───────────────────────────────────────────────────

export function useCreateSafetyNote(namespace: string, workspaceKey: string | null = null, triggerAutoSave?: () => void) {
  const qc = useQueryClient();
  const notifyPolicy = usePolicyWarningNotice();
  return useMutation({
    mutationFn: (params: { noteText: string; targetNodeId: number }) =>
      api.safety.createSafetyNote(namespace, params.noteText, params.targetNodeId),
    onSuccess: async (data) => {
      notifyPolicy(data);
      await Promise.all([
        qc.invalidateQueries({ queryKey: ['safety.safetyNotes', namespace] }),
        invalidateElementInTree(qc, workspaceKey, namespace),
      ]);
      triggerAutoSave?.();
    },
  });
}

export function useUpdateSafetyNote(namespace: string, workspaceKey: string | null = null, triggerAutoSave?: () => void) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ nodeId, updates }: { nodeId: number; updates: Record<string, unknown> }) =>
      api.safety.updateSafetyNote(nodeId, updates),
    onSuccess: async () => {
      await Promise.all([
        qc.invalidateQueries({ queryKey: ['safety.safetyNotes', namespace] }),
        qc.invalidateQueries({ predicate: (q) => (q.queryKey[0] as string)?.startsWith('safety.notesFor') }),
        invalidateElementInTree(qc, workspaceKey, namespace),
      ]);
      triggerAutoSave?.();
    },
  });
}

export function useDeleteSafetyNote(namespace: string, workspaceKey: string | null = null, triggerAutoSave?: () => void, onDeleted?: (nodeId: number) => void) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ nodeId }: { nodeId: number; parentNodeId?: number; parentNamespace?: string }) => api.safety.deleteSafetyNote(nodeId),
    onMutate: async ({ nodeId, parentNodeId, parentNamespace }) => {
      // A note deleted from its authored root has no structural parent in the
      // tree. Resolve the has_notes host before deletion removes that link.
      const parent = parentNodeId !== undefined && parentNamespace
        ? { node_id: parentNodeId, namespace: parentNamespace }
        : qc.getQueryData<import('@riacore/app-contracts').ConceptInstanceData | null>(['safety.noteParent', nodeId])
          ?? await api.safety.getNoteParent(nodeId);
      return { parent };
    },
    onSuccess: async (_data, { nodeId }, context) => {
      const parent = context?.parent;
      // Clear selection before invalidations can refetch Details for the note
      // that the backend just deleted. Also cancel/remove reads and expanded
      // branches of that note, while retaining the surviving parent's caches.
      onDeleted?.(nodeId);
      const deletedNoteReads = (query: { queryKey: readonly unknown[] }) => {
        const key = query.queryKey;
        if (key[0] === 'safety.relationships') return key[1] === workspaceKey && key[2] === nodeId;
        if (key[0] === 'tree.children') return key[1] === workspaceKey && key[3] === nodeId;
        return ['safety.instance', 'safety.noteParent', 'safety.notesForElement', 'safety.notesForFm'].includes(String(key[0])) && key[1] === nodeId;
      };
      await qc.cancelQueries({ predicate: deletedNoteReads });
      qc.removeQueries({ predicate: deletedNoteReads });
      await Promise.all([
        qc.invalidateQueries({ queryKey: ['safety.safetyNotes', namespace] }),
        qc.invalidateQueries({ predicate: (q) => (q.queryKey[0] as string)?.startsWith('safety.notesFor') }),
        // Authored namespace net (covers the note as a flat-root node AND as a
        // reference child under its parent malfunction) + the parent element's
        // key when it lives in a different (imported) namespace.
        invalidateElementInTree(qc, workspaceKey, namespace, {
          structuralParent:
            parent && parent.namespace !== namespace
              ? { nodeId: parent.node_id, namespace: parent.namespace }
              : null,
        }),
      ]);
      triggerAutoSave?.();
    },
  });
}

// ── Tag tree-level delete mutation ──────────────────────────────────────────
// Deletes a tag node from the authored namespace and invalidates all tag-related
// query keys so the tree, tag lists, and element tag panels stay in sync.

export function useDeleteTag(namespace: string, workspaceKey: string | null = null, triggerAutoSave?: () => void) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ nodeId }: { nodeId: number; parentNodeId?: number; parentNamespace?: string }) => api.safety.deleteTag(nodeId),
    onSuccess: async (_data, { parentNodeId, parentNamespace }) => {
      await Promise.all([
        qc.invalidateQueries({ queryKey: ['tags'] }),
        qc.invalidateQueries({ queryKey: ['tagsForElement'] }),
        qc.invalidateQueries({ queryKey: ['tagsForImportedElement'] }),
        qc.invalidateQueries({ queryKey: ['tagsOverview.elements'] }),
        // Authored namespace net (tag as flat-root node AND as reference child of
        // any linked element) + the parent element's key when cross-namespace.
        invalidateElementInTree(qc, workspaceKey, namespace, {
          structuralParent:
            parentNodeId !== undefined && parentNamespace && parentNamespace !== namespace
              ? { nodeId: parentNodeId, namespace: parentNamespace }
              : null,
        }),
      ]);
      triggerAutoSave?.();
    },
  });
}

// ── Review Item mutations ───────────────────────────────────────────────────

export function useCreateReviewItem(namespace: string, workspaceKey: string | null = null, triggerAutoSave?: () => void) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (params: { reviewerComment: string; reviewedElementId: number; name?: string }) =>
      api.safety.createReviewItem(namespace, params.reviewerComment, params.reviewedElementId, params.name),
    onSuccess: async (_data, params) => {
      await Promise.all([
        qc.invalidateQueries({ queryKey: ['safety.reviewItems', params.reviewedElementId] }),
        qc.invalidateQueries({ queryKey: ['safety.allReviewItems', namespace] }),
        invalidateElementInTree(qc, workspaceKey, namespace),
      ]);
      triggerAutoSave?.();
    },
  });
}

export function useUpdateReviewItem(namespace: string, workspaceKey: string | null = null, triggerAutoSave?: () => void) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ nodeId, updates }: { nodeId: number; updates: Record<string, unknown>; reviewedElementId?: number }) =>
      api.safety.updateReviewItem(nodeId, updates),
    onSuccess: async (_data, { reviewedElementId }) => {
      await Promise.all([
        reviewedElementId !== undefined
          ? qc.invalidateQueries({ queryKey: ['safety.reviewItems', reviewedElementId] })
          : Promise.resolve(),
        qc.invalidateQueries({ queryKey: ['safety.allReviewItems', namespace] }),
        invalidateElementInTree(qc, workspaceKey, namespace),
      ]);
      triggerAutoSave?.();
    },
  });
}

export function useDeleteReviewItem(namespace: string, workspaceKey: string | null = null, triggerAutoSave?: () => void) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ nodeId }: { nodeId: number; reviewedElementId?: number }) =>
      api.safety.deleteReviewItem(nodeId),
    onSuccess: async (_data, { reviewedElementId }) => {
      await Promise.all([
        reviewedElementId !== undefined
          ? qc.invalidateQueries({ queryKey: ['safety.reviewItems', reviewedElementId] })
          : Promise.resolve(),
        qc.invalidateQueries({ queryKey: ['safety.allReviewItems', namespace] }),
        invalidateElementInTree(qc, workspaceKey, namespace),
      ]);
      triggerAutoSave?.();
    },
  });
}

// ── Occurs-at mutations ─────────────────────────────────────────────────────

export function useOccursAtMutation(
  namespace: string,
  workspaceKey: string | null = null,
  hostNamespace?: string,
  triggerAutoSave?: () => void,
) {
  const qc = useQueryClient();

  const invalidate = async (fmNodeId: number, targetNodeId?: number, targetNs?: string) => {
    const promises: Promise<void>[] = [
      qc.invalidateQueries({ queryKey: ['safety.malfunction', fmNodeId] }),
      qc.invalidateQueries({ queryKey: ['safety.malfunctions', namespace] }),
      // Always refresh the authored namespace tree (the malfunction node itself).
      invalidateAllTreeChildrenForNamespace(qc, workspaceKey, namespace),
    ];
    if (targetNodeId !== undefined) {
      promises.push(qc.invalidateQueries({ queryKey: ['safety.malfunctionsForElement', targetNodeId] }));
      // Refresh the imported structural parent where the reference node appears
      // (or disappears). Prefer an explicit target namespace; fall back to the
      // configured hostNamespace.
      const ns = targetNs ?? hostNamespace;
      if (ns) promises.push(invalidateTreeChildren(qc, workspaceKey, ns, targetNodeId));
    }
    // Moving a malfunction from one element to another changes the marker on
    // *both*. This path does not go through `invalidateElementInTree`, so it
    // states the model-view refresh itself.
    promises.push(invalidateModelViewQueries(qc));
    requestCrossWindowInvalidation(['safety.relationships']);
    await Promise.all(promises);
  };

  const notifyPolicy = usePolicyWarningNotice();
  const attach = useMutation({
    mutationFn: ({ fmNodeId, targetNodeId }: { fmNodeId: number; targetNodeId: number }) =>
      api.safety.attachOccursAt(fmNodeId, targetNodeId),
    onSuccess: async (_data, { fmNodeId, targetNodeId }) => {
      notifyPolicy(_data);
      await invalidate(fmNodeId, targetNodeId);
      triggerAutoSave?.();
    },
  });

  const detach = useMutation({
    mutationFn: ({ fmNodeId, targetNodeId }: { fmNodeId: number; targetNodeId: number }) =>
      api.safety.detachOccursAt(fmNodeId, targetNodeId),
    onSuccess: async (_data, { fmNodeId, targetNodeId }) => {
      await invalidate(fmNodeId, targetNodeId);
      triggerAutoSave?.();
    },
  });

  const move = useMutation({
    mutationFn: ({ fmNodeId, oldTargetNodeId, newTargetNodeId }: { fmNodeId: number; oldTargetNodeId: number; newTargetNodeId: number }) =>
      api.safety.moveOccursAt(fmNodeId, oldTargetNodeId, newTargetNodeId),
    onSuccess: async (_data, { fmNodeId, oldTargetNodeId, newTargetNodeId }) => {
      await Promise.all([
        invalidate(fmNodeId, oldTargetNodeId),
        qc.invalidateQueries({ queryKey: ['safety.malfunctionsForElement', newTargetNodeId] }),
        hostNamespace ? invalidateTreeChildren(qc, workspaceKey, hostNamespace, newTargetNodeId) : Promise.resolve(),
      ]);
      triggerAutoSave?.();
    },
  });

  return { attach, detach, move };
}

// ── Propagation mutations ───────────────────────────────────────────────────

export function usePropagationMutation(namespace: string, triggerAutoSave?: () => void) {
  const qc = useQueryClient();

  const invalidate = async (fmNodeId: number) => {
    await Promise.all([
      qc.invalidateQueries({ queryKey: ['safety.propagations', fmNodeId] }),
      qc.invalidateQueries({ queryKey: ['safety.malfunction', fmNodeId] }),
      // Refresh the propagation diagram (PropagationCanvas / usePropagationGraph).
      // The graph is a composite query keyed ['propagationGraph', entryNodeId, ...]
      // that fetches ['safety.propagations', id] children internally via fetchQuery.
      // Invalidating those children does NOT re-run the composite — only invalidating
      // ['propagationGraph'] itself makes the mounted diagram refetch. Without this,
      // an edge added/removed via the tree context menu leaves the open diagram stale.
      qc.invalidateQueries({ queryKey: ['propagationGraph'] }),
      // Keep the table view (MalfunctionTableView) in sync — propagation edge
      // changes affect the propagation badge count for each row.
      qc.invalidateQueries({ queryKey: ['safety.propagationsForComponent'] }),
    ]);
    // Cross-window: edge changes must refresh propagation views in other windows.
    broadcastPropagationInvalidations();
  };

  const add = useMutation({
    mutationFn: ({ sourceFmNodeId, targetFmNodeId }: { sourceFmNodeId: number; targetFmNodeId: number }) =>
      api.safety.addPropagation(sourceFmNodeId, targetFmNodeId),
    onSuccess: async (_data, { sourceFmNodeId, targetFmNodeId }) => {
      await Promise.all([invalidate(sourceFmNodeId), invalidate(targetFmNodeId)]);
      triggerAutoSave?.();
    },
  });

  const remove = useMutation({
    mutationFn: ({ sourceFmNodeId, targetFmNodeId }: { sourceFmNodeId: number; targetFmNodeId: number }) =>
      api.safety.removePropagation(sourceFmNodeId, targetFmNodeId),
    onSuccess: async (_data, { sourceFmNodeId, targetFmNodeId }) => {
      await Promise.all([invalidate(sourceFmNodeId), invalidate(targetFmNodeId)]);
      triggerAutoSave?.();
    },
  });

  return { add, remove };
}

// ── Requirement → FM link mutations ─────────────────────────────────────────

async function invalidateRequirementLinks(
  qc: ReturnType<typeof useQueryClient>,
  failureModeNodeId: number,
  list: 'safety.requirementsForFm' | 'safety.directRequirementsForFm',
  namespace?: string,
  refreshProfile = false,
) {
  const keys = [
    [list, failureModeNodeId],
    ['requirements.details'],
    ['safety.relationships'],
    ['safety.safetyData'],
    ...(refreshProfile ? [['metamodel.profileMetadata']] : []),
    ...(namespace ? [['safety.requirements', namespace]] : []),
  ];
  await Promise.all(keys.map(queryKey => {
    requestCrossWindowInvalidation(queryKey);
    return qc.invalidateQueries({ queryKey });
  }));
}

export function useLinkRequirementToFm(namespace: string, triggerAutoSave?: () => void, role?: SafetyRequirementRole) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ failureModeNodeId, requirementNodeId }: { failureModeNodeId: number; requirementNodeId: number }) =>
      role
        ? api.safety.linkRequirementToFm(failureModeNodeId, requirementNodeId, role)
        : api.safety.linkRequirementToFm(failureModeNodeId, requirementNodeId),
    onSuccess: async (_data, { failureModeNodeId }) => {
      await invalidateRequirementLinks(qc, failureModeNodeId, 'safety.requirementsForFm', namespace, role === 'riskReduction');
      triggerAutoSave?.();
    },
  });
}
export function useUnlinkRequirementFromFm(namespace: string, triggerAutoSave?: () => void, role?: SafetyRequirementRole) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ failureModeNodeId, requirementNodeId }: { failureModeNodeId: number; requirementNodeId: number }) =>
      role
        ? api.safety.unlinkRequirementFromFm(failureModeNodeId, requirementNodeId, role)
        : api.safety.unlinkRequirementFromFm(failureModeNodeId, requirementNodeId),
    onSuccess: async (_data, { failureModeNodeId }) => {
      await invalidateRequirementLinks(qc, failureModeNodeId, 'safety.requirementsForFm', namespace);
      triggerAutoSave?.();
    },
  });
}

// ── Safety Note for FM mutations ────────────────────────────────────────────

export function useCreateNoteForFm(namespace: string, workspaceKey: string | null = null, triggerAutoSave?: () => void) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ failureModeNodeId, noteText }: { failureModeNodeId: number; noteText: string }) =>
      api.safety.createNoteForFm(failureModeNodeId, namespace, noteText),
    onSuccess: async (_data, { failureModeNodeId }) => {
      await Promise.all([
        qc.invalidateQueries({ queryKey: ['safety.notesForFm', failureModeNodeId] }),
        qc.invalidateQueries({ queryKey: ['safety.safetyNotes', namespace] }),
        // The note appears under the malfunction (authored namespace) — the
        // namespace-wide net covers both flat-root and nested-child layouts.
        invalidateElementInTree(qc, workspaceKey, namespace),
      ]);
      triggerAutoSave?.();
    },
  });
}

export function useCreateNoteForElement(namespace: string, workspaceKey: string | null = null, triggerAutoSave?: () => void) {
  const qc = useQueryClient();
  const notifyPolicy = usePolicyWarningNotice();
  return useMutation({
    mutationFn: ({ elementNodeId, elementNamespace, noteText }: { elementNodeId: number; elementNamespace: string; noteText: string }) =>
      api.safety.createNoteForElement(elementNodeId, namespace, noteText),
    onSuccess: async (_data, { elementNodeId, elementNamespace }) => {
      notifyPolicy(_data);
      await Promise.all([
        qc.invalidateQueries({ queryKey: ['safety.notesForElement', elementNodeId] }),
        qc.invalidateQueries({ queryKey: ['safety.safetyNotes', namespace] }),
        // Authored namespace net + the imported element's children key (where the
        // note appears as a reference child).
        invalidateElementInTree(qc, workspaceKey, namespace, {
          structuralParent: { nodeId: elementNodeId, namespace: elementNamespace },
        }),
      ]);
      triggerAutoSave?.();
    },
  });
}

// ── Direct (cross-namespace) requirement → FM link mutations ─────────────────

export function useLinkDirectRequirementToFm(triggerAutoSave?: () => void, role?: SafetyRequirementRole) {
  const qc = useQueryClient();
  const notifyPolicy = usePolicyWarningNotice();
  return useMutation({
    mutationFn: ({ failureModeNodeId, requirementNodeId }: { failureModeNodeId: number; requirementNodeId: number }) =>
      role
        ? api.safety.linkDirectRequirementToFm(failureModeNodeId, requirementNodeId, role)
        : api.safety.linkDirectRequirementToFm(failureModeNodeId, requirementNodeId),
    onSuccess: async (_data, { failureModeNodeId }) => {
      notifyPolicy(_data);
      await invalidateRequirementLinks(qc, failureModeNodeId, 'safety.directRequirementsForFm', undefined, role === 'riskReduction');
      triggerAutoSave?.();
    },
  });
}

export function useUnlinkDirectRequirementFromFm(triggerAutoSave?: () => void, role?: SafetyRequirementRole) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ failureModeNodeId, requirementNodeId }: { failureModeNodeId: number; requirementNodeId: number }) =>
      role
        ? api.safety.unlinkDirectRequirementFromFm(failureModeNodeId, requirementNodeId, role)
        : api.safety.unlinkDirectRequirementFromFm(failureModeNodeId, requirementNodeId),
    onSuccess: async (_data, { failureModeNodeId }) => {
      await invalidateRequirementLinks(qc, failureModeNodeId, 'safety.directRequirementsForFm');
      triggerAutoSave?.();
    },
  });
}

// ── Paste Malfunction ───────────────────────────────────────────────────────

export function usePasteMalfunction(
  workspaceKey: string | null,
  triggerAutoSave?: () => void,
) {
  const qc = useQueryClient();
  const notifyPolicy = usePolicyWarningNotice();
  return useMutation({
    mutationFn: async ({
      copied,
      safetyNamespace,
      occursAtNodeId,
    }: {
      copied: CopiedMalfunctionData;
      /** The authored safety namespace to create the new malfunction in. */
      safetyNamespace: string;
      occursAtNodeId?: number;
      occursAtNamespace?: string;
    }) => {
      const rating = copied.riskRating;
      return api.safety.createMalfunction({
        namespace: safetyNamespace, name: `${copied.name} COPY`, description: copied.description,
        asil: copied.asil, occursAtNodeId,
        copyContents: {
          rating: rating ? { ...rating, note: rating.note ? `COPY ${rating.note}` : 'COPY' } : undefined,
          taskNodeIds: copied.safetyTaskNodeIds,
          requirements: [
            ...copied.requirementNodeIds.map(nodeId => ({ nodeId, external: false, role: 'violation' as const })),
            ...copied.directRequirementNodeIds.map(nodeId => ({ nodeId, external: true, role: 'violation' as const })),
            ...(copied.riskReductionRequirementNodeIds ?? []).map(nodeId => ({ nodeId, external: false, role: 'riskReduction' as const })),
            ...(copied.externalRiskReductionRequirementNodeIds ?? []).map(nodeId => ({ nodeId, external: true, role: 'riskReduction' as const })),
          ],
        },
      });
    },
    onSuccess: async (data, { safetyNamespace, occursAtNodeId, occursAtNamespace }) => {
      notifyPolicy(data);
      await Promise.all([
        qc.invalidateQueries({ queryKey: ['safety.malfunctions', safetyNamespace] }),
        ...(occursAtNodeId !== undefined
          ? [qc.invalidateQueries({ queryKey: ['safety.malfunctionsForElement', occursAtNodeId] })]
          : []),
        // Keep the table view (MalfunctionTableView) in sync — it uses
        // propagationsForComponent as its data source.
        qc.invalidateQueries({ queryKey: ['safety.propagationsForComponent'] }),
        invalidateElementInTree(qc, workspaceKey, safetyNamespace, {
          structuralParent:
            occursAtNodeId !== undefined && occursAtNamespace
              ? { nodeId: occursAtNodeId, namespace: occursAtNamespace }
              : null,
        }),
      ]);
      // Cross-window: the pasted malfunction should appear in propagation views
      // in other windows.
      broadcastPropagationInvalidations();
      triggerAutoSave?.();
    },
  });
}
