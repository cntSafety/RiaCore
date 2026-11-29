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
 * Workspace mutation revision and epoch (importer plug-in plan WP11,
 * proposal §3 step 4 and §6).
 *
 * A long-running operation (an import run, a migration preview, an approval)
 * captures `{ epoch, revision }` before it starts and checks it again before
 * it commits. The pair answers one question: has committed workspace content
 * changed since?
 *
 * - The **revision** counts committed mutations of the open workspace. The
 *   dispatcher advances it for every channel with `mutates` metadata; the
 *   trusted bulk paths that bypass the dispatcher (import runs, snapshot load,
 *   merge, cleanup and repair, the open-time conversions, and publication from
 *   WP12) advance it themselves. Revisions are workspace-wide (concept open
 *   question 9); scoping them per namespace is a later optimization.
 * - The **epoch** identifies one opened database handle. It changes whenever
 *   the DB module opens or closes a database, so a workspace switch, a reopen
 *   or a rebuild invalidates everything captured before it, whatever the
 *   revision numbers are.
 *
 * Advancing is conservative: a mutating channel advances the revision even
 * when its handler throws, because a failed handler may have changed content
 * before it failed. A spurious advance only makes a later check ask again; a
 * missed one would let a stale approval through.
 *
 * The state is process-local and kept per DB module, so every service that
 * holds the module reaches the same counter without new wiring. It is not
 * persisted: a restarted process starts a new epoch.
 */

import { randomUUID } from 'node:crypto';
import type { IDbModule } from '../db/db-module.js';
import { REVISION_OWNER } from '../db/exclusive-scope.js';

/** A captured position in the workspace's mutation history. */
export interface WorkspaceRevision {
  /** Identity of the opened database handle. */
  readonly epoch: string;
  /** Committed mutations in this epoch. */
  readonly revision: number;
}

export interface IWorkspaceRevisionTracker {
  /** The current position. */
  current(): WorkspaceRevision;
  /** Record one committed mutation; returns the new position. */
  advance(source: string): WorkspaceRevision;
  /** True when nothing was committed since `captured` and the epoch is the same. */
  isCurrent(captured: WorkspaceRevision): boolean;
  /** Sources of the advances of the current epoch, oldest first (bounded; for diagnostics and tests). */
  recentSources(): readonly string[];
}

type RevisionOwner = Pick<IDbModule, 'getGeneration'> | object;

interface TrackerState {
  generation: number | undefined;
  epoch: string;
  revision: number;
  sources: string[];
}

const MAX_SOURCES = 200;
const states = new WeakMap<object, TrackerState>();
/** Stands in for a missing DB module (test doubles that pass none). */
const NO_DB = {};

function generationOf(owner: RevisionOwner): number | undefined {
  const get = (owner as Pick<IDbModule, 'getGeneration'>).getGeneration;
  return typeof get === 'function' ? get.call(owner) : undefined;
}

/** The state of `owner`, moved to a new epoch when its DB handle changed. */
function stateOf(given: RevisionOwner | null | undefined): TrackerState {
  let owner: RevisionOwner = given !== null && (typeof given === 'object' || typeof given === 'function') ? given : NO_DB;
  // A facade onto an exclusive scope stands for its DB module (WP12).
  const real = (owner as { [REVISION_OWNER]?: RevisionOwner })[REVISION_OWNER];
  if (real) owner = real;
  const generation = generationOf(owner);
  let state = states.get(owner);
  if (!state || state.generation !== generation) {
    state = { generation, epoch: randomUUID(), revision: 0, sources: [] };
    states.set(owner, state);
  }
  return state;
}

/** The revision tracker of the workspace held by `dbModule`. */
export function workspaceRevisionTracker(dbModule: RevisionOwner | null | undefined): IWorkspaceRevisionTracker {
  return {
    current() {
      const state = stateOf(dbModule);
      return { epoch: state.epoch, revision: state.revision };
    },
    advance(source: string) {
      const state = stateOf(dbModule);
      state.revision += 1;
      state.sources.push(source);
      if (state.sources.length > MAX_SOURCES) state.sources.splice(0, state.sources.length - MAX_SOURCES);
      return { epoch: state.epoch, revision: state.revision };
    },
    isCurrent(captured: WorkspaceRevision) {
      const state = stateOf(dbModule);
      return captured.epoch === state.epoch && captured.revision === state.revision;
    },
    recentSources() {
      return [...stateOf(dbModule).sources];
    },
  };
}

/** Record one committed mutation of the workspace held by `dbModule`. */
export function advanceWorkspaceRevision(dbModule: RevisionOwner | null | undefined, source: string): WorkspaceRevision {
  return workspaceRevisionTracker(dbModule).advance(source);
}

/** The current position of the workspace held by `dbModule`. */
export function currentWorkspaceRevision(dbModule: RevisionOwner | null | undefined): WorkspaceRevision {
  return workspaceRevisionTracker(dbModule).current();
}
