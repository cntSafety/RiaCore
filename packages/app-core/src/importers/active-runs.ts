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
 * active-runs.ts — the import runs a process has in flight, per workspace
 * database (importer plug-in plan WP13).
 *
 * A run holds its reserved namespace (a staging namespace, or a Git update's
 * scratch namespace) from the moment it creates it until it is published or
 * discarded; a run awaiting the user's confirmation (decision D5) keeps
 * holding it. Two bulk paths consult the registry:
 *
 * - `app.cleanup` skips held namespaces instead of deleting them;
 * - an explicit snapshot load is refused while any run is held, because a
 *   load replaces the metamodel and source layers a running import has
 *   already written to (a namespace exclusion would not protect those).
 *
 * The registry is process-local and keyed per DB module, like the workspace
 * revision (WP11); a hold belongs to the epoch it was taken in, so a closed
 * or reopened database starts empty. Other processes cannot reach the
 * database meanwhile: the engine's file lock is the ownership (WP12).
 */

import type { IDbModule } from '../db/db-module.js';
import { currentWorkspaceRevision } from '../workspace/workspace-revision.js';

/** One held run. */
export interface ActiveRun {
  /** The reserved namespace the run writes. */
  namespace: string;
  /** The user namespace it publishes to (for a scratch run, the namespace it updates). */
  target: string;
  importerId: string;
  version: string;
  /** `running`, or `awaiting-confirmation` for a pending publication. */
  phase: 'running' | 'awaiting-confirmation';
  since: string;
  /**
   * Rows the run's batch writer has acknowledged so far. The run writes a
   * reserved namespace, which per-namespace statistics exclude, so this is
   * the only live progress a caller can see while it runs.
   */
  written: { concepts: number; relationships: number };
}

interface Hold extends ActiveRun {
  epoch: string;
}

type Owner = Pick<IDbModule, 'getGeneration'> | object;
const registries = new WeakMap<object, Map<symbol, Hold>>();

function registryOf(db: Owner): Map<symbol, Hold> {
  let map = registries.get(db);
  if (!map) { map = new Map(); registries.set(db, map); }
  return map;
}

/** A hold on a run; `update` changes its phase, `release` ends it (idempotent). */
export interface ActiveRunHandle {
  update(patch: Partial<Pick<ActiveRun, 'namespace' | 'phase' | 'written'>>): void;
  release(): void;
}

/** Register a run of `db`'s open workspace. */
export function holdActiveRun(db: Owner, run: Omit<ActiveRun, 'since' | 'written'>): ActiveRunHandle {
  const key = Symbol(run.namespace);
  const hold: Hold = {
    ...run,
    since: new Date().toISOString(),
    written: { concepts: 0, relationships: 0 },
    epoch: currentWorkspaceRevision(db).epoch,
  };
  registryOf(db).set(key, hold);
  return {
    update(patch) { Object.assign(hold, patch); },
    release() { registryOf(db).delete(key); },
  };
}

/** The runs held in the current epoch of `db`. Holds of an earlier epoch are dropped. */
export function activeRuns(db: Owner): ActiveRun[] {
  const epoch = currentWorkspaceRevision(db).epoch;
  const map = registryOf(db);
  const result: ActiveRun[] = [];
  for (const [key, hold] of map) {
    if (hold.epoch !== epoch) { map.delete(key); continue; }
    const { epoch: _epoch, ...run } = hold;
    result.push({ ...run, written: { ...run.written } });
  }
  return result;
}

/** Reserved namespaces held by runs of the current epoch. */
export function heldReservedNamespaces(db: Owner): Set<string> {
  return new Set(activeRuns(db).map((r) => r.namespace));
}

/** A message for an operation refused while runs are held, or null when none is. */
export function activeRunsRefusal(db: Owner, operation: string): string | null {
  const runs = activeRuns(db);
  if (runs.length === 0) return null;
  const names = runs.map((r) => `'${r.target}' (${r.phase})`).join(', ');
  return `${operation} is not possible while ${runs.length === 1 ? 'an import run is' : `${runs.length} import runs are`} ` +
    `in progress or awaiting confirmation: ${names}. Wait for the run to finish, or publish or discard it, then try again.`;
}
