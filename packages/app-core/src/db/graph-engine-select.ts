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
 * Picks the binding to open a workspace's database with, from the workspace's
 * graph-engine configuration (see graph-engine.ts): RiaGraph, from the binding
 * directory the configuration, `RIACORE_RIAGRAPH_MODULE` or the default lookup
 * names.
 */
import {
  type GraphEngineBinding,
  type RiaGraphBuildInfo,
  assertGraphEngineUsableInProcess,
  loadRiaGraph,
  primaryDbPath,
  resolveGraphEngineConfig,
} from './graph-engine.js';

export interface SelectedGraphEngine {
  binding: GraphEngineBinding;
  /** What to pass to `binding.Database` for the logical path `<workspace>/db`. */
  databasePath: string;
  /** Config file the selection came from; null for the default. */
  configSource: string | null;
  /** Directory of the loaded RiaGraph binding. */
  modulePath: string;
  buildInfo: RiaGraphBuildInfo | null;
}

/**
 * Resolve and load the engine for `logicalDbPath`. Throws when the
 * configuration is invalid or retired, when no binding is found, and
 * (GraphEngineProcessSwitchError) when the process has another binding loaded.
 */
export function selectGraphEngine(logicalDbPath: string): SelectedGraphEngine {
  const resolved = resolveGraphEngineConfig(logicalDbPath);
  // Before anything is loaded.
  assertGraphEngineUsableInProcess(logicalDbPath);
  const loaded = loadRiaGraph(resolved);
  return {
    binding: loaded.binding,
    databasePath: primaryDbPath(logicalDbPath),
    configSource: resolved.source,
    modulePath: loaded.modulePath,
    buildInfo: loaded.buildInfo,
  };
}
