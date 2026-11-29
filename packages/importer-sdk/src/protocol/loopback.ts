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
 * In-memory transport for `ria-importer/1`: two pipes, one per direction,
 * carrying the same bytes an importer process exchanges over its dedicated
 * pipes. The conformance kit and in-process runs use it; the importer host
 * process (plan WP7) replaces it with child-process pipes.
 */

import { PassThrough } from 'node:stream';
import type { ProtocolStreams } from './channel.js';
import { runImporterOperation, type HostOperationParams, type OperationReport } from './host.js';
import { serveImporter, type ImporterDefinition } from './importer.js';
import type { OperationKind } from './messages.js';

export interface LoopbackPair {
  /** The host reads importer output and writes importer input. */
  host: ProtocolStreams;
  importer: ProtocolStreams;
}

export function createLoopback(): LoopbackPair {
  const toImporter = new PassThrough();
  const toHost = new PassThrough();
  return {
    host: { input: toHost, output: toImporter },
    importer: { input: toImporter, output: toHost },
  };
}

/**
 * Run one operation of a definition in this process, through real frames.
 * The importer code shares the caller's process, so a hang or a crash is not
 * contained; the host process of WP7 provides that.
 */
export async function runInProcess<K extends OperationKind>(
  definition: ImporterDefinition,
  params: Omit<HostOperationParams<K>, 'streams'>,
): Promise<OperationReport> {
  const pair = createLoopback();
  const served = serveImporter(definition, pair.importer);
  const report = await runImporterOperation({ ...params, streams: pair.host });
  if (!report.needsKill) await served;
  return report;
}
