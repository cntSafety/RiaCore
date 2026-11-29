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
import type { GraphQueryResult, GraphNode, GraphEdge } from '@riacore/app-contracts';
import type { createRegistry } from '../channel-registry.js';
import { getCanonicalNodeTable } from '../../db/schema.js';
import { e } from '../utils/cypher.js';
import { isReservedRow } from '../../namespaces/reserved-namespaces.js';
import { assertNoSessionStateStatement } from '../../db/db-module.js';
import {
  loadNamespaceDirectory,
  NAMESPACE_MEMBER_NODE_TABLES,
  type NamespaceQueryRunner,
} from '../../namespaces/engine-namespaces.js';

// ── Graph result helpers ───────────────────────────────────────────────────────

/** Internal metadata keys to exclude when extracting node properties. */
const NODE_META_KEYS = new Set(['_id', '_label']);
/** Internal metadata keys to exclude when extracting edge properties. */
const EDGE_META_KEYS = new Set(['_src', '_dst', '_label', '_id']);

function getNodePrimaryKeyColumn(nodeLabel: string): string | undefined {
  return getCanonicalNodeTable(nodeLabel)?.primaryKey;
}

/**
 * Detect whether a column value is a graph node object.
 * Nodes have `_id` (with `offset` and `table`) and `_label`.
 */
function isKuzuNode(val: unknown): val is Record<string, unknown> {
  if (typeof val !== 'object' || val === null) return false;
  const obj = val as Record<string, unknown>;
  return (
    typeof obj._label === 'string' &&
    typeof obj._id === 'object' &&
    obj._id !== null &&
    typeof (obj._id as Record<string, unknown>).offset === 'number' &&
    typeof (obj._id as Record<string, unknown>).table === 'number'
  );
}

/**
 * Detect whether a column value is a graph relationship object.
 * Relationships have `_src` and `_dst` (each with `offset` and `table`).
 */
function isKuzuRelationship(val: unknown): val is Record<string, unknown> {
  if (typeof val !== 'object' || val === null) return false;
  const obj = val as Record<string, unknown>;
  const hasSrc =
    typeof obj._src === 'object' &&
    obj._src !== null &&
    typeof (obj._src as Record<string, unknown>).offset === 'number' &&
    typeof (obj._src as Record<string, unknown>).table === 'number';
  const hasDst =
    typeof obj._dst === 'object' &&
    obj._dst !== null &&
    typeof (obj._dst as Record<string, unknown>).offset === 'number' &&
    typeof (obj._dst as Record<string, unknown>).table === 'number';
  return hasSrc && hasDst;
}

const MEMBER_NODE_TABLES: ReadonlySet<string> = new Set(NAMESPACE_MEMBER_NODE_TABLES);

/**
 * Give every namespace-member node in `rows` (concept instances, relationship
 * records, category links) a `namespace` property with its RiaCore namespace
 * name, in place.
 *
 * Those rows have no `namespace` column any more: they are members of their
 * namespace's engine namespace (docs/knowledge/persistence/native-namespaces.md).
 * The graph explorer still shows which namespace an element belongs to, and
 * the reserved-namespace filter of {@link buildGraphQueryResult} reads it, so
 * the membership is looked up per table by primary key and mapped to the name
 * through the directory. The engine namespace identifier itself never leaves
 * the core.
 *
 * Returns the names of the hidden namespaces (reserved names and the Git
 * update's scratch role, `isHiddenNamespace`), for the filter of
 * {@link buildGraphQueryResult}; empty when `rows` holds no node or edge.
 */
export async function annotateNamespaceMembership(
  runner: NamespaceQueryRunner,
  rows: Record<string, unknown>[],
): Promise<ReadonlySet<string>> {
  let hasEdge = false;
  const byTable = new Map<string, { pk: string; nodes: Map<unknown, Record<string, unknown>[]> }>();
  for (const row of rows) {
    for (const val of Object.values(row)) {
      if (isKuzuRelationship(val)) hasEdge = true;
      if (isKuzuRelationship(val) || !isKuzuNode(val)) continue;
      const label = val._label as string;
      if (!MEMBER_NODE_TABLES.has(label)) continue;
      const pk = getNodePrimaryKeyColumn(label);
      if (!pk || val[pk] === undefined || val[pk] === null) continue;
      let entry = byTable.get(label);
      if (!entry) byTable.set(label, entry = { pk, nodes: new Map() });
      const same = entry.nodes.get(val[pk]) ?? [];
      same.push(val);
      entry.nodes.set(val[pk], same);
    }
  }
  if (byTable.size === 0 && !hasEdge) return new Set();
  const dir = await loadNamespaceDirectory(runner);
  const hidden = new Set(dir.entries.filter((entry) => entry.reserved).map((entry) => entry.name));
  for (const [label, { pk, nodes }] of byTable) {
    // `label` is one of NAMESPACE_MEMBER_NODE_TABLES and `pk` its schema key.
    const found = await runner.runQuery(
      `MATCH (x:${label}) WHERE x.${pk} IN $ids RETURN x.${pk} AS id, namespace(x) AS engine_namespace`,
      { ids: [...nodes.keys()] },
    );
    for (const row of found) {
      for (const node of nodes.get(row.id) ?? []) node.namespace = dir.nameOf(row.engine_namespace) ?? '';
    }
  }
  return hidden;
}

/**
 * Run user-typed Cypher for the graph explorer.
 *
 * `USE …` is refused for every statement of a multi-statement query, not only
 * the first: the DB module checks the statement start, and a session namespace
 * selection would scope later statements on the shared connection (decision D7).
 * A filter on the removed `namespace` property gets a hint to the replacement.
 */
async function runExplorerQuery(
  runner: NamespaceQueryRunner,
  cypher: string,
): Promise<Record<string, unknown>[]> {
  for (const statement of cypher.split(';')) assertNoSessionStateStatement(statement);
  try {
    return await runner.runQuery(cypher);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    if (/Cannot find property namespace\b/i.test(message)) {
      throw new Error(
        `${message}. Concept instances, relationship records and category links have no namespace property: ` +
        `they are members of their namespace. Select them with namespace(x), for example ` +
        `MATCH (ns:RIA_UNIV_Namespace {name: "MyNamespace"}) MATCH (ci:RIA_UNIV_ConceptInstance) ` +
        `WHERE namespace(ci) = ns.engine_namespace RETURN ci`,
        { cause: err },
      );
    }
    throw err;
  }
}

/** Stringify an internal ID object (`{ table, offset }`) to `"<table>:<offset>"`. */
function stringifyKuzuId(idObj: Record<string, unknown>): string {
  return `${idObj.table}:${idObj.offset}`;
}

/**
 * Extract `GraphNode` and `GraphEdge` objects from raw DB rows,
 * deduplicate by id, apply truncation limits, and set the `truncated` flag.
 */
export function buildGraphQueryResult(
  rows: Record<string, unknown>[],
  nodeLimit: number,
  edgeLimit: number,
  hiddenNamespaces: ReadonlySet<string> = new Set(),
): GraphQueryResult {
  // A hidden namespace named by a namespace column (the display property of
  // a member, or a cross-namespace record's endpoint names).
  const namesHidden = (row: Record<string, unknown>): boolean => hiddenNamespaces.size > 0 &&
    Object.entries(row).some(([key, value]) => /namespace$/i.test(key) && typeof value === 'string' && hiddenNamespaces.has(value));
  const nodeMap = new Map<string, GraphNode>();
  const edgeMap = new Map<string, GraphEdge>();

  for (const row of rows) {
    for (const val of Object.values(row)) {
      // Check relationship FIRST — relationships also have _label and _id,
      // so isKuzuNode would match them too. isKuzuRelationship is more
      // specific (requires _src and _dst).
      if (isKuzuRelationship(val)) {
        const srcId = stringifyKuzuId(val._src as Record<string, unknown>);
        const dstId = stringifyKuzuId(val._dst as Record<string, unknown>);
        const relType = (typeof val._label === 'string' ? val._label : '') as string;
        const edgeId = `${relType}:${srcId}->${dstId}`;
        if (!edgeMap.has(edgeId)) {
          const properties: Record<string, unknown> = {};
          for (const [k, v] of Object.entries(val)) {
            if (!EDGE_META_KEYS.has(k)) properties[k] = v;
          }
          edgeMap.set(edgeId, {
            id: edgeId,
            source: srcId,
            target: dstId,
            type: relType,
            properties,
          });
        }
      } else if (isKuzuNode(val)) {
        const id = stringifyKuzuId(val._id as Record<string, unknown>);
        if (!nodeMap.has(id)) {
          const properties: Record<string, unknown> = {};
          for (const [k, v] of Object.entries(val)) {
            if (!NODE_META_KEYS.has(k)) properties[k] = v;
          }
          nodeMap.set(id, {
            id,
            label: val._label as string,
            properties,
          });
        }
      }
    }
  }

  // Content of reserved namespaces (staging, retired and Git-update
  // generations, plan WP10) and of Git update scratch namespaces never reaches the graph explorer: drop such
  // nodes, and every edge that touches one or names one.
  const hidden = new Set<string>();
  for (const node of nodeMap.values()) {
    if (isReservedRow(node.properties) || namesHidden(node.properties)) hidden.add(node.id);
  }
  let nodes = Array.from(nodeMap.values()).filter((node) => !hidden.has(node.id));
  let edges = Array.from(edgeMap.values()).filter(
    (edge) => !hidden.has(edge.source) && !hidden.has(edge.target) && !isReservedRow(edge.properties) && !namesHidden(edge.properties),
  );
  const truncated = nodes.length > nodeLimit || edges.length > edgeLimit;

  if (nodes.length > nodeLimit) nodes = nodes.slice(0, nodeLimit);
  if (edges.length > edgeLimit) edges = edges.slice(0, edgeLimit);

  return { nodes, edges, truncated };
}

// ── Channel registration ───────────────────────────────────────────────────────

/**
 * Register graph channels: query, expand.
 * Both require an open workspace.
 */
export function registerGraphChannels(
  registry: ReturnType<typeof createRegistry>,
): void {
  // ── graph.query ──────────────────────────────────────────────────────────────
  registry.register('graph.query', async (payload, deps, _ctx) => {
    const { cypher } = payload ?? {};
    if (deps.dbModule.getStatus().state !== 'open') throw new Error('No database is open');
    const rows = await runExplorerQuery(deps.dbModule, cypher);
    const hiddenNamespaces = await annotateNamespaceMembership(deps.dbModule, rows);
    return buildGraphQueryResult(rows, 500, 2000, hiddenNamespaces);
  }, {
    mutates: 'full', requiresWorkspace: true,
    category: 'graph',
  });

  // ── graph.expand ─────────────────────────────────────────────────────────────
  registry.register('graph.expand', async (payload, deps, _ctx) => {
    const { nodeId, nodeLabel, properties } = payload ?? {};
    if (deps.dbModule.getStatus().state !== 'open') throw new Error('No database is open');

    // Build a WHERE clause that matches the node by its primary key.
    const pkCol = getNodePrimaryKeyColumn(nodeLabel);
    let whereClause: string;
    if (pkCol && properties[pkCol] !== undefined) {
      const pkVal = properties[pkCol];
      whereClause = typeof pkVal === 'string'
        ? `n.${pkCol} = '${e(pkVal)}'`
        : `n.${pkCol} = ${pkVal}`;
    } else {
      // Fallback: try to match by all known properties (limited to first 3)
      // The `namespace` display property added by annotateNamespaceMembership
      // is not a column of a member table; the fallback must not match on it.
      const conditions = Object.entries(properties)
        .filter(([k]) => !(k === 'namespace' && MEMBER_NODE_TABLES.has(nodeLabel)))
        .slice(0, 3)
        .map(([k, v]) =>
          typeof v === 'string' ? `n.${k} = '${e(v)}'` : `n.${k} = ${v}`,
        );
      if (conditions.length === 0) throw new Error('Cannot expand node: no properties available');
      whereClause = conditions.join(' AND ');
    }

    const expandCypher = `MATCH (n:${nodeLabel})-[r]-(m) WHERE ${whereClause} RETURN n, r, m`;
    const rows = await deps.dbModule.runQuery(expandCypher);
    const hiddenNamespaces = await annotateNamespaceMembership(deps.dbModule, rows);
    return buildGraphQueryResult(rows, 500, 2000, hiddenNamespaces);
  }, {
    requiresWorkspace: true,
    category: 'graph',
  });
}
