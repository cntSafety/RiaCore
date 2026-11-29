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
/** `ria-importer/1`: messages, framing, the importer harness and the host session. */

export * from './messages.js';
export { encodeFrame, encodeJsonFrame, FrameDecoder, FRAME_HEADER_BYTES } from './framing.js';
export type { DecodedFrame } from './framing.js';
export { ProtocolChannel, ENVELOPE_OVERHEAD_BYTES } from './channel.js';
export type { ProtocolStreams, ChannelEvents } from './channel.js';
export {
  defineImporter,
  isImporterDefinition,
  definitionOperations,
  serveImporter,
  CancelledError,
  SchemaRejectedError,
} from './importer.js';
export type {
  ImporterDefinition,
  ImporterLogger,
  OperationContext,
  RunContext,
  RunReturn,
  MigrateContext,
  OptionsContext,
  ViewContext,
  QueryingContext,
  QueryOptions,
  WriteTotals,
  ServeOptions,
} from './importer.js';
export { runImporterOperation, DEFAULT_HOST_LIMITS } from './host.js';
export type {
  HostLimits,
  HostHandlers,
  HostOperationParams,
  OperationOutcome,
  OperationReport,
  FailureReason,
  BatchReceipt,
  SchemaDecision,
} from './host.js';
export { createLoopback, runInProcess } from './loopback.js';
export type { LoopbackPair } from './loopback.js';
