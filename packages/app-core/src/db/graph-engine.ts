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
 * The graph engine: RiaGraph, and how a workspace finds its binding.
 *
 * RiaGraph is RiaCore's only graph engine (native namespaces, decision D1:
 * docs/knowledge/persistence/native-namespaces.md). The desktop packages ship
 * the build pinned in apps/desktop-host/riagraph.lock.json; in development it
 * is the fetched or locally built binding (see resolveRiaGraph).
 *
 * `<workspace>/graph-engine.json` may point a workspace at another RiaGraph
 * binding; a test campaign can force one configuration onto every workspace
 * by pointing `RIACORE_GRAPH_ENGINE_CONFIG` at a config file. The former
 * ladybug engine and cross-engine shadow mode are retired: a configuration
 * that names ladybug, lists two engines or uses the `"engine": "dual"` form is
 * refused at open with a message that says how to fix it, and nothing is
 * deleted.
 *
 * A process loads at most one RiaGraph binding (see loadRiaGraph): opening a
 * workspace configured for another binding directory raises
 * GraphEngineProcessSwitchError before anything is touched, and the desktop
 * worker restarts to open it.
 *
 * Callers keep passing the *logical* path `<workspace>/db`; the database is
 *
 *   <workspace>/db.riag        RiaGraph    (+ db.riag.wal)
 *
 * Files the retired engines left (`db`, `db.wal`, `db.dual/`, `db.dual.<e>/`)
 * stay untouched and git-ignored; RiaCore no longer reads them.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { createRequire } from 'node:module';
import { z } from 'zod';

export type GraphEngineName = 'riagraph';

// ── Engine-neutral view of the binding API ───────────────────────────────────
// The subset of the RiaGraph Node.js binding RiaCore uses, structurally.

export type GraphRow = Record<string, unknown>;

export interface GraphQueryResult {
  getAll(): Promise<GraphRow[]>;
  close(): void | Promise<void>;
  /**
   * Row-by-row fetching (the read-only query gate of plan WP19 uses it to
   * stop at its row and byte budgets). Optional because buffered and test
   * results need not offer it.
   */
  hasNext?(): boolean;
  getNextSync?(): GraphRow | null;
  getNext?(): Promise<GraphRow | null>;
  getColumnNames?(): Promise<string[]> | string[];
}

export interface GraphPreparedStatement {
  isSuccess(): boolean;
  getErrorMessage(): string;
}

/** Versioned capabilities of the engine's independently enforced contributed-query scope. */
export interface GraphReadOnlyQueryCapabilities {
  version: 1;
  allocationVolume: boolean;
  workUnits: boolean;
  cancellation: boolean;
  graphReadOnly: boolean;
  noFileEffects: boolean;
}

export interface GraphReadOnlyQueryLimits {
  /** Cumulative temporary-buffer allocation volume; freeing does not replenish it. Not RSS. */
  maxAllocationBytes: number;
  maxWorkUnits: number;
}

export interface GraphConnection {
  query(statement: string): Promise<GraphQueryResult | GraphQueryResult[]>;
  prepare(statement: string): Promise<GraphPreparedStatement>;
  execute(
    preparedStatement: GraphPreparedStatement,
    params?: Record<string, unknown>,
  ): Promise<GraphQueryResult | GraphQueryResult[]>;
  close(): Promise<void>;
  /**
   * Abort a statement of this connection that runs longer than this (the
   * engine stops its own work and reports "Interrupted"). Used by the
   * read-only query gate (plan WP19).
   */
  setQueryTimeout?(timeoutInMs: number): void;
  setMaxNumThreadForExec?(threads: number): void;
  getReadOnlyQueryCapabilities?(): GraphReadOnlyQueryCapabilities | null;
  /** Requires an existing read-only transaction; controls cover preparation, execution and fetching. */
  beginReadOnlyQuery?(limits: GraphReadOnlyQueryLimits): bigint;
  /** Thread-safe while prepare/execute is pending. A completed/other token must return false. */
  cancelReadOnlyQuery?(token: bigint): boolean;
  /** End only after the owned native operation and result cursor have settled. */
  endReadOnlyQuery?(token: bigint): boolean;
}

export interface GraphDatabase {
  close(): Promise<void>;
}

export interface GraphEngineBinding {
  readonly name: GraphEngineName;
  readonly version: string;
  readonly Database: new (databasePath: string, bufferManagerSize?: number) => GraphDatabase;
  readonly Connection: new (database: GraphDatabase) => GraphConnection;
}

// ── Configuration ────────────────────────────────────────────────────────────

/** Per-workspace config file name, next to the database. */
export const GRAPH_ENGINE_CONFIG_FILE = 'graph-engine.json';
/** Path of a config file that overrides every workspace's own (test campaigns). */
export const GRAPH_ENGINE_CONFIG_ENV = 'RIACORE_GRAPH_ENGINE_CONFIG';

/** The engine of every workspace. */
export const BUILT_IN_DEFAULT_GRAPH_ENGINE = 'riagraph' as const;
/**
 * Formerly switched a process to the ladybug fallback. Only `riagraph` (or
 * unset) is accepted now; any other value is refused with a message saying so.
 */
export const DEFAULT_GRAPH_ENGINE_ENV = 'RIACORE_DEFAULT_GRAPH_ENGINE';

/** Throws when `RIACORE_DEFAULT_GRAPH_ENGINE` asks for an engine other than RiaGraph. */
export function defaultGraphEngine(): GraphEngineName {
  const value = process.env[DEFAULT_GRAPH_ENGINE_ENV];
  if (!value || value === 'riagraph') return BUILT_IN_DEFAULT_GRAPH_ENGINE;
  throw new Error(
    `${DEFAULT_GRAPH_ENGINE_ENV} is '${value}', but RiaGraph is the only graph engine ` +
    `(ladybug and shadow mode are retired). Unset ${DEFAULT_GRAPH_ENGINE_ENV} or set it to 'riagraph'.`,
  );
}

/** Path of the RiaGraph Node.js package directory, when not configured in the file. */
export const RIAGRAPH_MODULE_ENV = 'RIACORE_RIAGRAPH_MODULE';

const RiaGraphOptionsShape = {
  /** Directory of the RiaGraph Node.js package (relative to the config file). */
  modulePath: z.string().optional(),
};

const RiaGraphOptionsSchema = z.object(RiaGraphOptionsShape).strict();

/** The one entry of `engines`: `"riagraph"`, or an object carrying its settings. */
const EngineEntrySchema = z.union([
  z.literal('riagraph'),
  z.object({ engine: z.literal('riagraph'), ...RiaGraphOptionsShape }).strict(),
]);

const RawGraphEngineConfigSchema = z.object({
  /** Older single-engine spelling; superseded by `engines`. */
  engine: z.literal('riagraph').optional(),
  /** `["riagraph"]`, or one entry object with the binding settings. */
  engines: z.array(EngineEntrySchema).length(1).optional(),
  /** Binding settings for the older `engine` spelling. */
  riagraph: RiaGraphOptionsSchema.optional(),
}).strict();

/** The configuration as the rest of app-core reads it. */
export interface GraphEngineConfig {
  engine: GraphEngineName;
  riagraph: z.infer<typeof RiaGraphOptionsSchema>;
}

const GraphEngineConfigSchema = RawGraphEngineConfigSchema.transform((raw, ctx): GraphEngineConfig => {
  if (raw.engines && (raw.engine !== undefined || raw.riagraph)) {
    ctx.addIssue({ code: 'custom', message: '"engines" replaces "engine" and "riagraph": give the engine settings inside the entry' });
    return z.NEVER;
  }
  const entry = raw.engines?.[0];
  const { engine: _engine, ...options } = typeof entry === 'object' ? entry : { engine: 'riagraph', ...(raw.riagraph ?? {}) };
  return { engine: 'riagraph', riagraph: options };
});

export interface ResolvedGraphEngineConfig {
  config: GraphEngineConfig;
  /** File the config came from, or null for the built-in default. */
  source: string | null;
  /** Directory relative paths in the config resolve against. */
  baseDir: string;
}

/** What to write instead of a retired configuration. */
const RETIRED_CONFIG_REMEDY =
  'RiaGraph is the only graph engine (ladybug and shadow mode are retired). ' +
  'Change the file to { "engines": ["riagraph"] } or delete it; nothing was changed or deleted.';

/**
 * Why `raw` is a configuration of the retired engines or shadow mode, or null.
 * Checked before the schema so the message says how to fix the file rather
 * than which key the schema did not expect.
 */
function retiredConfigProblem(raw: unknown): string | null {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return null;
  const config = raw as Record<string, unknown>;
  const entryName = (entry: unknown): unknown => (typeof entry === 'object' && entry !== null ? (entry as { engine?: unknown }).engine : entry);
  if (config.engine === 'dual') return 'it selects shadow mode ("engine": "dual")';
  if (config.engine === 'ladybug') return 'it selects the ladybug engine';
  if (Array.isArray(config.engines)) {
    if (config.engines.some((entry) => entryName(entry) === 'ladybug')) return 'it lists the ladybug engine';
    if (config.engines.length > 1) return `it lists ${config.engines.length} engines (shadow mode)`;
  }
  if ('dual' in config) return 'it has shadow-mode settings ("dual")';
  return null;
}

function readConfigFile(file: string): GraphEngineConfig {
  let raw: unknown;
  try {
    raw = JSON.parse(fs.readFileSync(file, 'utf-8'));
  } catch (err) {
    throw new Error(`Invalid graph engine config '${file}': ${err instanceof Error ? err.message : String(err)}`);
  }
  const retired = retiredConfigProblem(raw);
  if (retired) throw new Error(`Unsupported graph engine config '${file}': ${retired}. ${RETIRED_CONFIG_REMEDY}`);
  const parsed = GraphEngineConfigSchema.safeParse(raw);
  if (!parsed.success) {
    throw new Error(`Invalid graph engine config '${file}': ${parsed.error.message}`);
  }
  return parsed.data;
}

/**
 * Engine configuration for the workspace that owns `logicalDbPath`
 * (`<workspace>/db`). Precedence: `RIACORE_GRAPH_ENGINE_CONFIG`, then
 * `<workspace>/graph-engine.json`, then the built-in default. Throws for an
 * invalid or retired configuration and for a `RIACORE_DEFAULT_GRAPH_ENGINE`
 * other than `riagraph`.
 */
export function resolveGraphEngineConfig(logicalDbPath: string): ResolvedGraphEngineConfig {
  defaultGraphEngine();
  const workspaceDir = path.dirname(logicalDbPath);
  const override = process.env[GRAPH_ENGINE_CONFIG_ENV];
  if (override) {
    const file = path.resolve(override);
    if (!fs.existsSync(file)) {
      throw new Error(`${GRAPH_ENGINE_CONFIG_ENV} points at '${file}', which does not exist`);
    }
    return { config: readConfigFile(file), source: file, baseDir: path.dirname(file) };
  }
  const file = path.join(workspaceDir, GRAPH_ENGINE_CONFIG_FILE);
  if (fs.existsSync(file)) {
    return { config: readConfigFile(file), source: file, baseDir: workspaceDir };
  }
  return { config: GraphEngineConfigSchema.parse({}), source: null, baseDir: workspaceDir };
}

/**
 * The reason the workspace of `logicalDbPath` cannot be opened because of its
 * engine configuration, or null when the configuration is usable. Never throws.
 */
export function graphEngineConfigError(logicalDbPath: string): string | null {
  try {
    resolveGraphEngineConfig(logicalDbPath);
    return null;
  } catch (err) {
    return err instanceof Error ? err.message : String(err);
  }
}

// ── Database files ───────────────────────────────────────────────────────────

/** Physical path of the RiaGraph database for the logical path `<workspace>/db`. */
export function primaryDbPath(logicalDbPath: string): string {
  return `${logicalDbPath}.riag`;
}

/** Whether the workspace has a RiaGraph database. */
export function graphDbExists(logicalDbPath: string): boolean {
  return fs.existsSync(primaryDbPath(logicalDbPath));
}

/**
 * The files RiaCore keeps for `logicalDbPath`: the RiaGraph database and its
 * WAL. Empty when the engine configuration is invalid or retired, so that a
 * broken configuration never makes the lifecycle delete a database it was not
 * able to open. Files of the retired engines are never listed.
 */
export function graphDbFiles(logicalDbPath: string): string[] {
  if (graphEngineConfigError(logicalDbPath) !== null) return [];
  const dbFile = primaryDbPath(logicalDbPath);
  return [dbFile, `${dbFile}.wal`];
}

/** Delete the database files (`rm -rf`, missing files ignored). */
export async function removeGraphDbFiles(logicalDbPath: string): Promise<void> {
  for (const file of graphDbFiles(logicalDbPath)) {
    await fs.promises.rm(file, { recursive: true, force: true });
  }
}

/**
 * Entries a workspace's .gitignore needs beyond `db` and `db.wal` (the
 * retired ladybug files, which git-commands also keeps ignored): the RiaGraph
 * database and the retired shadow-mode bookkeeping, so none of them is ever
 * committed.
 */
export function extraGitignoreEntries(_workspaceDir?: string): string[] {
  return ['db.riag', 'db.riag.wal', 'db.dual/', 'db.dual.*/'];
}

/**
 * How to probe the database's WAL out of process (wal-recovery.ts): its
 * physical path, and the probe-child arguments naming the binding to load
 * (an empty path when there is none; the open itself reports that).
 */
export function walProbeTarget(logicalDbPath: string): { dbPath: string; args: string[] } {
  const dbPath = primaryDbPath(logicalDbPath);
  try {
    return { dbPath, args: [resolveRiaGraph(resolveGraphEngineConfig(logicalDbPath)).modulePath] };
  } catch {
    return { dbPath, args: [''] };
  }
}

// ── Statement classification ─────────────────────────────────────────────────

/** Heuristic used for locking: anything that may mutate the database or its state. */
export function isWriteStatement(statement: string): boolean {
  return /\b(CREATE|MERGE|DELETE|SET|DROP|ALTER|CHECKPOINT|BEGIN|COMMIT|ROLLBACK|DETACH)\b/i.test(statement);
}

// ── One RiaGraph binding per process ─────────────────────────────────────────

/** Directory of the RiaGraph binding this process has loaded, if any. */
let loadedModulePath: string | null = null;

/** A binding directory in the form two spellings of the same directory share. */
function canonicalModulePath(modulePath: string): string {
  let resolved = path.resolve(modulePath);
  try {
    resolved = fs.realpathSync.native(resolved);
  } catch {
    // not there (yet): compare the resolved spelling
  }
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function sameModule(a: string, b: string): boolean {
  return canonicalModulePath(a) === canonicalModulePath(b);
}

/**
 * The workspace is configured for another RiaGraph binding directory than the
 * one this process has already loaded. Two copies of the native library never
 * share a process (they export the same symbols), so the process has to be
 * replaced: the desktop worker restarts and repeats the request; other hosts
 * (CLI, web dev server) report it. `loaded` and `required` are the binding
 * directories.
 */
export class GraphEngineProcessSwitchError extends Error {
  static readonly CODE = 'GRAPH_ENGINE_PROCESS_SWITCH';
  readonly code = GraphEngineProcessSwitchError.CODE;
  /** The process has to be restarted to open the database; nothing was changed. */
  readonly restartRequired = true;
  constructor(readonly loaded: string, readonly required: string, readonly dbPath?: string) {
    super(
      `This process has the RiaGraph binding '${loaded}' loaded, but ${dbPath ? `'${dbPath}'` : 'the database'} is configured for the binding '${required}'. ` +
      'Two RiaGraph bindings cannot be loaded into one process; restart RiaCore (or the command) to open it.',
    );
    this.name = 'GraphEngineProcessSwitchError';
    Object.setPrototypeOf(this, GraphEngineProcessSwitchError.prototype);
  }
  static is(err: unknown): err is GraphEngineProcessSwitchError {
    return typeof err === 'object' && err !== null && (err as { code?: unknown }).code === GraphEngineProcessSwitchError.CODE;
  }
}

/** Directory of the RiaGraph binding this process has loaded, if any. */
export function loadedRiaGraphModule(): string | null {
  return loadedModulePath;
}

/**
 * Directory of the RiaGraph binding opening `logicalDbPath` loads. Null when
 * the configuration is invalid or no binding is found; opening reports that.
 */
export function requiredRiaGraphModule(logicalDbPath: string): string | null {
  try {
    return resolveRiaGraph(resolveGraphEngineConfig(logicalDbPath)).modulePath;
  } catch {
    return null;
  }
}

/**
 * Throws GraphEngineProcessSwitchError when `logicalDbPath` cannot be opened
 * in this process, before anything is closed, deleted or loaded.
 */
export function assertGraphEngineUsableInProcess(logicalDbPath: string): void {
  if (!loadedModulePath) return;
  const required = requiredRiaGraphModule(logicalDbPath);
  if (required && !sameModule(loadedModulePath, required)) {
    throw new GraphEngineProcessSwitchError(loadedModulePath, required, logicalDbPath);
  }
}

// ── Binding ──────────────────────────────────────────────────────────────────

export interface RiaGraphBuildInfo {
  commit?: string;
  version?: string;
  builtAt?: string;
  [key: string]: unknown;
}

export interface LoadedRiaGraph {
  binding: GraphEngineBinding;
  modulePath: string;
  buildInfo: RiaGraphBuildInfo | null;
}

/** The binding this process has loaded (one per process). */
let loaded: LoadedRiaGraph | null = null;

/** `vendor/riagraph-core/<platform>-<arch>` in the nearest ancestor that has one. */
function findVendoredRiaGraph(): string | null {
  const platformDir = `${process.platform}-${process.arch}`;
  let dir = __dirname;
  for (let i = 0; i < 10; i += 1) {
    const candidate = path.join(dir, 'vendor', 'riagraph-core', platformDir);
    if (fs.existsSync(path.join(candidate, 'index.js'))) return candidate;
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return null;
}

export interface ResolvedRiaGraph {
  modulePath: string;
  version: string;
  buildInfo: RiaGraphBuildInfo | null;
}

// ── A binary given in `.riagraph/` ───────────────────────────────────────────
//
// `.riagraph/` at the repository root is where RiaGraph material is put by
// hand (the host-side clone `.riagraph/src` of scripts/riagraph/build-riagraph.sh
// lives there too). It is how a platform without a Docker build — Windows —
// gets its binding: drop in the `riagjs-win32-x64.node` that RiaGraph's CI
// builds (or a whole binding directory), and it is used in preference to the
// installed package.

/** Name of the directory a binding is given in, looked up in the ancestors of this file. */
export const RIAGRAPH_GIVEN_DIR = '.riagraph';

/** The binding's JavaScript wrapper: everything but the native binary. */
const RIAGRAPH_WRAPPER_FILES = ['index.js', 'index.mjs', 'riag_native.js', 'database.js', 'connection.js', 'prepared_statement.js', 'query_result.js', 'riag.d.ts', 'package.json'];

/** Whether the first bytes of `file` are those of a native module of `platform` (a Windows DLL is not loadable on Linux, and crashes if tried). */
function isNativeModuleOf(file: string, platform: NodeJS.Platform): boolean {
  let head: Buffer;
  try {
    const fd = fs.openSync(file, 'r');
    try {
      head = Buffer.alloc(4);
      fs.readSync(fd, head, 0, 4, 0);
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return false;
  }
  switch (platform) {
    case 'win32': return head[0] === 0x4d && head[1] === 0x5a; // "MZ"
    case 'darwin': return (head[0] === 0xcf && head[1] === 0xfa) || (head[0] === 0xca && head[1] === 0xfe); // Mach-O 64, universal
    default: return head[0] === 0x7f && head[1] === 0x45 && head[2] === 0x4c && head[3] === 0x46; // "\x7fELF"
  }
}

function findAncestorDir(startDir: string, relative: string): string | null {
  let dir = startDir;
  for (let i = 0; i < 10; i += 1) {
    const candidate = path.join(dir, relative);
    if (fs.existsSync(candidate)) return candidate;
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return null;
}

/** Where the binding's JavaScript wrapper can be taken from: the installed package, else the RiaGraph checkout in `.riagraph/src`. */
function findWrapperSource(givenDir: string): string | null {
  try {
    const installed = path.dirname(createRequire(path.join(__dirname, 'graph-engine.js')).resolve('@riagraph/core'));
    if (fs.existsSync(path.join(installed, 'riag_native.js'))) return installed;
  } catch {
    // not installed
  }
  const checkout = path.join(givenDir, 'src', 'tools', 'nodejs_api', 'src_js');
  return fs.existsSync(path.join(checkout, 'riag_native.js')) ? checkout : null;
}

/**
 * Put a bare native binary together with the wrapper into a binding directory
 * (`<givenDir>/module/<platform>-<arch>`), where the wrapper finds it next to
 * itself. Idempotent: the binary is copied again only when it differs in size
 * or modification time (a loaded module cannot be overwritten on Windows, so a
 * running process must not rewrite it needlessly).
 */
function stageGivenBinary(givenDir: string, binary: string, wrapperDir: string, platformDir: string): string {
  const target = path.join(givenDir, 'module', platformDir);
  fs.mkdirSync(target, { recursive: true });
  const source = fs.statSync(binary);
  const stagedBinary = path.join(target, 'riagjs.node');
  const current = fs.existsSync(stagedBinary) ? fs.statSync(stagedBinary) : null;
  if (!current || current.size !== source.size || Math.floor(current.mtimeMs) !== Math.floor(source.mtimeMs)) {
    // Copy beside, then rename, so a process starting meanwhile never sees half a binary.
    const partial = `${stagedBinary}.${process.pid}.tmp`;
    fs.copyFileSync(binary, partial);
    fs.utimesSync(partial, source.atime, source.mtime);
    fs.renameSync(partial, stagedBinary);
  }
  for (const name of RIAGRAPH_WRAPPER_FILES) {
    const from = path.join(wrapperDir, name);
    const to = path.join(target, name);
    if (!fs.existsSync(from)) continue;
    if (fs.existsSync(to) && fs.readFileSync(to).equals(fs.readFileSync(from))) continue;
    fs.copyFileSync(from, to);
  }
  const info = path.join(target, 'BUILD_INFO.json');
  const buildInfo = {
    engine: 'riagraph',
    source: binary,
    wrapper: wrapperDir,
    platform: platformDir,
    binarySize: source.size,
    binaryModified: source.mtime.toISOString(),
  };
  if (!fs.existsSync(info) || JSON.stringify(JSON.parse(fs.readFileSync(info, 'utf-8'))) !== JSON.stringify(buildInfo)) {
    fs.writeFileSync(info, `${JSON.stringify(buildInfo, null, 2)}\n`);
  }
  return target;
}

/**
 * The binding given in `.riagraph/` for this platform, or null (with what was
 * looked at appended to `tried`). A directory with `index.js` and `riagjs.node`
 * is used as it is; a bare `riagjs-<platform>-<arch>.node` is staged with the
 * wrapper first (see stageGivenBinary). A binary of another platform is ignored.
 */
export function findGivenRiaGraph(
  tried: string[] = [],
  startDir: string = __dirname,
  platform: NodeJS.Platform = process.platform,
  arch: string = process.arch,
): string | null {
  const givenDir = findAncestorDir(startDir, RIAGRAPH_GIVEN_DIR);
  if (!givenDir || !fs.statSync(givenDir).isDirectory()) {
    tried.push(`${RIAGRAPH_GIVEN_DIR}/ (not found above ${startDir})`);
    return null;
  }
  const platformDir = `${platform}-${arch}`;
  const usable = (binary: string): boolean => {
    if (!fs.existsSync(binary)) return false;
    if (isNativeModuleOf(binary, platform)) return true;
    tried.push(`${binary} (not a ${platform} binary)`);
    return false;
  };

  // A complete binding directory.
  for (const dir of [path.join(givenDir, platformDir), givenDir, path.join(givenDir, 'src', 'tools', 'nodejs_api', 'build')]) {
    if (fs.existsSync(path.join(dir, 'index.js')) && usable(path.join(dir, 'riagjs.node'))) return dir;
  }
  // A bare binary, named as RiaGraph's CI names it or placed in the platform directory.
  for (const binary of [path.join(givenDir, `riagjs-${platformDir}.node`), path.join(givenDir, platformDir, 'riagjs.node')]) {
    if (!usable(binary)) continue;
    const wrapper = findWrapperSource(givenDir);
    if (!wrapper) {
      tried.push(`${binary} (found, but no JavaScript wrapper to go with it: install @riagraph/core or check out RiaGraph into ${RIAGRAPH_GIVEN_DIR}/src)`);
      continue;
    }
    return stageGivenBinary(givenDir, binary, wrapper, platformDir);
  }
  tried.push(`${givenDir} (no riagjs-${platformDir}.node or ${platformDir}/ binding)`);
  return null;
}

/**
 * Find the RiaGraph package without loading it. Resolution order:
 * `riagraph.modulePath` in the config, `RIACORE_RIAGRAPH_MODULE`, a binary
 * given in `.riagraph/` (the way to use RiaGraph on Windows, see
 * findGivenRiaGraph), an installed `@riagraph/core` package, then the build
 * staged by scripts/riagraph/build-riagraph.sh under vendor/riagraph-core.
 * The WAL probe child and the one-binding guard need only this.
 */
export function resolveRiaGraph(resolved?: ResolvedGraphEngineConfig): ResolvedRiaGraph {
  const requireFromHere = createRequire(path.join(__dirname, 'graph-engine.js'));
  const tried: string[] = [];
  // Lazily, so that a binary is staged only when nothing before it in the order is usable.
  const sources: Array<() => string | null> = [];
  const configured = resolved?.config.riagraph.modulePath;
  if (configured) sources.push(() => path.resolve(resolved!.baseDir, configured));
  if (process.env[RIAGRAPH_MODULE_ENV]) sources.push(() => path.resolve(process.env[RIAGRAPH_MODULE_ENV]!));
  sources.push(() => findGivenRiaGraph(tried));
  sources.push(() => {
    try {
      return path.dirname(requireFromHere.resolve('@riagraph/core'));
    } catch {
      tried.push('@riagraph/core (not installed)');
      return null;
    }
  });
  sources.push(() => {
    const vendored = findVendoredRiaGraph();
    if (!vendored) tried.push(`vendor/riagraph-core/${process.platform}-${process.arch} (not found above ${__dirname})`);
    return vendored;
  });

  for (const source of sources) {
    const modulePath = source();
    if (!modulePath) continue;
    if (!fs.existsSync(path.join(modulePath, 'index.js'))) {
      tried.push(`${modulePath} (no index.js)`);
      continue;
    }
    const readJson = (file: string): Record<string, unknown> | null => {
      try {
        return JSON.parse(fs.readFileSync(path.join(modulePath, file), 'utf-8')) as Record<string, unknown>;
      } catch {
        return null;
      }
    };
    const buildInfo = readJson('BUILD_INFO.json') as RiaGraphBuildInfo | null;
    const version = String(buildInfo?.version ?? readJson('package.json')?.version ?? 'unknown');
    return { modulePath, version, buildInfo };
  }
  throw new Error(
    `The RiaGraph Node.js binding was not found. Tried: ${tried.join('; ')}. ` +
    `On Linux build it with scripts/riagraph/build-riagraph.sh; on Windows put RiaGraph's riagjs-win32-x64.node into ` +
    `${RIAGRAPH_GIVEN_DIR}/ (or install @riagraph/core); or set riagraph.modulePath in ` +
    `${GRAPH_ENGINE_CONFIG_FILE} or ${RIAGRAPH_MODULE_ENV}.`,
  );
}

/**
 * Resolve and load the RiaGraph binding into this process. Throws
 * GraphEngineProcessSwitchError when the process already has another binding
 * directory loaded.
 */
export function loadRiaGraph(resolved?: ResolvedGraphEngineConfig): LoadedRiaGraph {
  const found = resolveRiaGraph(resolved);
  if (loaded && sameModule(loaded.modulePath, found.modulePath)) return loaded;
  if (loadedModulePath && !sameModule(loadedModulePath, found.modulePath)) {
    throw new GraphEngineProcessSwitchError(loadedModulePath, found.modulePath);
  }
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const mod = createRequire(path.join(__dirname, 'graph-engine.js'))(found.modulePath) as {
    Database: GraphEngineBinding['Database'];
    Connection: GraphEngineBinding['Connection'];
    VERSION?: string;
  };
  loadedModulePath = found.modulePath;
  loaded = {
    binding: {
      name: 'riagraph',
      version: String(mod.VERSION ?? found.version),
      Database: mod.Database,
      Connection: mod.Connection,
    },
    modulePath: found.modulePath,
    buildInfo: found.buildInfo,
  };
  return loaded;
}
