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
export interface DbStatus {
  state: 'closed' | 'open' | 'error';
  path?: string;
  error?: string;
  schemaVersion?: string;
  expectedSchemaVersion?: string;
  readOnly?: boolean;
  migrationNeeded?: boolean;
  warning?: string;
  /** The graph engine the open database runs on (state `open`). */
  engine?: DbEngineInfo;
}

/** Graph engine of an open database (RiaGraph, the only engine). */
export interface DbEngineInfo {
  name: 'riagraph';
  /** Version of the loaded RiaGraph binding, e.g. `0.36.0`. */
  version: string;
  /** The graph-engine.json the binding came from; absent for the default. */
  config?: string;
}
