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
 * read-only-query.ts — the read-only query gate and its budgets (importer
 * plug-in plan WP19; proposal §8 "Level 1: declarative views", §11 "View
 * queries", §14 "View tests").
 *
 * Contributed queries (Level 1 views, later migration steps) never run through
 * `IDbModule.runQuery`. They run here, behind three layers, each of which
 * refuses on its own:
 *
 * 1. **`validateReadOnlyCypher`**, a conservative static classifier: a
 *    tokenizer (strings, backtick names, comments, parameters) and a clause
 *    and keyword allowlist (MATCH, OPTIONAL MATCH, WHERE, WITH, UNWIND,
 *    RETURN, ORDER BY, SKIP, LIMIT, UNION, CASE, EXISTS/COUNT subqueries),
 *    an allowlist of pure functions, one statement only, ending in RETURN.
 *    Anything it cannot classify is refused.
 * 2. **An independent side-effect guard** (`sideEffectProblem`) refuses
 *    separators and side-effect statements even when the classifier is faulty.
 * 3. **The engine** (`engine-read-only-bounded`): one prepared statement inside
 *    a read-only transaction on its own connection, with a
 *    native token owning cumulative allocation-volume/work ceilings,
 *    cancellation and independently enforced graph/file-effect restrictions.
 *    A successful statement must leave its transaction open.
 *
 * Qualification is per database handle: versioned native capabilities and
 * behavior probes for write/effect preparation, allocation/work exhaustion,
 * pre-cancellation and expired token refusal. A binding without those
 * controls fails closed; ordinary trusted DB operations are unaffected.
 *
 * Budgets: the engine timeout stops native work ("Interrupted"); rows are
 * fetched one by one and the query stops at its row or byte budget; a query
 * without a top-level LIMIT gets `LIMIT maxRows + 1`, so the engine never
 * materializes more than one row over the budget; a gate admits a bounded
 * number of concurrent and queued queries and refuses the rest. Caller/DB
 * lifetime cancellation interrupts the owned native token, and cleanup waits
 * for its work/cursor to settle before closing the scope/connection. Allocation
 * accounting conservatively charges native buffers and value/bridge payloads;
 * it is not a hard RSS/compiler/database-cache ceiling.
 * Queries may read the whole workspace graph (proposal §8, accepted limitation).
 */

import type { DbEngineInfo } from '@riacore/app-contracts';
import type { IDbModule } from './db-module.js';
import type { GraphConnection, GraphQueryResult, GraphRow, GraphReadOnlyQueryLimits } from './graph-engine.js';
import { DB_SCHEMA_VERSION_TABLE } from './schema.js';

// ── Budgets ─────────────────────────────────────────────────────────────────

export interface ReadOnlyQueryBudget {
  /** Engine query timeout, also the deadline for fetching rows. */
  timeoutMs: number;
  /** Rows a query may return; one more fails it. */
  maxRows: number;
  /** Approximate bytes of the returned rows (their JSON form). */
  maxBytes: number;
  /** Queries one gate runs at the same time. */
  maxConcurrent: number;
  /** Queries one gate lets wait; more are refused as busy. */
  maxQueued: number;
  /** Characters of the statement. */
  maxStatementLength: number;
  /** Approximate bytes of the parameters (their JSON form). */
  maxParamBytes: number;
  /** Cumulative native allocation volume, including buffers and value/bridge payloads. Not RSS. */
  maxAllocationBytes: number;
  /** Native operator/scalar/materialization work-unit ceiling, independent of returned row count. */
  maxWorkUnits: number;
}

/**
 * Defaults (plan decision default for proposal §15 Q5: measured defaults,
 * recorded in the WP19 evidence). A gate's callers may lower the per-query
 * values; nothing raises them above the gate's.
 */
export const DEFAULT_READ_ONLY_QUERY_BUDGET: Readonly<ReadOnlyQueryBudget> = Object.freeze({
  timeoutMs: 10_000,
  maxRows: 10_000,
  maxBytes: 16 * 1024 * 1024,
  maxConcurrent: 2,
  maxQueued: 16,
  maxStatementLength: 64 * 1024,
  maxParamBytes: 1024 * 1024,
  maxAllocationBytes: 512 * 1024 * 1024,
  maxWorkUnits: 1_000_000,
});

// ── Errors ──────────────────────────────────────────────────────────────────

export type ReadOnlyQueryErrorCode =
  | 'READ_ONLY_QUERY_REFUSED'
  | 'READ_ONLY_QUERY_BUDGET'
  | 'READ_ONLY_QUERY_UNSUPPORTED'
  | 'READ_ONLY_QUERY_FAULT'
  | 'READ_ONLY_QUERY_CANCELLED'
  | 'READ_ONLY_QUERY_FAILED';

export class ReadOnlyQueryError extends Error {
  constructor(
    readonly code: ReadOnlyQueryErrorCode,
    message: string,
    readonly details: { problems?: string[]; budget?: 'timeout' | 'rows' | 'bytes' | 'busy' | 'statement' | 'params' | 'memory' | 'work' } = {},
  ) {
    super(message);
    this.name = 'ReadOnlyQueryError';
    Object.setPrototypeOf(this, ReadOnlyQueryError.prototype);
  }

  static is(err: unknown, code?: ReadOnlyQueryErrorCode): err is ReadOnlyQueryError {
    const c = (err as { code?: unknown } | null)?.code;
    return typeof c === 'string' && c.startsWith('READ_ONLY_QUERY_') && (code === undefined || c === code);
  }
}

// ── Layer 1: static classifier ──────────────────────────────────────────────

type TokenKind = 'word' | 'backtick' | 'string' | 'number' | 'param' | 'punct';

interface Token {
  kind: TokenKind;
  text: string;
  /** Upper-case text of a word. */
  upper: string;
  /** Bracket depth before the token. */
  depth: number;
}

/** Clause and operator keywords a read-only query may use. */
const ALLOWED_KEYWORDS = new Set([
  'MATCH', 'OPTIONAL', 'WHERE', 'WITH', 'RETURN', 'UNWIND', 'ORDER', 'BY', 'SKIP', 'LIMIT', 'UNION', 'ALL',
  'DISTINCT', 'AS', 'ASC', 'ASCENDING', 'DESC', 'DESCENDING', 'AND', 'OR', 'XOR', 'NOT', 'IN', 'IS', 'NULL',
  'TRUE', 'FALSE', 'CASE', 'WHEN', 'THEN', 'ELSE', 'END', 'STARTS', 'ENDS', 'CONTAINS', 'EXISTS', 'COUNT',
  'SHORTEST',
]);

/**
 * Keywords of statements and clauses that write, change state or reach
 * outside the graph. Refused anywhere outside strings and backtick names,
 * also as property or label names (conservative).
 */
const FORBIDDEN_KEYWORDS = new Set([
  'CREATE', 'MERGE', 'SET', 'DELETE', 'DETACH', 'REMOVE', 'DROP', 'ALTER', 'CALL', 'YIELD', 'LOAD', 'COPY',
  'EXPORT', 'IMPORT', 'ATTACH', 'USE', 'INSTALL', 'UNINSTALL', 'BEGIN', 'COMMIT', 'ROLLBACK', 'CHECKPOINT',
  'TRANSACTION', 'FOREACH', 'PROFILE', 'EXPLAIN', 'PROJECT',
]);

/** Keywords that start a clause at the top level. */
const CLAUSE_STARTS = new Set(['MATCH', 'OPTIONAL', 'UNWIND', 'WITH', 'RETURN']);

/** Keywords after which a variable, alias or expression may follow. */
const EXPRESSION_PRECEDERS = new Set([
  'RETURN', 'WITH', 'WHERE', 'BY', 'UNWIND', 'SKIP', 'LIMIT', 'AS', 'AND', 'OR', 'XOR', 'NOT', 'IN', 'IS',
  'WHEN', 'THEN', 'ELSE', 'CASE', 'DISTINCT', 'CONTAINS', 'ALL', 'SHORTEST',
]);

/**
 * Pure scalar and aggregate functions (lower case). Anything else followed by
 * `(` is refused, so an unknown procedure or a stateful function such as
 * `nextval` cannot be called.
 */
const ALLOWED_FUNCTIONS = new Set([
  // aggregates
  'count', 'sum', 'avg', 'min', 'max', 'collect',
  // graph
  'id', 'label', 'labels', 'nodes', 'rels', 'relationships', 'properties', 'length', 'cost', 'is_trail', 'is_acyclic',
  // conditional, casting
  'coalesce', 'ifnull', 'nullif', 'cast', 'typeof', 'to_string', 'tostring', 'to_int64', 'to_int32', 'to_double', 'to_float',
  'to_boolean', 'tointeger', 'tofloat', 'toboolean', 'date', 'timestamp', 'interval', 'date_part', 'datepart',
  // strings
  'lower', 'upper', 'tolower', 'toupper', 'lcase', 'ucase', 'trim', 'ltrim', 'rtrim', 'substring', 'substr', 'left',
  'right', 'concat', 'contains', 'starts_with', 'ends_with', 'prefix', 'suffix', 'size', 'string_split', 'split_part',
  'reverse', 'replace', 'repeat', 'lpad', 'rpad', 'instr', 'strpos', 'position', 'regexp_matches', 'array_to_string',
  // lists
  'range', 'list_creation', 'list_concat', 'list_cat', 'list_append', 'list_prepend', 'list_contains', 'list_has',
  'list_element', 'list_extract', 'list_slice', 'list_sort', 'list_reverse_sort', 'list_distinct', 'list_unique',
  'list_position', 'list_sum', 'list_product', 'list_any_value', 'list_to_string', 'head', 'tail', 'last', 'keys',
  // maths
  'abs', 'ceil', 'ceiling', 'floor', 'round', 'sqrt', 'sign', 'log', 'log2', 'log10', 'ln', 'exp', 'pow', 'power',
  'pi', 'least', 'greatest',
]);

/** Single-character punctuation the classifier accepts. */
const PUNCTUATION = new Set(['(', ')', '[', ']', '{', '}', ',', '.', ':', '|', '+', '-', '*', '/', '%', '^', '=', '<', '>', '!', '~']);

const isWordStart = (c: string) => /[A-Za-z_]/.test(c);
const isWordChar = (c: string) => /[A-Za-z0-9_]/.test(c);
const isDigit = (c: string) => c >= '0' && c <= '9';

function tokenize(statement: string, problems: string[]): Token[] {
  const tokens: Token[] = [];
  const stack: string[] = [];
  const closer: Record<string, string> = { ')': '(', ']': '[', '}': '{' };
  let i = 0;
  const push = (kind: TokenKind, text: string) => tokens.push({ kind, text, upper: kind === 'word' ? text.toUpperCase() : '', depth: stack.length });
  while (i < statement.length) {
    const c = statement[i];
    if (c === ' ' || c === '\t' || c === '\r' || c === '\n') { i += 1; continue; }
    if (c === '/' && statement[i + 1] === '/') {
      const end = statement.indexOf('\n', i);
      i = end < 0 ? statement.length : end + 1;
      continue;
    }
    if (c === '/' && statement[i + 1] === '*') {
      const end = statement.indexOf('*/', i + 2);
      if (end < 0) { problems.push('an unterminated comment'); return tokens; }
      i = end + 2;
      continue;
    }
    if (c === '\'' || c === '"') {
      let j = i + 1;
      while (j < statement.length && statement[j] !== c) j += statement[j] === '\\' ? 2 : 1;
      if (j >= statement.length) { problems.push('an unterminated string'); return tokens; }
      push('string', statement.slice(i, j + 1));
      i = j + 1;
      continue;
    }
    if (c === '`') {
      const end = statement.indexOf('`', i + 1);
      if (end < 0) { problems.push('an unterminated backtick name'); return tokens; }
      push('backtick', statement.slice(i, end + 1));
      i = end + 1;
      continue;
    }
    if (c === '$') {
      let j = i + 1;
      while (j < statement.length && isWordChar(statement[j])) j += 1;
      if (j === i + 1) { problems.push('a "$" without a parameter name'); return tokens; }
      push('param', statement.slice(i, j));
      i = j;
      continue;
    }
    if (isDigit(c)) {
      let j = i + 1;
      while (j < statement.length && isDigit(statement[j])) j += 1;
      // A fraction, but not the `..` of a range (`*1..3`).
      if (statement[j] === '.' && isDigit(statement[j + 1] ?? '')) { j += 1; while (j < statement.length && isDigit(statement[j])) j += 1; }
      if ((statement[j] === 'e' || statement[j] === 'E') && /[0-9+-]/.test(statement[j + 1] ?? '')) {
        j += 2;
        while (j < statement.length && isDigit(statement[j])) j += 1;
      }
      if (isWordStart(statement[j] ?? '')) { problems.push(`a malformed number at offset ${i}`); return tokens; }
      push('number', statement.slice(i, j));
      i = j;
      continue;
    }
    if (isWordStart(c)) {
      let j = i + 1;
      while (j < statement.length && isWordChar(statement[j])) j += 1;
      push('word', statement.slice(i, j));
      i = j;
      continue;
    }
    if (c === ';') { problems.push('more than one statement (";")'); return tokens; }
    if (PUNCTUATION.has(c)) {
      if (c === ')' || c === ']' || c === '}') {
        if (stack.pop() !== closer[c]) { problems.push(`an unbalanced "${c}"`); return tokens; }
        push('punct', c);
      } else {
        push('punct', c);
        if (c === '(' || c === '[' || c === '{') stack.push(c);
      }
      i += 1;
      continue;
    }
    problems.push(`the character ${JSON.stringify(c)} (U+${c.codePointAt(0)!.toString(16).toUpperCase().padStart(4, '0')}) at offset ${i}`);
    return tokens;
  }
  if (stack.length > 0) problems.push(`an unclosed "${stack[stack.length - 1]}"`);
  return tokens;
}

export type ReadOnlyCypherValidation =
  | {
    ok: true;
    /** A LIMIT applies to the whole result (after the last top-level RETURN, without UNION). */
    hasTopLevelLimit: boolean;
    hasUnion: boolean;
  }
  | { ok: false; problems: string[] };

/**
 * Classify a statement as a read-only query, conservatively: every token must
 * be classified by the allowlists, otherwise the statement is refused with
 * the reasons. Never throws.
 */
export function validateReadOnlyCypher(statement: string, maxLength = DEFAULT_READ_ONLY_QUERY_BUDGET.maxStatementLength): ReadOnlyCypherValidation {
  if (typeof statement !== 'string' || statement.trim() === '') return { ok: false, problems: ['the statement is empty'] };
  if (statement.length > maxLength) return { ok: false, problems: [`the statement has ${statement.length} characters; at most ${maxLength} are allowed`] };
  const problems: string[] = [];
  const tokens = tokenize(statement, problems);
  if (problems.length > 0) return { ok: false, problems: problems.map((p) => `cannot classify ${p}`) };
  if (tokens.length === 0) return { ok: false, problems: ['the statement has no clause'] };
  const first = tokens[0];
  if (first.kind !== 'word' || !CLAUSE_STARTS.has(first.upper)) {
    problems.push(`a read-only query starts with MATCH, OPTIONAL MATCH, UNWIND, WITH or RETURN, not ${JSON.stringify(first.text)}`);
  }
  let lastTopClause = '';
  let hasUnion = false;
  let limitAfterLastReturn = false;
  tokens.forEach((t, index) => {
    const prev = tokens[index - 1];
    const next = tokens[index + 1];
    if (t.kind === 'backtick' && next?.kind === 'punct' && next.text === '(') {
      problems.push(`${t.text} cannot be called (a function name must not be quoted)`);
      return;
    }
    if (t.kind !== 'word') return;
    if (FORBIDDEN_KEYWORDS.has(t.upper)) {
      problems.push(`${JSON.stringify(t.text)} is not allowed in a read-only query`);
      return;
    }
    if (t.depth === 0) {
      const isStartsWith = t.upper === 'WITH' && prev?.kind === 'word' && (prev.upper === 'STARTS' || prev.upper === 'ENDS');
      if (CLAUSE_STARTS.has(t.upper) && !isStartsWith && !(t.upper === 'MATCH' && prev?.upper === 'OPTIONAL')) {
        lastTopClause = t.upper;
        limitAfterLastReturn = false;
      }
      if (t.upper === 'UNION') { hasUnion = true; lastTopClause = 'UNION'; }
      if (t.upper === 'LIMIT' && lastTopClause === 'RETURN') limitAfterLastReturn = true;
    }
    const afterPunct = (s: string) => prev?.kind === 'punct' && prev.text === s;
    if (afterPunct('.') || afterPunct(':') || afterPunct('|')) return; // property, label or relationship type name
    if (next?.kind === 'punct' && next.text === ':') return; // variable before a label, or a map key
    if (next?.kind === 'punct' && next.text === '(' && !ALLOWED_KEYWORDS.has(t.upper)) {
      if (!ALLOWED_FUNCTIONS.has(t.text.toLowerCase())) problems.push(`the function ${JSON.stringify(t.text)} is not on the read-only allowlist`);
      return;
    }
    if (ALLOWED_KEYWORDS.has(t.upper)) return;
    // A variable or alias: never directly after an unknown bare word.
    if (prev?.kind === 'word' && !EXPRESSION_PRECEDERS.has(prev.upper)) {
      problems.push(`cannot classify ${JSON.stringify(t.text)} after ${JSON.stringify(prev.text)}`);
    }
  });
  if (!tokens.some((t) => t.kind === 'word' && t.depth === 0 && t.upper === 'RETURN')) problems.push('a read-only query must RETURN its result');
  else if (lastTopClause !== 'RETURN') problems.push('a read-only query must end with its RETURN clause');
  if (problems.length > 0) return { ok: false, problems: [...new Set(problems)] };
  return { ok: true, hasTopLevelLimit: limitAfterLastReturn && !hasUnion, hasUnion };
}

// ── Layer 2: independent side-effect guard ──────────────────────────────────

/** Strings, backtick names and comments, scanned left to right (whichever starts first). */
const LITERALS_AND_COMMENTS = /'(?:[^'\\]|\\[\s\S])*'|"(?:[^"\\]|\\[\s\S])*"|`[^`]*`|\/\*[\s\S]*?\*\/|\/\/[^\n]*/g;
const SIDE_EFFECT_WORDS = /\b(EXPORT|COPY|LOAD|ATTACH|DETACH|USE|INSTALL|UNINSTALL|IMPORT|CALL|CHECKPOINT|BEGIN|COMMIT|ROLLBACK|TRANSACTION|CREATE|MERGE|SET|DELETE|REMOVE|DROP|ALTER|FOREACH|NEXTVAL|SETVAL)\b/i;

/**
 * A second, deliberately simple check that does not share code with the
 * validator: it removes strings, backtick names and comments and refuses a
 * statement separator or any keyword of a statement kind with an effect the
 * engine's read-only transaction does not stop (files written or read, the
 * transaction ended), plus the graph writes themselves. Returns the problem,
 * or null.
 */
export function sideEffectProblem(statement: string): string | null {
  const bare = statement.replace(LITERALS_AND_COMMENTS, ' ');
  if (bare.includes(';')) return 'the statement contains a statement separator (";")';
  const m = SIDE_EFFECT_WORDS.exec(bare);
  return m ? `the statement contains ${JSON.stringify(m[1])}, which a read-only query must not use` : null;
}

// ── Layer 3: engine read-only transaction ───────────────────────────────────

export type ReadOnlyQueryMode = 'engine-read-only-bounded';

export interface ReadOnlyQueryQualification {
  mode: ReadOnlyQueryMode | null;
  /** The engine and its version, as the database reports it. */
  engine: string;
  /** Why the mode is unsupported. */
  problem?: string;
}

/** A write that changes nothing even if an engine let it through. */
const QUALIFICATION_PROBE = `MATCH (sv:${DB_SCHEMA_VERSION_TABLE}) WHERE 1 = 0 SET sv.schema_version = sv.schema_version`;
const READ_ONLY_REFUSAL = /read-only transaction/i;

async function run(conn: GraphConnection, statement: string): Promise<void> {
  const raw = await conn.query(statement);
  for (const r of Array.isArray(raw) ? raw : [raw]) await r.close();
}

function describeEngine(engine: DbEngineInfo | null): string {
  if (!engine) return 'unknown engine';
  return `${engine.name} ${engine.version}`;
}

function cancelled(): ReadOnlyQueryError {
  return new ReadOnlyQueryError('READ_ONLY_QUERY_CANCELLED', 'The query was cancelled.');
}

function combineSignals(...signals: Array<AbortSignal | undefined>): AbortSignal | undefined {
  const present = signals.filter((signal): signal is AbortSignal => signal !== undefined);
  return present.length === 0 ? undefined : present.length === 1 ? present[0] : AbortSignal.any(present);
}

/** A real wall-clock interrupt, also for pending native preparation and fetching. */
function startDeadline(timeoutMs: number): { expires: number; signal: AbortSignal; close(): void } {
  const expires = Date.now() + timeoutMs;
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const schedule = () => {
    const remaining = expires - Date.now();
    if (remaining <= 0) controller.abort();
    else timer = setTimeout(schedule, Math.min(remaining, 2_147_483_647));
  };
  schedule();
  return { expires, signal: controller.signal, close() { if (timer !== undefined) clearTimeout(timer); } };
}

/** Never release/close a native scope before its awaited work and cursor settle. */
async function nativeScope<T>(
  conn: GraphConnection,
  limits: GraphReadOnlyQueryLimits,
  signal: AbortSignal | undefined,
  fn: (token: bigint) => Promise<T>,
  allowEndedTransaction = false,
): Promise<T> {
  if (signal?.aborted) throw cancelled();
  await run(conn, 'BEGIN TRANSACTION READ ONLY');
  let token: bigint | undefined;
  let value: T | undefined;
  let failure: unknown;
  let scopeEnded = true;
  let transactionOpen = true;
  const interrupt = () => {
    try { if (token !== undefined) conn.cancelReadOnlyQuery!(token); }
    catch (err) { failure ??= err; } // Never throw out of an AbortSignal event handler.
  };
  try {
    token = conn.beginReadOnlyQuery!(limits);
    if (typeof token !== 'bigint') throw new ReadOnlyQueryError('READ_ONLY_QUERY_FAULT', 'The engine returned no bounded-query token.');
    signal?.addEventListener('abort', interrupt, { once: true });
    if (signal?.aborted) { interrupt(); throw cancelled(); }
    value = await fn(token);
    if (signal?.aborted) throw cancelled();
  } catch (err) {
    failure = err;
  } finally {
    signal?.removeEventListener('abort', interrupt);
    if (token !== undefined) {
      try { scopeEnded = conn.endReadOnlyQuery!(token); } catch (err) { failure ??= err; scopeEnded = false; }
    }
    try { await run(conn, 'ROLLBACK'); } catch { transactionOpen = false; }
  }
  if (failure !== undefined) throw failure;
  if (!scopeEnded || (!transactionOpen && !allowEndedTransaction)) {
    throw new ReadOnlyQueryError('READ_ONLY_QUERY_FAULT', 'The bounded read-only scope or transaction ended inside the query; its result is discarded.');
  }
  return value as T;
}

async function executeProbe(conn: GraphConnection, statement: string): Promise<void> {
  const prepared = await conn.prepare(statement);
  if (!prepared.isSuccess()) throw new Error(prepared.getErrorMessage());
  const raw = await conn.execute(prepared, {});
  for (const result of Array.isArray(raw) ? raw : [raw]) {
    try {
      if (!result.hasNext || !result.getNext) throw new Error('the engine offers no bounded row iterator');
      while (result.hasNext()) await result.getNext();
    } finally { await result.close(); }
  }
}

async function qualifyOn(conn: GraphConnection, engine: DbEngineInfo | null, signal?: AbortSignal): Promise<ReadOnlyQueryQualification> {
  const name = describeEngine(engine);
  const unsupported = (problem: string): ReadOnlyQueryQualification => ({ mode: null, engine: name, problem });
  let capabilities;
  try { capabilities = conn.getReadOnlyQueryCapabilities?.(); }
  catch (err) { return unsupported(`cannot read native execution capabilities (${errorText(err)})`); }
  if (typeof conn.setQueryTimeout !== 'function') return unsupported('the engine connection offers no query timeout');
  if (!capabilities || capabilities.version !== 1
    || !['allocationVolume', 'workUnits', 'cancellation', 'graphReadOnly', 'noFileEffects'].every((key) => capabilities[key as keyof typeof capabilities] === true)
    || !conn.beginReadOnlyQuery || !conn.cancelReadOnlyQuery || !conn.endReadOnlyQuery) {
    return unsupported('the engine lacks bounded read-only allocation, work, cancellation or side-effect controls');
  }
  const limits = { maxAllocationBytes: DEFAULT_READ_ONLY_QUERY_BUDGET.maxAllocationBytes, maxWorkUnits: DEFAULT_READ_ONLY_QUERY_BUDGET.maxWorkUnits };
  try {
    conn.setQueryTimeout(1000);
    conn.setMaxNumThreadForExec?.(1);
    // Prepare only: a faulty engine must never execute the write/file-effect probes.
    await nativeScope(conn, limits, signal, async () => {
      for (const statement of [QUALIFICATION_PROBE, "EXPORT DATABASE '__ria_forbidden_probe__'", "LOAD FROM '__ria_forbidden_probe__' RETURN *", 'COMMIT', 'CALL show_tables() RETURN *']) {
        let message = '';
        try {
          const prepared = await conn.prepare(statement);
          if (prepared.isSuccess()) throw new ReadOnlyQueryError('READ_ONLY_QUERY_FAULT', `the engine prepared a write or side effect (${statement})`);
          message = prepared.getErrorMessage();
        } catch (err) {
          if (ReadOnlyQueryError.is(err)) throw err;
          message = errorText(err);
        }
        if (!READ_ONLY_REFUSAL.test(message) && !/READ_ONLY_QUERY_EFFECT/.test(message)) throw new Error(`the engine refused the side-effect probe for another reason (${message})`);
      }
    });
    for (const probe of [
      { limits: { ...limits, maxAllocationBytes: 1 }, statement: "RETURN repeat('x', 65536) AS probe", code: 'READ_ONLY_QUERY_MEMORY' },
      { limits: { ...limits, maxWorkUnits: 1 }, statement: 'RETURN 1 AS probe', code: 'READ_ONLY_QUERY_WORK' },
    ]) {
      await nativeScope(conn, probe.limits, signal, async () => {
        let refused = false;
        try { await executeProbe(conn, probe.statement); } catch (err) { if (!errorText(err).includes(probe.code)) throw err; refused = true; }
        if (!refused) throw new Error(`the engine did not enforce ${probe.code}`);
      }, true);
    }
    let finishedToken: bigint | undefined;
    await nativeScope(conn, limits, signal, async (token) => {
      finishedToken = token;
      if (!conn.cancelReadOnlyQuery!(token)) throw new Error('the engine did not accept cancellation of its active token');
      let refused = false;
      try { await executeProbe(conn, 'RETURN 1 AS probe'); } catch (err) { if (!errorText(err).includes('READ_ONLY_QUERY_CANCELLED')) throw err; refused = true; }
      if (!refused) throw new Error('the engine executed a pre-cancelled query');
    }, true);
    if (conn.cancelReadOnlyQuery(finishedToken!)) throw new Error('the engine accepted a completed cancellation token');
    return { mode: 'engine-read-only-bounded', engine: name };
  } catch (err) {
    if (signal?.aborted || ReadOnlyQueryError.is(err, 'READ_ONLY_QUERY_CANCELLED')) throw cancelled();
    return unsupported(`bounded read-only qualification failed (${errorText(err)})`);
  }
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function jsonSize(value: unknown): number {
  try {
    return Buffer.byteLength(JSON.stringify(value, (_k, v) => (typeof v === 'bigint' ? v.toString() : v)) ?? '', 'utf8');
  } catch {
    return Number.POSITIVE_INFINITY;
  }
}

/** Validate, account and copy together; never stringify/copy the complete input first. */
function snapshotPlainValue(value: unknown, maxBytes: number): unknown {
  let bytes = 0;
  let nodes = 0;
  const spend = (amount: number) => {
    if (amount > maxBytes - bytes) {
      throw new ReadOnlyQueryError('READ_ONLY_QUERY_BUDGET', `The query parameters are larger than ${maxBytes} bytes.`, { budget: 'params' });
    }
    bytes += amount;
  };
  // Count exactly the UTF-8 JSON representation, stopping before a giant string
  // can be copied/escaped. JSON.stringify itself would allocate its whole output.
  const string = (text: string) => {
    spend(2);
    for (let i = 0; i < text.length; i += 1) {
      const c = text.charCodeAt(i);
      if (c === 34 || c === 92 || c === 8 || c === 9 || c === 10 || c === 12 || c === 13) spend(2);
      else if (c < 32) spend(6);
      else if (c < 128) spend(1);
      else if (c < 2048) spend(2);
      else if (c >= 0xd800 && c <= 0xdbff && i + 1 < text.length && text.charCodeAt(i + 1) >= 0xdc00 && text.charCodeAt(i + 1) <= 0xdfff) { spend(4); i += 1; }
      else if (c >= 0xd800 && c <= 0xdfff) spend(6); // Well-formed JSON escapes lone surrogates.
      else spend(3);
    }
  };
  const copy = (current: unknown, depth: number): unknown => {
    if (depth > 32) throw new TypeError('Parameters are nested too deeply.');
    if (++nodes > 8192) throw new TypeError('Parameters contain too many values.');
    if (current === null) { spend(4); return current; }
    if (typeof current === 'string') { string(current); return current; }
    if (typeof current === 'number' || typeof current === 'boolean') { spend(JSON.stringify(current).length); return current; }
    if (typeof current === 'bigint') {
      // The binding represents signed 128-bit integers. Check before converting
      // an arbitrarily large BigInt to an arbitrarily large decimal string.
      if (current < -(1n << 127n) || current >= (1n << 127n)) throw new TypeError('A parameter exceeds the signed 128-bit integer range.');
      string(current.toString());
      return current;
    }
    if (Array.isArray(current)) {
      if (current.length > 4096) throw new TypeError('A parameter list contains too many values.');
      spend(2);
      const result: unknown[] = [];
      for (let i = 0; i < current.length; i += 1) {
        if (i > 0) spend(1);
        const descriptor = Object.getOwnPropertyDescriptor(current, i);
        if (!descriptor || !('value' in descriptor)) throw new TypeError('Parameters must not contain accessors or sparse lists.');
        result.push(copy(descriptor.value, depth + 1));
      }
      return result;
    }
    if (typeof current === 'object') {
      const proto = Object.getPrototypeOf(current);
      if (proto === Object.prototype || proto === null) {
        spend(2);
        const result: Record<string, unknown> = {};
        let fields = 0;
        for (const key in current) {
          if (!Object.hasOwn(current, key)) continue;
          if (++fields > 128) throw new TypeError('A parameter map contains too many fields.');
          if (fields > 1) spend(1);
          string(key);
          spend(1);
          const descriptor = Object.getOwnPropertyDescriptor(current, key);
          if (!descriptor || !('value' in descriptor)) throw new TypeError('Parameters must not contain accessors.');
          Object.defineProperty(result, key, { value: copy(descriptor.value, depth + 1), enumerable: true, writable: true, configurable: true });
        }
        return result;
      }
    }
    throw new TypeError('Parameters contain a value that is not plain.');
  };
  return copy(value, 0);
}

export interface ReadOnlyQueryOptions {
  /** Lower the gate's per-query budgets. */
  timeoutMs?: number;
  maxRows?: number;
  maxBytes?: number;
  maxAllocationBytes?: number;
  maxWorkUnits?: number;
  /** Cancels the owned native operation while preparation/execution/fetching is pending. */
  signal?: AbortSignal;
}

export interface ReadOnlyQueryResult {
  rows: GraphRow[];
  columns: string[];
  stats: { ms: number; rows: number; bytes: number; mode: ReadOnlyQueryMode; engine: string; limitAdded: boolean };
}

export interface ReadOnlyQueryGate {
  readonly budget: Readonly<ReadOnlyQueryBudget>;
  /** Behavioral qualification of the engine's bounded read-only mode, once per handle. */
  qualify(): Promise<ReadOnlyQueryQualification>;
  run(statement: string, params?: Record<string, unknown>, options?: ReadOnlyQueryOptions): Promise<ReadOnlyQueryResult>;
}

export interface ReadOnlyQueryGateOptions {
  /**
   * Replace the static validator. **Tests only**: they fault it to show that
   * the side-effect guard and the engine still refuse.
   */
  validate?: (statement: string) => ReadOnlyCypherValidation;
}

/** A gate over one DB module, with its own admission limits. */
export function createReadOnlyQueryGate(
  db: IDbModule,
  budget: Partial<ReadOnlyQueryBudget> = {},
  gateOptions: ReadOnlyQueryGateOptions = {},
): ReadOnlyQueryGate {
  const configured = { ...DEFAULT_READ_ONLY_QUERY_BUDGET, ...budget };
  for (const key of Object.keys(DEFAULT_READ_ONLY_QUERY_BUDGET) as Array<keyof ReadOnlyQueryBudget>) {
    const minimum = ['maxRows', 'maxBytes', 'maxQueued', 'maxParamBytes'].includes(key) ? 0 : 1;
    if (!Number.isSafeInteger(configured[key]) || configured[key] < minimum) {
      throw new TypeError(`Read-only query budget ${key} must be a safe integer of at least ${minimum}.`);
    }
  }
  const limits = Object.freeze(configured);
  let qualification: { generation: number; value: ReadOnlyQueryQualification } | null = null;
  let active = 0;
  const waiting: Array<() => void> = [];

  async function admitted<T>(fn: () => Promise<T>, signal?: AbortSignal): Promise<T> {
    const cancelled = () => new ReadOnlyQueryError('READ_ONLY_QUERY_CANCELLED', 'The query was cancelled.');
    if (signal?.aborted) throw cancelled();
    if (active >= limits.maxConcurrent) {
      if (waiting.length >= limits.maxQueued) {
        throw new ReadOnlyQueryError('READ_ONLY_QUERY_BUDGET', `Too many read-only queries at once (${limits.maxConcurrent} running, ${limits.maxQueued} waiting); try again later.`, { budget: 'busy' });
      }
      await new Promise<void>((resolve, reject) => {
        const grant = () => {
          signal?.removeEventListener('abort', abort);
          resolve();
        };
        const abort = () => {
          const index = waiting.indexOf(grant);
          if (index < 0) return; // A granted slot already belongs to this query.
          waiting.splice(index, 1);
          signal?.removeEventListener('abort', abort);
          reject(cancelled());
        };
        waiting.push(grant);
        signal?.addEventListener('abort', abort, { once: true });
        if (signal?.aborted) abort();
      });
    } else {
      active += 1;
    }
    try {
      return await fn();
    } finally {
      const next = waiting.shift();
      // Transfer the occupied slot before waking a waiter. A new caller must
      // not take that slot while the waiter's continuation is still queued.
      if (next) next();
      else active -= 1;
    }
  }

  async function qualified(conn: GraphConnection, context: { engine: DbEngineInfo | null; generation: number; signal?: AbortSignal }): Promise<ReadOnlyQueryQualification> {
    if (qualification?.generation !== context.generation) {
      qualification = { generation: context.generation, value: await qualifyOn(conn, context.engine, context.signal) };
    }
    return qualification.value;
  }

  function requireRunReadOnly(): NonNullable<IDbModule['runReadOnly']> {
    if (typeof db.runReadOnly !== 'function') {
      throw new ReadOnlyQueryError('READ_ONLY_QUERY_UNSUPPORTED', 'This database module offers no read-only scope; read-only queries are unavailable.');
    }
    return db.runReadOnly.bind(db);
  }

  return {
    budget: limits,

    async qualify(): Promise<ReadOnlyQueryQualification> {
      const runReadOnly = requireRunReadOnly();
      return runReadOnly(async (conn, context) => {
        if (context.signal?.aborted) throw cancelled();
        const deadline = startDeadline(limits.timeoutMs);
        const signal = combineSignals(context.signal, deadline.signal)!;
        try {
          const result = await qualified(conn, { ...context, signal });
          if (signal.aborted) throw cancelled();
          return result;
        } catch (error) {
          if (deadline.signal.aborted && !context.signal?.aborted) {
            throw new ReadOnlyQueryError('READ_ONLY_QUERY_BUDGET', `Read-only qualification took longer than ${limits.timeoutMs} ms; its native work was cancelled.`, { budget: 'timeout' });
          }
          throw error;
        } finally { deadline.close(); }
      });
    },

    async run(statement: string, params: Record<string, unknown> = {}, options: ReadOnlyQueryOptions = {}): Promise<ReadOnlyQueryResult> {
      const lower = (value: number | undefined, ceiling: number, minimum: number, name: 'timeout' | 'rows' | 'bytes' | 'memory' | 'work') => {
        if (value === undefined) return ceiling;
        if (!Number.isSafeInteger(value) || value < minimum) {
          throw new ReadOnlyQueryError('READ_ONLY_QUERY_BUDGET', `The ${name} budget must be a safe integer of at least ${minimum}.`, { budget: name });
        }
        return Math.min(value, ceiling);
      };
      const timeoutMs = lower(options.timeoutMs, limits.timeoutMs, 1, 'timeout');
      const maxRows = lower(options.maxRows, limits.maxRows, 0, 'rows');
      const maxBytes = lower(options.maxBytes, limits.maxBytes, 0, 'bytes');
      const maxAllocationBytes = lower(options.maxAllocationBytes, limits.maxAllocationBytes, 1, 'memory');
      const maxWorkUnits = lower(options.maxWorkUnits, limits.maxWorkUnits, 1, 'work');
      // Capture before gate admission: a queued query belongs to this exact
      // handle lifetime, even if another workspace opens before it is admitted.
      const lifecycle = db.getReadOnlyLifecycle?.();
      const generation = lifecycle?.generation ?? db.getGeneration?.();
      const signal = combineSignals(options.signal, lifecycle?.signal);
      if (signal?.aborted) throw cancelled();

      // Layer 1.
      const validation = (gateOptions.validate ?? ((s: string) => validateReadOnlyCypher(s, limits.maxStatementLength)))(statement);
      if (!validation.ok) {
        throw new ReadOnlyQueryError('READ_ONLY_QUERY_REFUSED', `The query is not a read-only query: ${validation.problems.join('; ')}.`, { problems: validation.problems });
      }
      // Layer 2: runs whatever layer 1 said.
      if (typeof statement !== 'string' || statement.length > limits.maxStatementLength) {
        throw new ReadOnlyQueryError('READ_ONLY_QUERY_BUDGET', `The statement is longer than ${limits.maxStatementLength} characters.`, { budget: 'statement' });
      }
      const sideEffect = sideEffectProblem(statement);
      if (sideEffect) throw new ReadOnlyQueryError('READ_ONLY_QUERY_REFUSED', `The query is not a read-only query: ${sideEffect}.`, { problems: [sideEffect] });
      let queryParams: Record<string, unknown>;
      try {
        if (params === null || typeof params !== 'object' || Array.isArray(params)) throw new TypeError('Parameters must be a map.');
        queryParams = snapshotPlainValue(params, limits.maxParamBytes) as Record<string, unknown>;
      } catch (error) {
        if (ReadOnlyQueryError.is(error)) throw error;
        throw new ReadOnlyQueryError('READ_ONLY_QUERY_REFUSED', 'Query parameters must be a map of plain values (strings, numbers, booleans, null, lists, maps).');
      }
      const limitAdded = validation.hasTopLevelLimit === false && validation.hasUnion === false;
      const executed = limitAdded ? `${statement}\nLIMIT ${maxRows + 1}` : statement;
      const runReadOnly = requireRunReadOnly();

      return admitted(() => runReadOnly(async (conn, context) => {
        if (generation !== undefined && context.generation !== generation) throw cancelled();
        const callerSignal = combineSignals(signal, context.signal);
        if (callerSignal?.aborted) throw cancelled();
        const started = Date.now();
        const deadlineControl = startDeadline(timeoutMs);
        const deadline = deadlineControl.expires;
        const operationSignal = combineSignals(callerSignal, deadlineControl.signal)!;
        // Interrupt the native token even while preparation or row conversion is
        // pending. Rejecting a racing promise would leave that work running.
        const rows: GraphRow[] = [];
        let columns: string[] = [];
        let bytes = 0;
        let result: GraphQueryResult | null = null;
        let q: ReadOnlyQueryQualification;
        try {
          // Layer 3. Qualification belongs to the same running deadline.
          q = await qualified(conn, { ...context, signal: operationSignal });
          if (!q.mode) {
            throw new ReadOnlyQueryError('READ_ONLY_QUERY_UNSUPPORTED', `Read-only queries are unavailable on ${q.engine}: ${q.problem}.`);
          }
          if (operationSignal.aborted) throw cancelled();
          conn.setQueryTimeout!(Math.max(1, deadline - Date.now()));
          conn.setMaxNumThreadForExec?.(1);
          await nativeScope(conn, { maxAllocationBytes, maxWorkUnits }, operationSignal, async () => {
            try {
              const prepared = await conn.prepare(executed);
              if (!prepared.isSuccess()) {
                // Native preparation reports errors on the prepared object;
                // classify them exactly like errors thrown during execution.
                throw new Error(prepared.getErrorMessage());
              }
              const raw = await conn.execute(prepared, queryParams);
              if (Array.isArray(raw) && raw.length !== 1) {
                for (const r of raw) await r.close();
                throw new ReadOnlyQueryError('READ_ONLY_QUERY_FAULT', `The engine returned ${raw.length} results for one prepared statement; the result is discarded.`);
              }
              result = Array.isArray(raw) ? raw[0] : raw;
              columns = [...((await result.getColumnNames?.()) ?? [])];
              const take = (row: GraphRow) => {
                rows.push(row);
                bytes += jsonSize(row);
                if (rows.length > maxRows) throw new ReadOnlyQueryError('READ_ONLY_QUERY_BUDGET', `The query returns more than ${maxRows} rows.`, { budget: 'rows' });
                if (bytes > maxBytes) throw new ReadOnlyQueryError('READ_ONLY_QUERY_BUDGET', `The query result is larger than ${maxBytes} bytes.`, { budget: 'bytes' });
              };
              const check = () => {
                if (operationSignal?.aborted) throw cancelled();
                if (Date.now() > deadline) throw new ReadOnlyQueryError('READ_ONLY_QUERY_BUDGET', `The query took longer than ${timeoutMs} ms.`, { budget: 'timeout' });
              };
              if (typeof result.hasNext !== 'function' || typeof result.getNext !== 'function') {
                throw new ReadOnlyQueryError('READ_ONLY_QUERY_UNSUPPORTED', 'The engine result offers no bounded row-by-row fetching; read-only queries are unavailable.');
              }
              while (result.hasNext()) {
                check();
                const row = await result.getNext();
                if (row) take(row);
              }
              check();
            } finally {
              try { await result?.close(); } catch { /* already gone */ }
            }
          });
        } catch (failure) {
          if (deadlineControl.signal.aborted && !callerSignal?.aborted) {
            throw new ReadOnlyQueryError('READ_ONLY_QUERY_BUDGET', `The query took longer than ${timeoutMs} ms; its native work was cancelled.`, { budget: 'timeout' });
          }
          if (operationSignal?.aborted) throw cancelled();
          if (ReadOnlyQueryError.is(failure)) throw failure;
          if (/READ_ONLY_QUERY_CANCELLED/.test(errorText(failure))) throw cancelled();
          const message = errorText(failure);
          if (/READ_ONLY_QUERY_MEMORY/.test(message)) throw new ReadOnlyQueryError('READ_ONLY_QUERY_BUDGET', `The engine exceeded ${maxAllocationBytes} bytes of cumulative native allocation volume.`, { budget: 'memory' });
          if (/READ_ONLY_QUERY_WORK/.test(message)) throw new ReadOnlyQueryError('READ_ONLY_QUERY_BUDGET', `The engine exceeded ${maxWorkUnits} work units.`, { budget: 'work' });
          if (/READ_ONLY_QUERY_EFFECT/.test(message)) throw new ReadOnlyQueryError('READ_ONLY_QUERY_REFUSED', `The engine refused a side effect: ${message}`);
          if (/READ_ONLY_QUERY_CONFIG/.test(message)) throw new ReadOnlyQueryError('READ_ONLY_QUERY_REFUSED', `The query is outside the engine's supported read-only subset: ${message}`);
          if (/READ_ONLY_QUERY_PARAMS/.test(message)) throw new ReadOnlyQueryError('READ_ONLY_QUERY_REFUSED', `The query parameters exceed the engine's supported parameter constraints: ${message}`);
          if (/interrupted/i.test(message)) {
            throw new ReadOnlyQueryError('READ_ONLY_QUERY_BUDGET', `The query took longer than ${timeoutMs} ms; the engine stopped it.`, { budget: 'timeout' });
          }
          if (READ_ONLY_REFUSAL.test(message)) throw new ReadOnlyQueryError('READ_ONLY_QUERY_REFUSED', `The engine refused a write in a read-only query: ${message}`);
          throw new ReadOnlyQueryError('READ_ONLY_QUERY_FAILED', `The query failed: ${message}`);
        } finally {
          deadlineControl.close();
        }
        return { rows, columns, stats: { ms: Date.now() - started, rows: rows.length, bytes, mode: q.mode!, engine: q.engine, limitAdded } };
      }), signal).catch((failure: unknown) => {
        if (signal?.aborted) throw cancelled();
        throw failure;
      });
    },
  };
}

const defaultGates = new WeakMap<IDbModule, ReadOnlyQueryGate>();

/** Run a read-only query through the DB module's default gate (default budgets). */
export function runReadOnlyQuery(
  db: IDbModule,
  statement: string,
  params?: Record<string, unknown>,
  options?: ReadOnlyQueryOptions,
): Promise<ReadOnlyQueryResult> {
  let gate = defaultGates.get(db);
  if (!gate) {
    gate = createReadOnlyQueryGate(db);
    defaultGates.set(db, gate);
  }
  return gate.run(statement, params, options);
}
