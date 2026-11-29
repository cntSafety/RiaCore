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
import { create } from 'zustand';
// Type-only, so this store keeps no runtime dependency on the editor module
// (whose layout utilities pull in elkjs). The lens owns the valid value domains
// and narrows the widened shape on read.
import type { StoredAggregationView } from '../modules/namespace/editors/safety-analysis/utils/cgraphAggregationGraph.js';

/**
 * Storage key of the model view's "fold parallel connections" switch (#136).
 *
 * The switch is the one model-view setting that outlives the application: it
 * describes how the reader wants dense diagrams drawn, names no element, and is
 * shared by every window through the renderer's origin storage — the same
 * mechanism the resizable panels already use for their widths.
 */
export const MODEL_VIEW_FOLDING_STORAGE_KEY = 'riacore.modelView.foldParallelConnections';

function readModelViewFolding(): boolean {
  try {
    return globalThis.localStorage?.getItem(MODEL_VIEW_FOLDING_STORAGE_KEY) === '1';
  } catch {
    return false;
  }
}

function writeModelViewFolding(enabled: boolean): void {
  try {
    globalThis.localStorage?.setItem(MODEL_VIEW_FOLDING_STORAGE_KEY, enabled ? '1' : '0');
  } catch { /* storage unavailable: the switch still applies for this session */ }
}

export interface PendingPropagationSource {
  nodeId: number;
  name: string;
  namespace: string;
  concept: 'malfunction';
}

export interface CopiedMalfunctionData {
  sourceNodeId: number;
  sourceNamespace: string;
  name: string;
  description: string;
  asil?: string;
  riskRating?: {
    severity?: string;
    occurrence?: string;
    detection?: string;
    note?: string;
  } | null;
  safetyTaskNodeIds: number[];
  requirementNodeIds: number[];
  directRequirementNodeIds: number[];
  riskReductionRequirementNodeIds?: number[];
  externalRiskReductionRequirementNodeIds?: number[];
}

export interface NamespaceContext {
  namespaceId: string;
  name: string;
  role: 'imported' | 'authored';
  owningApplication: string;
  metamodel: string;
  workingDir: string;
}

/** Persisted tree UI state for the safety editor, keyed by namespace name. */
export interface SafetyTreeSnapshot {
  expandedKeys: string[];
  selectedKey: string | null;
  selectedElement: {
    nodeId: number;
    namespace: string;
    concept: string;
    name?: string;
    /** Present when the selected element is a cross-namespace reference child. */
    hostNodeId?: number;
    hostNamespace?: string;
  } | null;
}

/** Selection history shared across namespace trees in this workspace window. */
export interface NavigationHistorySnapshot {
  entries: {
    nodeId: number;
    namespace: string;
    concept: string;
    name?: string;
    treeKey?: string;
    hostNodeId?: number;
    hostNamespace?: string;
  }[];
  cursor: number;
}

interface WorkspaceStore {
  workingDir: string | null;
  projectName: string | null;
  /**
   * Incremented by `resetWorkspaceState()` — i.e. by every workspace transition
   * and every mutation that rebuilds DB content and reassigns node IDs (ria-data
   * load, merge, import, re-import, namespace delete, update-from-branch).
   *
   * Combined with `workingDir` it forms the identity of the content currently on
   * screen, and is used as a React `key` on the workspace subtree so that React
   * discards all of its local component state when that identity changes.
   *
   * Why this exists: workspace-scoped state is duplicated between Zustand and
   * component-local `useState`, and the local copies are seeded once and never
   * resynced — so no store reset can reach them. That produced three separate
   * trapped-UI bugs (stale namespace header after close, a malfunction editor with
   * no home button after a ria-data load, an editor showing ids that no longer
   * existed). Remounting is React's own answer to "local state must not outlive an
   * identity change", and unlike per-component reset effects it also covers the
   * state nobody enumerated: scroll offsets, uncommitted form drafts, antd
   * internals.
   *
   * Mirrors `dbModule`'s `generation`, which the backend already bumps on close so
   * `assertGeneration` can abort work belonging to a previous generation.
   *
   * MUST NOT be bumped for ordinary edits. Auto-save stores content without
   * reassigning node IDs, so bumping there would remount the editor on every
   * keystroke-triggered save.
   */
  contentGeneration: number;
  activeNamespace: NamespaceContext | null;
  // editor overrides: namespaceId → owningApplication override
  editorOverrides: Record<string, string>;
  sidebarWidth: number;
  // Persisted tree state per safety namespace
  safetyTreeState: Record<string, SafetyTreeSnapshot>;
  // Persisted navigation history (shared across all namespaces)
  navigationHistory: NavigationHistorySnapshot | null;
  // Pending propagation source per safety namespace (cleared on completion or cancel)
  pendingPropagationSource: Record<string, PendingPropagationSource | null>;
  /**
   * When a namespace ID is present in this map with value `true`, the
   * ModelCheckView should automatically run checks using the persisted
   * selection (or all applicable checks) as soon as it mounts and loads
   * the applicable checks. The flag is consumed (set to false) immediately
   * before the run starts to prevent re-triggering.
   */
  pendingCheckAutoRun: Record<string, boolean>;
  copiedMalfunction: CopiedMalfunctionData | null;
  /**
   * Persisted tab selection for the element detail view (Model / Propagation /
   * Malfunctions / Notes / Details).
   * Stored globally as a session-level UI preference — survives navigation between nodes.
   */
  elementLensView: 'diagram' | 'propagation' | 'table' | 'notes' | 'details';
  /**
   * When true, the safety tree renders all model elements regardless of the
   * per-metamodel tree rendering config. Session-level UI/view preference —
   * survives workspace switches (not reset by resetWorkspaceState).
   */
  showAllTreeElements: boolean;
  /**
   * CGraph lens canvas settings — layout, containment depth, relationship
   * filter. One value for the whole session, not one per element.
   *
   * The three controls describe how the reader wants to look at this kind of
   * graph, not a property of the element they happen to have selected: a reader
   * who hides call edges and moves to depth 3 means it for the walk they are
   * on, so stepping to a neighbouring element has to keep showing that. The
   * lens canvas remounts on every selection change (its ReactFlowProvider is
   * keyed on the element), so the remount re-seeds from this value and that is
   * the whole mechanism — there is no per-element state to diverge from it.
   *
   * Carries no node identity, so — like `elementLensView` — it survives
   * `resetWorkspaceState()`. Null until the lens is first used, so the defaults
   * stay the lens's own constants rather than being restated here. The lens
   * widens the value types and narrows them on read; see `resolveAggregationView`.
   */
  cgraphView: StoredAggregationView | null;

  /**
   * Whether the model view folds parallel connections into one (#136). Seeded
   * from and written to origin storage, so it survives a restart, a diagram
   * change and `resetWorkspaceState()`. Off until the reader first turns it on.
   */
  modelViewFolding: boolean;
  /**
   * Bundles the reader unfolded, per model diagram (`workspacenamespacenodeId`).
   * Session-only and node-ID-bearing, so `resetWorkspaceState()` clears it, and
   * switching folding off clears it too: turning folding back on starts from
   * every bundle folded.
   */
  modelViewUnfolded: Record<string, string[]>;

  // ── Overview_Canvas Auto_Layout / Placement UI state ───────────────────────
  // Workspace-scoped UI state for the connection-diagram-layout-persistence
  // feature. `autoLayoutActive === false` is the Auto_Layout_Deactivated_State;
  // `placement !== null` is Placement_Mode (a newly created Canvas_Element whose
  // Element_Position has not been committed yet). Both are reset on workspace
  // switch via resetWorkspaceState().
  /** false = Auto_Layout_Deactivated_State; true = Auto_Layout_Active_State. */
  autoLayoutActive: boolean;
  /** Non-null while a newly created Canvas_Element is being placed (Placement_Mode). */
  placement: { elementKind: string; elementKey: string } | null;

  setWorkingDir: (dir: string, projectName?: string) => void;
  setActiveNamespace: (ns: NamespaceContext | null) => void;
  setEditorOverride: (namespaceId: string, owningApp: string) => void;
  setSidebarWidth: (width: number) => void;
  setSafetyTreeState: (namespace: string, snapshot: SafetyTreeSnapshot) => void;
  setNavigationHistory: (snapshot: NavigationHistorySnapshot) => void;
  setPendingPropagationSource: (safetyNs: string, src: PendingPropagationSource | null) => void;
  setPendingCheckAutoRun: (namespaceId: string, pending: boolean) => void;
  setCopiedMalfunction: (data: CopiedMalfunctionData | null) => void;
  setElementLensView: (view: 'diagram' | 'propagation' | 'table' | 'notes' | 'details') => void;
  setShowAllTreeElements: (v: boolean) => void;
  /** Remember the CGraph lens settings for the session, for every element. */
  setCGraphView: (settings: StoredAggregationView) => void;
  /** Switch model-view folding on or off, durably; switching discards every unfold. */
  setModelViewFolding: (enabled: boolean) => void;
  /** Unfold (`open: true`) or re-fold one bundle in one model diagram. */
  setModelViewBundleOpen: (view: string, bundleKey: string, open: boolean) => void;
  /** Enter/leave the Auto_Layout_Active_State (true) or Deactivated (false). */
  setAutoLayoutActive: (active: boolean) => void;
  /** Enter Placement_Mode for a newly created Canvas_Element. */
  enterPlacement: (elementKind: string, elementKey: string) => void;
  /** Exit Placement_Mode. */
  exitPlacement: () => void;
  /** Reset all workspace-scoped state on workspace switch. */
  resetWorkspaceState: () => void;
}

export const useWorkspaceStore = create<WorkspaceStore>((set) => ({
  workingDir: null,
  projectName: null,
  contentGeneration: 0,
  activeNamespace: null,
  editorOverrides: {},
  sidebarWidth: 240,
  safetyTreeState: {},
  navigationHistory: null,
  pendingPropagationSource: {},
  pendingCheckAutoRun: {},
  copiedMalfunction: null,
  elementLensView: 'diagram',
  showAllTreeElements: false,
  cgraphView: null,
  modelViewFolding: readModelViewFolding(),
  modelViewUnfolded: {},
  autoLayoutActive: false,
  placement: null,

  setWorkingDir: (dir, projectName) =>
    set({ workingDir: dir, projectName: projectName ?? dir.split(/[\\/]/).pop() ?? dir }),

  setActiveNamespace: (ns) => set({ activeNamespace: ns }),

  setEditorOverride: (namespaceId, owningApp) =>
    set((s) => ({ editorOverrides: { ...s.editorOverrides, [namespaceId]: owningApp } })),

  setSidebarWidth: (width) => set({ sidebarWidth: width }),

  setSafetyTreeState: (namespace, snapshot) =>
    set((s) => ({ safetyTreeState: { ...s.safetyTreeState, [namespace]: snapshot } })),

  setNavigationHistory: (snapshot) =>
    set({ navigationHistory: snapshot }),

  setPendingPropagationSource: (safetyNs, src) =>
    set((s) => ({ pendingPropagationSource: { ...s.pendingPropagationSource, [safetyNs]: src } })),

  setPendingCheckAutoRun: (namespaceId, pending) =>
    set((s) => ({ pendingCheckAutoRun: { ...s.pendingCheckAutoRun, [namespaceId]: pending } })),

  setCopiedMalfunction: (data) => set({ copiedMalfunction: data }),

  setElementLensView: (view) => set({ elementLensView: view }),

  setShowAllTreeElements: (v) => set({ showAllTreeElements: v }),

  setCGraphView: (settings) => set({ cgraphView: settings }),

  setModelViewFolding: (enabled) => {
    writeModelViewFolding(enabled);
    set({ modelViewFolding: enabled, modelViewUnfolded: {} });
  },

  setModelViewBundleOpen: (view, bundleKey, open) =>
    set((s) => {
      const current = s.modelViewUnfolded[view] ?? [];
      if (current.includes(bundleKey) === open) return s;
      const next = open ? [...current, bundleKey] : current.filter((key) => key !== bundleKey);
      const modelViewUnfolded = { ...s.modelViewUnfolded };
      if (next.length > 0) modelViewUnfolded[view] = next;
      else delete modelViewUnfolded[view];
      return { modelViewUnfolded };
    }),

  setAutoLayoutActive: (active) => set({ autoLayoutActive: active }),

  enterPlacement: (elementKind, elementKey) =>
    set({ placement: { elementKind, elementKey } }),

  exitPlacement: () => set({ placement: null }),

  resetWorkspaceState: () =>
    set((s) => ({
      activeNamespace: null, editorOverrides: {}, safetyTreeState: {}, navigationHistory: null,
      pendingPropagationSource: {}, pendingCheckAutoRun: {}, copiedMalfunction: null,
      autoLayoutActive: false, placement: null, modelViewUnfolded: {},
      // `cgraphView` and `modelViewFolding` are deliberately NOT cleared: they
      // name no element, so a content rebuild cannot make them stale.
      // Bumped here rather than at each call site: every workspace transition and
      // every node-ID-reassigning mutation already calls this function, so the
      // React-key identity stays correct with no new discipline to remember.
      contentGeneration: s.contentGeneration + 1,
    })),
}));

// Another window switching folding writes the same origin storage; follow it so
// every open model view agrees with the switch the reader last used.
if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
  window.addEventListener('storage', (event) => {
    if (event.key !== MODEL_VIEW_FOLDING_STORAGE_KEY) return;
    const enabled = event.newValue === '1';
    if (useWorkspaceStore.getState().modelViewFolding === enabled) return;
    useWorkspaceStore.setState({ modelViewFolding: enabled, modelViewUnfolded: {} });
  });
}
