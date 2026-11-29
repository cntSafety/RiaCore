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
 * Folding parallel connections on the model-view canvas (issue #136).
 *
 * A component wired to a neighbour through a dozen signals draws a dozen lines
 * between the same two boxes, each into its own port row. The lines carry no
 * information beyond "these two exchange a lot", and they push everything else
 * on the canvas apart. Folding replaces such a bundle with **one** connection
 * between **one** synthetic port on each side, and lets the reader open a single
 * bundle again when its detail matters.
 *
 * The fold is a pure graph-to-graph transform applied before layout. Everything
 * downstream — ELK, route pinning, port sides, the tile rows — sees an ordinary
 * `ModelGraph` whose ports and edges happen to stand for several, so no layout or
 * routing rule needs to know that folding exists.
 *
 * ## What is parallel
 *
 * Two connections are parallel when they run from the same source tile to the
 * same target tile and are drawn the same way: the same kind (connection or
 * flow) and the same dash (delegation/binding or not). Opposite directions are
 * separate bundles, so a folded line still reads left to right. A delegation's
 * anchors follow its ports' directions (see `anchorSide`), so for a delegation the
 * two port directions are part of the bundle too; otherwise one folded port would
 * have to sit on two borders at once. Ownership edges anchor at the tiles, not at
 * ports, and are never folded.
 *
 * ## Which ports fold
 *
 * A port is absorbed into its side's folded port only when **every** connection
 * it takes part in is in that bundle, playing the same role. A port that also
 * fans out to a third element stays an ordinary row, and so do its connections
 * into the bundle — otherwise either the third connection would lose its anchor
 * or the port would be drawn twice. That exclusion can shrink a bundle, which can
 * in turn free other ports, so it runs to a fixpoint; a bundle left with fewer
 * than two connections is not folded at all.
 *
 * ## Identity
 *
 * A bundle's key is built from its two tile ids and its style, never from its
 * members, so it survives a refetch, an expansion that adds unrelated tiles, and
 * a member joining or leaving. That key is what an unfold is remembered by.
 */
import { higherAsil } from '../safety-analysis/components/diagramModel';
import { isDelegation, portIdFromHandle } from './modelElkInput';
import {
  portSourceHandle,
  portTargetHandle,
  type ModelEdge,
  type ModelGraph,
  type ModelPort,
  type ModelTile,
} from './modelGraph';

/** Everything the fold needs to know about the connections a bundle replaced. */
export interface FoldBundle {
  key: string;
  sourceTile: string;
  targetTile: string;
  /** Ids of the original edges, in graph order. */
  edgeIds: string[];
  /** Original port ids absorbed on each side, in tile order. */
  sourcePortIds: string[];
  targetPortIds: string[];
}

export interface FoldResult {
  graph: ModelGraph;
  /** Bundles currently drawn folded, keyed by bundle key. */
  folded: Map<string, FoldBundle>;
  /**
   * Bundles that would fold but have been unfolded by the reader, keyed by
   * bundle key. Their edges carry `fold.folded === false` so the canvas can
   * offer to fold them again.
   */
  unfolded: Map<string, FoldBundle>;
}

const FOLD_EDGE_PREFIX = 'fold-';
const FOLD_PORT_PREFIX = 'fold~';

/** The bundle a connection belongs to, or `undefined` when it cannot fold. */
function bundleKeyOf(
  edge: ModelEdge,
  tiles: Map<string, ModelTile>,
  portOf: (tileId: string, portId: string | undefined) => ModelPort | undefined,
): string | undefined {
  if (edge.kind === 'ownership') return undefined;
  const sourcePort = portOf(edge.source, portIdFromHandle(edge.sourceHandle));
  const targetPort = portOf(edge.target, portIdFromHandle(edge.targetHandle));
  if (!sourcePort || !targetPort) return undefined;
  const directions = isDelegation(edge, tiles) ? `${sourcePort.dir}-${targetPort.dir}` : 'peer';
  return [
    encodeURIComponent(edge.source),
    encodeURIComponent(edge.target),
    edge.kind,
    edge.dashed ? 'dashed' : 'solid',
    directions,
  ].join('|');
}

/** The id of the folded edge that stands for a bundle. */
export function foldedEdgeId(bundleKey: string): string {
  return `${FOLD_EDGE_PREFIX}${bundleKey}`;
}

/** The id of the synthetic port that stands for one side of a bundle. */
export function foldedPortId(bundleKey: string, role: 'source' | 'target'): string {
  return `${FOLD_PORT_PREFIX}${role}~${bundleKey}`;
}

/**
 * Fold every bundle of parallel connections that is not listed in `unfolded`.
 *
 * Linear in the number of edges and ports per fixpoint round, and a round only
 * repeats when the previous one excluded something, so a graph without shared
 * ports settles in a single round.
 */
export function foldParallelConnections(
  graph: ModelGraph,
  unfolded: ReadonlySet<string> = new Set(),
): FoldResult {
  const tiles = new Map(graph.tiles.map((tile) => [tile.id, tile]));
  const portIndex = new Map<string, Map<string, ModelPort>>();
  for (const tile of graph.tiles) {
    portIndex.set(tile.id, new Map(tile.ports.map((port) => [port.id, port])));
  }
  const portOf = (tileId: string, portId: string | undefined) => (
    portId === undefined ? undefined : portIndex.get(tileId)?.get(portId)
  );
  const portKey = (tileId: string, portId: string) => `${tileId}\u0000${portId}`;

  // ── Group the connections ───────────────────────────────────────────────
  const keyOfEdge = new Map<string, string>();
  const membersOf = new Map<string, ModelEdge[]>();
  // Every (bundle, role) a port takes part in, and every edge touching it,
  // including the ones that cannot fold at all.
  const rolesOfPort = new Map<string, Set<string>>();
  const edgesOfPort = new Map<string, string[]>();
  const touch = (tileId: string, handle: string, role: 'source' | 'target', edge: ModelEdge, key: string | undefined) => {
    const portId = portIdFromHandle(handle);
    if (portId === undefined) return;
    const id = portKey(tileId, portId);
    let roles = rolesOfPort.get(id);
    if (!roles) rolesOfPort.set(id, roles = new Set());
    // An edge that cannot fold gives the port a role no bundle shares, which
    // pins it as an ordinary row.
    roles.add(key === undefined ? `-${edge.id}` : `${role}:${key}`);
    let list = edgesOfPort.get(id);
    if (!list) edgesOfPort.set(id, list = []);
    list.push(edge.id);
  };
  for (const edge of graph.edges) {
    const key = bundleKeyOf(edge, tiles, portOf);
    if (key !== undefined) {
      keyOfEdge.set(edge.id, key);
      let members = membersOf.get(key);
      if (!members) membersOf.set(key, members = []);
      members.push(edge);
    }
    touch(edge.source, edge.sourceHandle, 'source', edge, key);
    touch(edge.target, edge.targetHandle, 'target', edge, key);
  }

  // ── Settle which connections can fold ───────────────────────────────────
  const foldable = new Set<string>();
  for (const members of membersOf.values()) {
    if (members.length >= 2) for (const edge of members) foldable.add(edge.id);
  }
  const absorbable = (id: string) => (
    (rolesOfPort.get(id)?.size ?? 0) === 1
    && (edgesOfPort.get(id) ?? []).every((edgeId) => foldable.has(edgeId))
  );
  for (let changed = true; changed;) {
    changed = false;
    for (const edge of graph.edges) {
      if (!foldable.has(edge.id)) continue;
      const source = portIdFromHandle(edge.sourceHandle)!;
      const target = portIdFromHandle(edge.targetHandle)!;
      if (!absorbable(portKey(edge.source, source)) || !absorbable(portKey(edge.target, target))) {
        foldable.delete(edge.id);
        changed = true;
      }
    }
    for (const members of membersOf.values()) {
      const remaining = members.filter((edge) => foldable.has(edge.id));
      if (remaining.length === 1) {
        foldable.delete(remaining[0].id);
        changed = true;
      }
    }
  }

  // ── Describe the bundles ────────────────────────────────────────────────
  const folded = new Map<string, FoldBundle>();
  const unfoldedBundles = new Map<string, FoldBundle>();
  for (const [key, members] of membersOf) {
    const edges = members.filter((edge) => foldable.has(edge.id));
    if (edges.length < 2) continue;
    const sourceTile = edges[0].source;
    const targetTile = edges[0].target;
    const ordered = (tileId: string, ids: Set<string>) => (
      tiles.get(tileId)!.ports.filter((port) => ids.has(port.id)).map((port) => port.id)
    );
    const bundle: FoldBundle = {
      key,
      sourceTile,
      targetTile,
      edgeIds: edges.map((edge) => edge.id),
      sourcePortIds: ordered(sourceTile, new Set(edges.map((edge) => portIdFromHandle(edge.sourceHandle)!))),
      targetPortIds: ordered(targetTile, new Set(edges.map((edge) => portIdFromHandle(edge.targetHandle)!))),
    };
    (unfolded.has(key) ? unfoldedBundles : folded).set(key, bundle);
  }

  if (folded.size === 0 && unfoldedBundles.size === 0) {
    return { graph, folded, unfolded: unfoldedBundles };
  }

  // ── Rewrite the tiles ───────────────────────────────────────────────────
  // Each absorbed port is replaced by its bundle's folded port, which takes the
  // place of the first member so the row order stays recognisable before ELK
  // has reordered anything.
  const replacement = new Map<string, { bundle: FoldBundle; role: 'source' | 'target' }>();
  for (const bundle of folded.values()) {
    for (const id of bundle.sourcePortIds) replacement.set(portKey(bundle.sourceTile, id), { bundle, role: 'source' });
    for (const id of bundle.targetPortIds) replacement.set(portKey(bundle.targetTile, id), { bundle, role: 'target' });
  }
  const nextTiles = graph.tiles.map((tile) => {
    if (!tile.ports.some((port) => replacement.has(portKey(tile.id, port.id)))) return tile;
    const ports: ModelPort[] = [];
    const placed = new Set<string>();
    for (const port of tile.ports) {
      const entry = replacement.get(portKey(tile.id, port.id));
      if (!entry) {
        ports.push(port);
        continue;
      }
      const id = foldedPortId(entry.bundle.key, entry.role);
      if (placed.has(id)) continue;
      placed.add(id);
      const memberIds = entry.role === 'source' ? entry.bundle.sourcePortIds : entry.bundle.targetPortIds;
      ports.push(foldedPort(id, entry.bundle, memberIds.map((memberId) => portIndex.get(tile.id)!.get(memberId)!)));
    }
    return { ...tile, ports };
  });

  // ── Rewrite the edges ───────────────────────────────────────────────────
  const edgeById = new Map(graph.edges.map((edge) => [edge.id, edge]));
  const nextEdges: ModelEdge[] = [];
  const emitted = new Set<string>();
  for (const edge of graph.edges) {
    const key = keyOfEdge.get(edge.id);
    const bundle = key === undefined ? undefined : folded.get(key);
    if (bundle && bundle.edgeIds.includes(edge.id)) {
      if (emitted.has(bundle.key)) continue;
      emitted.add(bundle.key);
      nextEdges.push(foldedEdge(bundle, bundle.edgeIds.map((id) => edgeById.get(id)!)));
      continue;
    }
    const open = key === undefined ? undefined : unfoldedBundles.get(key);
    if (open && open.edgeIds.includes(edge.id)) {
      nextEdges.push({ ...edge, fold: { key: open.key, count: open.edgeIds.length, folded: false } });
      continue;
    }
    nextEdges.push(edge);
  }

  return { graph: { tiles: nextTiles, edges: nextEdges }, folded, unfolded: unfoldedBundles };
}

function foldedPort(id: string, bundle: FoldBundle, members: ModelPort[]): ModelPort {
  const first = members[0];
  const malfunctions = new Map<number, ModelPort['malfunctions'][number]>();
  for (const member of members) for (const m of member.malfunctions) malfunctions.set(m.nodeId, m);
  const mismatches = members
    .filter((member) => member.asilMismatch)
    .map((member) => `${member.name}: ${member.asilMismatch}`);
  return {
    id,
    nodeId: first.nodeId,
    name: `${members.length} folded ${members.length === 1 ? 'port' : 'ports'}`,
    // Only a bundle made entirely of bidirectional ports is drawn hollow; any
    // declared direction among them is the more specific claim.
    concept: members.find((member) => member.concept !== 'InOutPort')?.concept ?? first.concept,
    sourceConcept: first.sourceConcept,
    dir: first.dir,
    connected: true,
    malfunctions: [...malfunctions.values()],
    maxAsil: members.reduce<string | null>((max, member) => higherAsil(max, member.maxAsil), null),
    warn: members.some((member) => member.warn),
    ...(mismatches.length > 0 ? { asilMismatch: mismatches.join('\n\n') } : {}),
    folded: {
      bundleKey: bundle.key,
      members: members.map((member) => ({ id: member.id, name: member.name })),
    },
  };
}

function foldedEdge(bundle: FoldBundle, members: ModelEdge[]): ModelEdge {
  const first = members[0];
  return {
    id: foldedEdgeId(bundle.key),
    kind: first.kind,
    source: bundle.sourceTile,
    target: bundle.targetTile,
    sourceHandle: portSourceHandle(foldedPortId(bundle.key, 'source')),
    targetHandle: portTargetHandle(foldedPortId(bundle.key, 'target')),
    dashed: first.dashed,
    warn: members.some((edge) => edge.warn),
    maxAsil: members.reduce<string | null>((max, edge) => higherAsil(max, edge.maxAsil), null),
    fold: { key: bundle.key, count: members.length, folded: true },
  };
}
