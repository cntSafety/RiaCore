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
 * Messages of the importer protocol `ria-importer/1` (importer plug-in
 * proposal §3, plan WP6).
 *
 * Every frame carries one JSON object, the *envelope*:
 *
 *   { protocol, operationId, requestId, seq, type, body }
 *
 * - `protocol` is always `ria-importer/1`;
 * - `operationId` names the one operation the process serves;
 * - `requestId` names the request a message belongs to: the operation request
 *   for operation-level messages, the query for `query`/`rows`;
 * - `seq` increases by exactly one per message in each direction, from 1.
 *
 * The validators below check the envelope and the shape of each body cheaply.
 * They do not check batch content against a metamodel: that is the core's
 * boundary validation (plan WP8), which knows the registered schema.
 */

import type {
  ConceptBatch,
  RelationshipBatch,
  ImportDiagnostic,
  ImportProgress,
  ImportStats,
} from '@riacore/app-contracts';
import { IMPORTER_PROTOCOL } from '../manifest.js';

export { IMPORTER_PROTOCOL };

/** Longest `operationId`, `requestId` and query ID, in characters. */
export const MAX_ID_LENGTH = 200;

/** The operations one importer process can serve. */
export const OPERATION_KINDS = ['preflight', 'run', 'options', 'migrate', 'view'] as const;
export type OperationKind = (typeof OPERATION_KINDS)[number];

/** Limits the host announces in `initialize`; the harness honours them. */
export interface ProtocolLimits {
  /** Largest frame payload, in bytes, in either direction. */
  maxFrameBytes: number;
  /** Most items in one `concepts`, `relationships` or `changes` frame. */
  maxBatchItems: number;
  /** Largest payload of one batch frame, in bytes. */
  maxBatchBytes: number;
  /** How often the harness sends `heartbeat`; 0 disables it. */
  heartbeatIntervalMs: number;
}

export const DEFAULT_PROTOCOL_LIMITS: ProtocolLimits = {
  maxFrameBytes: 16 * 1024 * 1024,
  maxBatchItems: 2000,
  maxBatchBytes: 4 * 1024 * 1024,
  heartbeatIntervalMs: 0,
};

/** Batch flow-control credits: both a frame count and a byte count. */
export interface Credits {
  batches: number;
  bytes: number;
}

// ---------------------------------------------------------------------------
// Bodies, host → importer
// ---------------------------------------------------------------------------

export interface InitializeBody {
  /** The protocol versions the host speaks; today only `ria-importer/1`. */
  protocols: string[];
  operation: OperationKind;
  importer: { id: string; version: string };
  /** The validated runtime configuration. */
  config: Record<string, unknown>;
  /** Absolute workspace root. */
  workspaceRoot: string;
  /** Absolute source directory (`project_dir`), when the source has one. */
  projectDir?: string;
  /** Absolute path of the YAML mirror; provenance and logging only. */
  configPath?: string;
  /** Every set `path` property, resolved to an absolute path by the core. */
  resolvedPaths: Record<string, string>;
  /** A per-operation temporary directory the importer may write to. */
  tempDir?: string;
  /**
   * The parsed document of a flat legacy YAML configuration file, when the
   * run was started from one. An importer that kept its former file defaults
   * applies them to this document instead of to `config`; the core takes
   * namespace, source name and paths from `config` either way.
   */
  legacyConfig?: Record<string, unknown>;
  limits: ProtocolLimits;
}

/** How the run's schema is settled before any batch may be sent. */
export type RunSchemaMode = 'fixed' | 'generated';

export interface RunBody {
  /**
   * `fixed`: the host answers with `schemaAccepted` on its own.
   * `generated`: the importer sends one `metamodelExtension` first.
   */
  schema: RunSchemaMode;
  /**
   * The metamodel version this run writes (proposal §5): the namespace's
   * current version by default, or the version the user chose to update to.
   * It is one of the versions the manifest lists in `metamodel.writes`.
   * Absent from hosts before WP9; an importer then writes its newest version.
   */
  metamodelVersion?: number;
}

export interface PreflightBody { [key: string]: never }
export interface OptionsBody { property: string; params?: Record<string, unknown> }
export interface MigrateBody { fromVersion: number; toVersion: number; step: string; params?: Record<string, unknown> }
export interface ViewBody { viewId: string; params?: Record<string, unknown> }

export interface CreditBody extends Credits {
  /** Set when the credit returns a consumed batch frame. */
  ack?: { seq: number; written: number; dropped: number };
}

export interface CancelBody { reason?: string }
export interface SchemaAcceptedBody { schemaId: string; credits: Credits }
export interface SchemaRejectedBody { diagnostics: ImportDiagnostic[] }

export interface RowsBody {
  queryId: string;
  rows: Record<string, unknown>[];
  /** Token for the next page; `null` when this is the last page. */
  pageToken: string | null;
  readRevision?: number;
  /** Set when the query was refused or failed; `rows` is then empty. */
  error?: string;
}

// ---------------------------------------------------------------------------
// Bodies, importer → host
// ---------------------------------------------------------------------------

export interface ReadyBody {
  protocol: string;
  /** The operations this importer implements. */
  operations: OperationKind[];
}

export interface MetamodelExtensionBody { schema: Record<string, unknown> }

export interface QueryBody {
  queryId: string;
  cypher?: string;
  params?: Record<string, unknown>;
  /** Continue an earlier query from this page token. */
  pageToken?: string;
  pageSize?: number;
}

/** One change of a code migration step (proposal §6). */
export type MigrationChange =
  | { op: 'upsert'; concept: string; stablePath: string; attributes: Record<string, unknown> }
  | { op: 'delete'; stablePath: string }
  | { op: 'retype'; stablePath: string; concept: string }
  | { op: 'reidentify'; stablePath: string; newStablePath: string };

export interface ChangesBody { changes: MigrationChange[] }

export interface LogBody {
  level: 'debug' | 'info' | 'warn' | 'error';
  message: string;
  context?: Record<string, unknown>;
}

export interface ViewModelBody {
  nodes: Array<{ id: string; label?: string; source: { namespace?: string; stablePath: string } } & Record<string, unknown>>;
  edges: Array<{ id: string; from: string; to: string } & Record<string, unknown>>;
  groups?: Array<{ id: string; members: string[] } & Record<string, unknown>>;
}

/** The value a successful `run` reports. Counts are advisory: the host counts what it wrote. */
export interface RunResultValue {
  stats: ImportStats;
  parsedFiles?: string[];
  skippedElements?: Record<string, number>;
}

export interface ResultBody { value: unknown }
export interface ErrorBody { message: string; code?: string; diagnostics?: ImportDiagnostic[] }
export interface CancelledBody { reason?: string }

// ---------------------------------------------------------------------------
// Message map and envelope
// ---------------------------------------------------------------------------

export interface HostMessageBodies {
  initialize: InitializeBody;
  preflight: PreflightBody;
  run: RunBody;
  options: OptionsBody;
  migrate: MigrateBody;
  view: ViewBody;
  rows: RowsBody;
  credit: CreditBody;
  cancel: CancelBody;
  schemaAccepted: SchemaAcceptedBody;
  schemaRejected: SchemaRejectedBody;
}

export interface ImporterMessageBodies {
  ready: ReadyBody;
  query: QueryBody;
  viewModel: ViewModelBody;
  metamodelExtension: MetamodelExtensionBody;
  concepts: ConceptBatch;
  relationships: RelationshipBatch;
  changes: ChangesBody;
  progress: ImportProgress;
  log: LogBody;
  diagnostic: ImportDiagnostic;
  heartbeat: Record<string, never>;
  result: ResultBody;
  error: ErrorBody;
  cancelled: CancelledBody;
}

export type HostMessageType = keyof HostMessageBodies;
export type ImporterMessageType = keyof ImporterMessageBodies;

export interface Envelope<T extends string = string, B = unknown> {
  protocol: typeof IMPORTER_PROTOCOL;
  operationId: string;
  requestId: string;
  seq: number;
  type: T;
  body: B;
}

export type HostMessage = { [K in HostMessageType]: Envelope<K, HostMessageBodies[K]> }[HostMessageType];
export type ImporterMessage = { [K in ImporterMessageType]: Envelope<K, ImporterMessageBodies[K]> }[ImporterMessageType];

/** Batch frames: they need credit and are acknowledged. */
export const BATCH_TYPES: ReadonlySet<string> = new Set(['concepts', 'relationships', 'changes']);
/** Terminal frames: exactly one ends an operation. */
export const TERMINAL_TYPES: ReadonlySet<string> = new Set(['result', 'error', 'cancelled', 'viewModel']);
/** Chatter frames: bounded by the host's message budget. */
export const CHATTER_TYPES: ReadonlySet<string> = new Set(['progress', 'log', 'diagnostic', 'heartbeat']);

/**
 * The importer messages each operation admits, besides chatter, `error` and
 * `cancelled`, which every operation admits. A `view` ends with `viewModel`.
 */
export const OPERATION_MESSAGES: Record<OperationKind, ReadonlySet<ImporterMessageType>> = {
  preflight: new Set(['result']),
  run: new Set(['metamodelExtension', 'concepts', 'relationships', 'result']),
  options: new Set(['result']),
  migrate: new Set(['query', 'changes', 'result']),
  view: new Set(['query', 'viewModel']),
};

// ---------------------------------------------------------------------------
// Validation
// ---------------------------------------------------------------------------

/** A protocol failure: the peer must be stopped. */
export class ProtocolError extends Error {
  constructor(message: string, readonly code: string = 'protocol') {
    super(message);
    this.name = 'ProtocolError';
  }
}

const isObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);
const isString = (v: unknown): v is string => typeof v === 'string';
const isCount = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0;
const isNonEmptyString = (v: unknown): v is string => typeof v === 'string' && v.length > 0;

type BodyCheck = (body: Record<string, unknown>) => string | null;

const DIAGNOSTIC_LEVELS = new Set(['info', 'warning', 'error']);
const LOG_LEVELS = new Set(['debug', 'info', 'warn', 'error']);
const PROGRESS_PHASES = new Set(['parsing', 'metamodel', 'namespace', 'concepts', 'relationships', 'finalizing', 'skipped']);

function checkDiagnostic(d: unknown): string | null {
  if (!isObject(d)) return 'a diagnostic must be an object';
  if (!DIAGNOSTIC_LEVELS.has(d.level as string)) return 'diagnostic.level must be info, warning or error';
  if (!isString(d.message)) return 'diagnostic.message must be a string';
  if (d.source !== undefined && !isString(d.source)) return 'diagnostic.source must be a string';
  return null;
}

function checkCredits(b: Record<string, unknown>): string | null {
  return isCount(b.batches) && isCount(b.bytes) ? null : 'credits need non-negative integer batches and bytes';
}

function checkAttributes(v: unknown, where: string): string | null {
  return isObject(v) ? null : `${where} must be an object`;
}

const IMPORTER_BODY_CHECKS: Record<ImporterMessageType, BodyCheck> = {
  ready: (b) => (isString(b.protocol) && Array.isArray(b.operations) && b.operations.every((o) => (OPERATION_KINDS as readonly string[]).includes(o as string))
    ? null : 'ready needs a protocol and a list of known operations'),
  query: (b) => {
    if (!isNonEmptyString(b.queryId)) return 'query.queryId must be a non-empty string';
    if (b.cypher === undefined && b.pageToken === undefined) return 'query needs cypher or a pageToken';
    if (b.cypher !== undefined && !isString(b.cypher)) return 'query.cypher must be a string';
    if (b.pageToken !== undefined && !isString(b.pageToken)) return 'query.pageToken must be a string';
    if (b.params !== undefined && !isObject(b.params)) return 'query.params must be an object';
    if (b.pageSize !== undefined && !isCount(b.pageSize)) return 'query.pageSize must be a count';
    return null;
  },
  viewModel: (b) => (Array.isArray(b.nodes) && Array.isArray(b.edges) && (b.groups === undefined || Array.isArray(b.groups))
    ? null : 'viewModel needs nodes and edges arrays'),
  metamodelExtension: (b) => (isObject(b.schema) ? null : 'metamodelExtension.schema must be an object'),
  concepts: (b) => {
    if (!isNonEmptyString(b.concept)) return 'concepts.concept must be a non-empty string';
    if (!Array.isArray(b.items)) return 'concepts.items must be an array';
    for (let i = 0; i < b.items.length; i += 1) {
      const item = b.items[i] as Record<string, unknown>;
      if (!isObject(item)) return `concepts.items[${i}] must be an object`;
      if (!isNonEmptyString(item.stablePath)) return `concepts.items[${i}].stablePath must be a non-empty string`;
      const attrs = checkAttributes(item.attributes, `concepts.items[${i}].attributes`);
      if (attrs) return attrs;
    }
    return null;
  },
  relationships: (b) => {
    if (!isNonEmptyString(b.relationship)) return 'relationships.relationship must be a non-empty string';
    if (!Array.isArray(b.items)) return 'relationships.items must be an array';
    for (let i = 0; i < b.items.length; i += 1) {
      const item = b.items[i] as Record<string, unknown>;
      if (!isObject(item)) return `relationships.items[${i}] must be an object`;
      if (!isNonEmptyString(item.sourceStablePath) || !isNonEmptyString(item.targetStablePath)) {
        return `relationships.items[${i}] needs non-empty source and target stable paths`;
      }
      if (item.attributes !== undefined) {
        const attrs = checkAttributes(item.attributes, `relationships.items[${i}].attributes`);
        if (attrs) return attrs;
      }
    }
    return null;
  },
  changes: (b) => {
    if (!Array.isArray(b.changes)) return 'changes.changes must be an array';
    for (let i = 0; i < b.changes.length; i += 1) {
      const c = b.changes[i] as Record<string, unknown>;
      if (!isObject(c) || !isNonEmptyString(c.stablePath)) return `changes[${i}] needs a stablePath`;
      switch (c.op) {
        case 'upsert':
          if (!isNonEmptyString(c.concept)) return `changes[${i}].concept must be a non-empty string`;
          if (checkAttributes(c.attributes, 'attributes')) return `changes[${i}].attributes must be an object`;
          break;
        case 'delete':
          break;
        case 'retype':
          if (!isNonEmptyString(c.concept)) return `changes[${i}].concept must be a non-empty string`;
          break;
        case 'reidentify':
          if (!isNonEmptyString(c.newStablePath)) return `changes[${i}].newStablePath must be a non-empty string`;
          break;
        default:
          return `changes[${i}].op must be upsert, delete, retype or reidentify`;
      }
    }
    return null;
  },
  progress: (b) => {
    if (!PROGRESS_PHASES.has(b.phase as string)) return 'progress.phase is not a known phase';
    if (!isString(b.message)) return 'progress.message must be a string';
    if (b.current !== undefined && typeof b.current !== 'number') return 'progress.current must be a number';
    if (b.total !== undefined && typeof b.total !== 'number') return 'progress.total must be a number';
    return null;
  },
  log: (b) => {
    if (!LOG_LEVELS.has(b.level as string)) return 'log.level must be debug, info, warn or error';
    if (!isString(b.message)) return 'log.message must be a string';
    if (b.context !== undefined && !isObject(b.context)) return 'log.context must be an object';
    return null;
  },
  diagnostic: (b) => checkDiagnostic(b),
  heartbeat: () => null,
  result: (b) => ('value' in b ? null : 'result needs a value'),
  error: (b) => {
    if (!isString(b.message)) return 'error.message must be a string';
    if (b.diagnostics !== undefined) {
      if (!Array.isArray(b.diagnostics)) return 'error.diagnostics must be an array';
      for (const d of b.diagnostics) { const p = checkDiagnostic(d); if (p) return p; }
    }
    return null;
  },
  cancelled: (b) => (b.reason === undefined || isString(b.reason) ? null : 'cancelled.reason must be a string'),
};

const HOST_BODY_CHECKS: Record<HostMessageType, BodyCheck> = {
  initialize: (b) => {
    if (!Array.isArray(b.protocols) || !b.protocols.every(isString)) return 'initialize.protocols must be a list of strings';
    if (!(OPERATION_KINDS as readonly string[]).includes(b.operation as string)) return 'initialize.operation is unknown';
    if (!isObject(b.importer) || !isString(b.importer.id) || !isString(b.importer.version)) return 'initialize.importer needs id and version';
    if (!isObject(b.config)) return 'initialize.config must be an object';
    if (!isNonEmptyString(b.workspaceRoot)) return 'initialize.workspaceRoot must be a non-empty string';
    if (!isObject(b.resolvedPaths) || !Object.values(b.resolvedPaths).every(isString)) return 'initialize.resolvedPaths must map keys to strings';
    if (!isObject(b.limits)) return 'initialize.limits must be an object';
    const l = b.limits;
    if (!isCount(l.maxFrameBytes) || !isCount(l.maxBatchItems) || !isCount(l.maxBatchBytes) || !isCount(l.heartbeatIntervalMs)) {
      return 'initialize.limits need non-negative integer values';
    }
    for (const key of ['projectDir', 'configPath', 'tempDir'] as const) {
      if (b[key] !== undefined && !isString(b[key])) return `initialize.${key} must be a string`;
    }
    if (b.legacyConfig !== undefined && !isObject(b.legacyConfig)) return 'initialize.legacyConfig must be an object';
    return null;
  },
  preflight: () => null,
  run: (b) => {
    if (b.schema !== 'fixed' && b.schema !== 'generated') return 'run.schema must be fixed or generated';
    if (b.metamodelVersion !== undefined && !(Number.isInteger(b.metamodelVersion) && (b.metamodelVersion as number) >= 1)) {
      return 'run.metamodelVersion must be a positive integer';
    }
    return null;
  },
  options: (b) => (isNonEmptyString(b.property) ? null : 'options.property must be a non-empty string'),
  migrate: (b) => (isCount(b.fromVersion) && isCount(b.toVersion) && isString(b.step) ? null : 'migrate needs fromVersion, toVersion and step'),
  view: (b) => (isNonEmptyString(b.viewId) ? null : 'view.viewId must be a non-empty string'),
  rows: (b) => {
    if (!isNonEmptyString(b.queryId)) return 'rows.queryId must be a non-empty string';
    if (!Array.isArray(b.rows)) return 'rows.rows must be an array';
    if (b.pageToken !== null && !isString(b.pageToken)) return 'rows.pageToken must be a string or null';
    if (b.error !== undefined && !isString(b.error)) return 'rows.error must be a string';
    return null;
  },
  credit: (b) => {
    const p = checkCredits(b);
    if (p) return p;
    if (b.ack !== undefined) {
      const a = b.ack as Record<string, unknown>;
      if (!isObject(a) || !isCount(a.seq) || !isCount(a.written) || !isCount(a.dropped)) return 'credit.ack needs seq, written and dropped counts';
    }
    return null;
  },
  cancel: (b) => (b.reason === undefined || isString(b.reason) ? null : 'cancel.reason must be a string'),
  schemaAccepted: (b) => (isNonEmptyString(b.schemaId) && isObject(b.credits) && !checkCredits(b.credits) ? null : 'schemaAccepted needs a schemaId and credits'),
  schemaRejected: (b) => {
    if (!Array.isArray(b.diagnostics)) return 'schemaRejected.diagnostics must be an array';
    for (const d of b.diagnostics) { const p = checkDiagnostic(d); if (p) return p; }
    return null;
  },
};

function checkEnvelope(value: unknown, expectedOperationId: string | null): Envelope<string, Record<string, unknown>> {
  if (!isObject(value)) throw new ProtocolError('a frame must hold a JSON object');
  if (value.protocol !== IMPORTER_PROTOCOL) throw new ProtocolError(`unsupported protocol ${JSON.stringify(value.protocol)}`);
  if (!isNonEmptyString(value.operationId) || value.operationId.length > MAX_ID_LENGTH) {
    throw new ProtocolError(`operationId must be a non-empty string of at most ${MAX_ID_LENGTH} characters`);
  }
  if (expectedOperationId !== null && value.operationId !== expectedOperationId) {
    throw new ProtocolError(`message for operation ${value.operationId}, expected ${expectedOperationId}`);
  }
  if (!isString(value.requestId) || value.requestId.length > MAX_ID_LENGTH) {
    throw new ProtocolError(`requestId must be a string of at most ${MAX_ID_LENGTH} characters`);
  }
  if (!isCount(value.seq) || value.seq < 1) throw new ProtocolError('seq must be a positive integer');
  if (!isString(value.type)) throw new ProtocolError('type must be a string');
  if (!isObject(value.body)) throw new ProtocolError('body must be an object');
  return value as unknown as Envelope<string, Record<string, unknown>>;
}

/** Validate a message the importer sent (checked by the host). */
export function parseImporterMessage(value: unknown, operationId: string | null): ImporterMessage {
  const env = checkEnvelope(value, operationId);
  const check = (IMPORTER_BODY_CHECKS as Record<string, BodyCheck | undefined>)[env.type];
  if (!check) throw new ProtocolError(`unknown importer message type ${JSON.stringify(env.type)}`);
  const problem = check(env.body);
  if (problem) throw new ProtocolError(`invalid ${env.type}: ${problem}`);
  return env as unknown as ImporterMessage;
}

/** Validate a message the host sent (checked by the harness). */
export function parseHostMessage(value: unknown, operationId: string | null): HostMessage {
  const env = checkEnvelope(value, operationId);
  const check = (HOST_BODY_CHECKS as Record<string, BodyCheck | undefined>)[env.type];
  if (!check) throw new ProtocolError(`unknown host message type ${JSON.stringify(env.type)}`);
  const problem = check(env.body);
  if (problem) throw new ProtocolError(`invalid ${env.type}: ${problem}`);
  return env as unknown as HostMessage;
}
