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
 * The importer side of an importer host process (importer plug-in plan WP7).
 *
 * The core starts one process per operation and passes the `ria-importer/1`
 * frames over two dedicated pipes, separate from stdout and stderr:
 *
 * - descriptor 3 carries host → importer frames;
 * - descriptor 4 carries importer → host frames.
 *
 * `serveImporterProcess` is the whole body of a bundled importer entry
 * (`dist/importer.mjs`): it serves one operation of the definition over those
 * pipes and exits once the output is flushed. Stdout and stderr stay ordinary
 * text logs, which the host reads with a size limit.
 */

import * as net from 'node:net';
import { serveImporter, type ImporterDefinition, type ServeOptions } from '../protocol/importer.js';
import type { ProtocolStreams } from '../protocol/channel.js';

/** The descriptor the host writes frames to. */
export const HOST_TO_IMPORTER_FD = 3;
/** The descriptor the importer writes frames to. */
export const IMPORTER_TO_HOST_FD = 4;

/** Exit codes of an importer host process. */
export const IMPORTER_EXIT_CODES = {
  /** The operation ended (with any terminal message) and the output was flushed. */
  ok: 0,
  /** The process was started without the protocol pipes. */
  noPipes: 2,
  /** Importer code threw outside the operation (an uncaught exception or rejection). */
  uncaught: 70,
} as const;

/** How long the process waits for its output to flush before it exits anyway. */
const FLUSH_DEADLINE_MS = 5_000;

/** Open the protocol pipes; throws when the descriptors are not available. */
export function openProtocolPipes(): ProtocolStreams & { close(): void } {
  const input = new net.Socket({ fd: HOST_TO_IMPORTER_FD, readable: true, writable: false });
  let output: net.Socket;
  try {
    output = new net.Socket({ fd: IMPORTER_TO_HOST_FD, readable: false, writable: true });
  } catch (err) {
    input.destroy();
    throw err;
  }
  return {
    input,
    output,
    close() {
      input.destroy();
      output.destroy();
    },
  };
}

function waitForFlush(output: NodeJS.WritableStream & { writableFinished?: boolean; destroyed?: boolean }): Promise<void> {
  return new Promise<void>((resolve) => {
    if (output.writableFinished || output.destroyed) { resolve(); return; }
    const timer = setTimeout(resolve, FLUSH_DEADLINE_MS);
    timer.unref?.();
    const done = (): void => { clearTimeout(timer); resolve(); };
    output.once('finish', done);
    output.once('close', done);
    output.once('error', done);
  });
}

function describe(err: unknown): string {
  return err instanceof Error ? (err.stack ?? err.message) : String(err);
}

/**
 * Serve one operation of `definition` as an importer host process, then exit.
 * Call it once, at the top level of the bundled entry.
 */
export function serveImporterProcess(definition: ImporterDefinition, options: ServeOptions = {}): void {
  let pipes: ReturnType<typeof openProtocolPipes>;
  try {
    pipes = openProtocolPipes();
  } catch (err) {
    process.stderr.write(
      'This file is a RiaCore importer entry. RiaCore starts it as an importer host process with the ' +
      `ria-importer/1 pipes on descriptors ${HOST_TO_IMPORTER_FD} and ${IMPORTER_TO_HOST_FD}; ` +
      `they are not available here (${err instanceof Error ? err.message : String(err)}).\n`,
    );
    process.exitCode = IMPORTER_EXIT_CODES.noPipes;
    return;
  }

  // An exception outside the operation leaves the protocol in an unknown
  // state. Report it on stderr and exit; the host sees the pipe close without
  // a terminal message and fails the operation as a crash.
  const fatal = (kind: string) => (err: unknown): void => {
    try { process.stderr.write(`importer: ${kind}: ${describe(err)}\n`); } catch { /* stderr is gone */ }
    process.exit(IMPORTER_EXIT_CODES.uncaught);
  };
  process.on('uncaughtException', fatal('uncaught exception'));
  process.on('unhandledRejection', fatal('unhandled rejection'));

  void serveImporter(definition, pipes, options)
    .then(() => waitForFlush(pipes.output))
    .then(() => {
      // Close the handles so the host sees end-of-file on every platform, then
      // exit even if importer code left timers or handles behind.
      pipes.close();
      process.exitCode = IMPORTER_EXIT_CODES.ok;
      setImmediate(() => process.exit());
    });
}
