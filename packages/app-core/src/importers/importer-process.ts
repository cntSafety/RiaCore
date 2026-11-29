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
 * importer-process.ts — the importer host process (importer plug-in plan WP7,
 * proposal §3 "Process model").
 *
 * The core starts one process per importer operation (a preflight, a run, an
 * option lookup or a code migration) and speaks `ria-importer/1` with it over
 * two dedicated pipes: descriptor 3 carries host → importer frames and
 * descriptor 4 importer → host frames. Stdout and stderr are separate,
 * size-limited text logs. No importer code is loaded into the calling process.
 *
 * The process
 *
 * - runs on the Node binary this process runs on (`process.execPath`): the
 *   bundled Node sidecar in the packaged desktop app's core worker, `node` in
 *   development, the CLI and tests. Electron is refused explicitly;
 * - gets its arguments as an array and no shell, so paths with spaces,
 *   non-ASCII characters, drive letters or UNC prefixes need no quoting;
 * - starts with `cwd` set to the package directory and a scrubbed environment
 *   (no credentials, no `NODE_OPTIONS`, no `RIACORE_*` variable);
 * - runs under the Node permission model as defense in depth: read access to
 *   the package and the operation's resolved inputs, write access to a
 *   per-operation temporary directory only, and no child processes, workers
 *   or native addons unless the manifest declares the capability. Node 24
 *   does not restrict network access;
 * - has a heap limit, a heartbeat, and a process-tree kill: `taskkill /T /F`
 *   on Windows, a signal to the process group elsewhere.
 *
 * A crash, hang, heap exhaustion or protocol violation fails that operation
 * only; the calling process continues.
 */

import { spawn, execFile, type ChildProcess } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import type { Readable, Writable } from 'node:stream';
import {
  HOST_TO_IMPORTER_FD,
  IMPORTER_TO_HOST_FD,
  runImporterOperation,
  type HostLimits,
  type HostOperationParams,
  type OperationReport,
} from '@riacore/importer-sdk';

// ── Executable ────────────────────────────────────────────────────────────

export interface NodeRuntime {
  execPath: string;
  versions: Partial<Record<string, string>>;
  platform: NodeJS.Platform;
}

function currentRuntime(): NodeRuntime {
  return { execPath: process.execPath, versions: process.versions, platform: process.platform };
}

function pathApi(platform: NodeJS.Platform): typeof path.posix {
  return platform === 'win32' ? path.win32 : path.posix;
}

/**
 * The Node binary an importer host process runs on: the one the calling
 * process runs on. In the packaged desktop app that is the core worker's
 * bundled Node sidecar (the worker is forked on it, see
 * `apps/desktop-host/src/utility-process-manager.ts`); in development, the CLI
 * and tests it is `node`. Electron's binary is refused: it would start another
 * Electron app, and its modified Node runtime is not the pinned one.
 */
export function resolveImporterNodeExecutable(runtime: NodeRuntime = currentRuntime()): string {
  if (runtime.versions.electron) {
    throw new Error(
      `Importer host processes need a Node binary, but this process runs on Electron (${runtime.execPath}). ` +
      'Imports run in the core worker, which runs on the bundled Node sidecar (packaged) or node (development).',
    );
  }
  if (!pathApi(runtime.platform).isAbsolute(runtime.execPath)) {
    throw new Error(`The Node executable path is not absolute: ${runtime.execPath}`);
  }
  return runtime.execPath;
}

// ── Launch: arguments, environment, options ─────────────────────────────

/** Capabilities a manifest declares (`capabilities`). */
export interface ImporterProcessCapabilities {
  childProcess?: boolean;
  workers?: boolean;
  nativeAddons?: boolean;
  maxHeapMb?: number;
}

/** Heap limit when the manifest declares none. */
export const DEFAULT_IMPORTER_HEAP_MB = 4096;

export interface ImporterLaunchSpec {
  nodePath: string;
  /** Absolute path of the bundled entry, inside `packageDir`. */
  entryPath: string;
  /** Absolute package directory; the process's `cwd`. */
  packageDir: string;
  /** Absolute input paths the operation may read (files or directories). */
  readPaths: string[];
  /** Absolute per-operation temporary directory; the only writable path. */
  tempDir: string;
  capabilities?: ImporterProcessCapabilities;
  /** Overrides the manifest's `maxHeapMb`. */
  maxHeapMb?: number;
  parentEnv?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
}

export interface ImporterLaunch {
  command: string;
  args: string[];
  cwd: string;
  env: Record<string, string>;
  /** Spawn the process as a process-group leader (POSIX), so its tree can be signalled. */
  detached: boolean;
}

/**
 * Variables an importer process keeps. Everything else, including
 * credentials, `NODE_OPTIONS`, `NODE_PATH` and every `RIACORE_*` variable, is
 * dropped. On Windows, libuv adds a fixed set of system variables (for example
 * `SystemRoot`, `PATH`, `TEMP`, `USERPROFILE`) to every child environment that
 * lacks them; `TEMP` and `TMP` are set here to the operation's directory.
 */
const KEPT_VARIABLES: Record<'win32' | 'posix', string[]> = {
  win32: ['SystemRoot', 'windir', 'TZ', 'LANG', 'LC_ALL', 'LC_CTYPE'],
  posix: ['TZ', 'LANG', 'LC_ALL', 'LC_CTYPE'],
};

function lookup(env: NodeJS.ProcessEnv, name: string, caseInsensitive: boolean): string | undefined {
  if (!caseInsensitive) return env[name];
  const key = Object.keys(env).find((k) => k.toUpperCase() === name.toUpperCase());
  return key === undefined ? undefined : env[key];
}

export function importerEnvironment(
  parentEnv: NodeJS.ProcessEnv,
  tempDir: string,
  platform: NodeJS.Platform = process.platform,
): Record<string, string> {
  const windows = platform === 'win32';
  const env: Record<string, string> = {};
  for (const name of KEPT_VARIABLES[windows ? 'win32' : 'posix']) {
    const value = lookup(parentEnv, name, windows);
    if (value) env[name] = value;
  }
  env.TMPDIR = tempDir;
  env.TMP = tempDir;
  env.TEMP = tempDir;
  return env;
}

/** The node command line of an importer host process. */
export function importerLaunch(spec: ImporterLaunchSpec): ImporterLaunch {
  const platform = spec.platform ?? process.platform;
  const p = pathApi(platform);
  for (const [label, value] of [['entry', spec.entryPath], ['package directory', spec.packageDir], ['temporary directory', spec.tempDir]] as const) {
    if (!p.isAbsolute(value)) throw new Error(`The importer ${label} path is not absolute: ${value}`);
  }
  const relativeEntry = p.relative(spec.packageDir, spec.entryPath);
  if (relativeEntry === '' || relativeEntry.startsWith('..') || p.isAbsolute(relativeEntry)) {
    throw new Error(`The importer entry ${spec.entryPath} is not inside its package ${spec.packageDir}`);
  }
  const caps = spec.capabilities ?? {};
  const heapMb = spec.maxHeapMb ?? caps.maxHeapMb ?? DEFAULT_IMPORTER_HEAP_MB;
  if (!Number.isInteger(heapMb) || heapMb < 16) throw new Error(`Invalid importer heap limit: ${heapMb} MB`);

  const reads: string[] = [];
  const seen = new Set<string>();
  for (const candidate of [spec.packageDir, ...spec.readPaths, spec.tempDir]) {
    if (!candidate) continue;
    if (!p.isAbsolute(candidate)) throw new Error(`An importer read path is not absolute: ${candidate}`);
    const resolved = p.resolve(candidate);
    const key = platform === 'win32' ? resolved.toLowerCase() : resolved;
    if (seen.has(key)) continue;
    seen.add(key);
    reads.push(resolved);
  }

  // One flag per path: Node 24 takes each `--allow-fs-*` value as one path,
  // so a comma or a space inside a path needs no escaping.
  const args = [
    '--permission',
    ...reads.map((r) => `--allow-fs-read=${r}`),
    `--allow-fs-write=${p.resolve(spec.tempDir)}`,
    ...(caps.childProcess ? ['--allow-child-process'] : []),
    ...(caps.workers ? ['--allow-worker'] : []),
    ...(caps.nativeAddons ? ['--allow-addons'] : []),
    `--max-old-space-size=${heapMb}`,
    p.resolve(spec.entryPath),
  ];
  return {
    command: spec.nodePath,
    args,
    cwd: p.resolve(spec.packageDir),
    env: importerEnvironment(spec.parentEnv ?? process.env, p.resolve(spec.tempDir), platform),
    detached: platform !== 'win32',
  };
}

// ── Process-tree kill ─────────────────────────────────────────────────────

/** The `taskkill` invocation that ends a process and its descendants on Windows. */
export function windowsTreeKillCommand(pid: number, env: NodeJS.ProcessEnv = process.env): { command: string; args: string[] } {
  const systemRoot = lookup(env, 'SystemRoot', true) || 'C:\\Windows';
  return {
    command: path.win32.join(systemRoot, 'System32', 'taskkill.exe'),
    args: ['/PID', String(pid), '/T', '/F'],
  };
}

function exited(child: ChildProcess): boolean {
  return child.exitCode !== null || child.signalCode !== null;
}

/**
 * Kill an importer process and every process it started. On Windows a plain
 * kill does not reach grandchildren, so `taskkill /T /F` ends the tree; when
 * that fails the process itself is terminated. Elsewhere the process was
 * started as a process-group leader and the group gets `SIGKILL`.
 */
export async function killProcessTree(child: ChildProcess, platform: NodeJS.Platform = process.platform): Promise<void> {
  if (child.pid === undefined || exited(child)) return;
  const pid = child.pid;
  if (platform === 'win32') {
    const { command, args } = windowsTreeKillCommand(pid);
    const ok = await new Promise<boolean>((resolve) => {
      execFile(command, args, { windowsHide: true, timeout: 10_000 }, (err) => resolve(!err));
    });
    if (!ok && !exited(child)) child.kill('SIGKILL');
    return;
  }
  try {
    process.kill(-pid, 'SIGKILL');
  } catch {
    child.kill('SIGKILL');
  }
}

function waitForExit(child: ChildProcess, ms: number): Promise<boolean> {
  if (exited(child) || child.pid === undefined) return Promise.resolve(true);
  return new Promise<boolean>((resolve) => {
    const timer = setTimeout(() => { child.off('exit', onExit); resolve(false); }, ms);
    const onExit = (): void => { clearTimeout(timer); resolve(true); };
    child.once('exit', onExit);
  });
}

const stdioClosed = new WeakSet<ChildProcess>();

function trackStdioClose(child: ChildProcess): void {
  child.once('close', () => stdioClosed.add(child));
}

function waitForStdioClose(child: ChildProcess, ms: number): Promise<void> {
  if (stdioClosed.has(child) || child.pid === undefined) return Promise.resolve();
  return new Promise<void>((resolve) => {
    const timer = setTimeout(() => { child.off('close', onClose); resolve(); }, ms);
    const onClose = (): void => { clearTimeout(timer); resolve(); };
    child.once('close', onClose);
  });
}

// ── Stdout and stderr ─────────────────────────────────────────────────────

/** What each of stdout and stderr may forward per operation. */
export interface TextLogLimits {
  /** Bytes forwarded as log lines; the rest is read and counted. */
  maxBytes: number;
  /** Longer lines are truncated. */
  maxLineChars: number;
  /** Bytes of the end of stderr kept for failure messages. */
  tailBytes: number;
}

export const DEFAULT_TEXT_LOG_LIMITS: TextLogLimits = { maxBytes: 256 * 1024, maxLineChars: 8_192, tailBytes: 8 * 1024 };

class BoundedTextLog {
  bytes = 0;
  forwardedBytes = 0;
  private partial = '';
  private tailText = '';

  constructor(
    stream: Readable | null,
    private readonly limits: TextLogLimits,
    private readonly onLine: (line: string) => void,
  ) {
    if (!stream) return;
    stream.setEncoding('utf8');
    // Always keep reading, so a flooding importer cannot block on a full pipe.
    stream.on('data', (chunk: string) => this.push(chunk));
    stream.on('end', () => this.flush());
    stream.on('error', () => {});
  }

  get droppedBytes(): number {
    return this.bytes - this.forwardedBytes;
  }

  tail(): string {
    return (this.tailText + this.partial).slice(-this.limits.tailBytes).trim();
  }

  private push(chunk: string): void {
    const size = Buffer.byteLength(chunk, 'utf8');
    this.bytes += size;
    this.tailText = (this.tailText + chunk).slice(-this.limits.tailBytes);
    if (this.forwardedBytes >= this.limits.maxBytes) return;
    const room = this.limits.maxBytes - this.forwardedBytes;
    const accepted = size <= room ? chunk : chunk.slice(0, room);
    this.forwardedBytes += Buffer.byteLength(accepted, 'utf8');
    const lines = (this.partial + accepted).split(/\r?\n/);
    this.partial = lines.pop() ?? '';
    if (this.partial.length > this.limits.maxLineChars) {
      lines.push(this.partial);
      this.partial = '';
    }
    for (const line of lines) this.emit(line);
  }

  private flush(): void {
    if (this.partial) this.emit(this.partial);
    this.partial = '';
  }

  private emit(line: string): void {
    if (!line.trim()) return;
    this.onLine(line.length > this.limits.maxLineChars ? `${line.slice(0, this.limits.maxLineChars)}… [truncated]` : line);
  }
}

// ── One operation in a process ────────────────────────────────────────────

/** The package an operation runs from: a catalog entry's paths and capabilities. */
export interface ImporterProcessTarget {
  packageDir: string;
  entryPath: string;
  capabilities?: ImporterProcessCapabilities;
}

/** Host limits for a process: heartbeats on, with a generous timeout. */
export const PROCESS_HOST_LIMITS: Partial<HostLimits> = {
  heartbeatIntervalMs: 1_000,
  heartbeatTimeoutMs: 120_000,
};

export interface ImporterProcessOptions {
  /** Defaults to `resolveImporterNodeExecutable()`. */
  nodePath?: string;
  /** Overrides the manifest's `maxHeapMb`. */
  maxHeapMb?: number;
  /** Extra input paths; the initialize body's project directory and resolved paths are always readable. */
  readPaths?: string[];
  /** Receives stdout and stderr lines, bounded by `textLimits`. */
  onOutput?: (stream: 'stdout' | 'stderr', line: string) => void;
  textLimits?: Partial<TextLogLimits>;
  /** Wait this long for the process to exit after the operation ended before killing it. */
  exitDeadlineMs?: number;
  /** Where the per-operation temporary directory is created; defaults to `os.tmpdir()`. */
  tempRoot?: string;
  parentEnv?: NodeJS.ProcessEnv;
  /** Called once the process was started, with its PID (for example to sample its memory). */
  onSpawn?: (pid: number) => void;
}

/** How the process ended, beside the protocol outcome. */
export interface ImporterProcessExit {
  pid?: number;
  exitCode: number | null;
  signal: NodeJS.Signals | null;
  /** The host killed the process tree. */
  killed: boolean;
  stdoutBytes: number;
  stderrBytes: number;
  /** Stdout and stderr bytes read but not forwarded. */
  droppedOutputBytes: number;
}

export type ImporterProcessReport = OperationReport & { process: ImporterProcessExit };

/** Readable paths for an operation: its project directory and every resolved path property. */
export function operationReadPaths(initialize: HostOperationParams['initialize']): string[] {
  return [
    ...(initialize.projectDir ? [initialize.projectDir] : []),
    ...Object.values(initialize.resolvedPaths ?? {}),
  ].filter((p) => typeof p === 'string' && p.length > 0);
}

function looksOutOfMemory(stderrTail: string): boolean {
  return /heap out of memory|Allocation failed|Reached heap limit|Fatal JavaScript out of memory/i.test(stderrTail);
}

/**
 * Run one operation in a fresh importer host process and report how it ended.
 * Never rejects for importer misbehaviour: a crash, a hang, heap exhaustion or
 * a protocol violation is a `failed` report.
 */
export async function runImporterProcessOperation(
  target: ImporterProcessTarget,
  params: Omit<HostOperationParams, 'streams'>,
  options: ImporterProcessOptions = {},
): Promise<ImporterProcessReport> {
  const textLimits = { ...DEFAULT_TEXT_LOG_LIMITS, ...options.textLimits };
  const exitDeadlineMs = options.exitDeadlineMs ?? 5_000;
  const tempDir = fs.realpathSync(fs.mkdtempSync(path.join(options.tempRoot ?? os.tmpdir(), 'ria-importer-')));
  let child: ChildProcess | null = null;
  let killed = false;
  let spawnError: Error | null = null;
  let stdout: BoundedTextLog | null = null;
  let stderr: BoundedTextLog | null = null;

  try {
    if (!fs.existsSync(target.entryPath)) {
      throw new Error(`The importer entry ${target.entryPath} does not exist; build the importer package (it produces dist/importer.mjs).`);
    }
    // Node resolves the entry before loading it. Grant the canonical package
    // location, not just an alias such as macOS /var -> /private/var. Resolve
    // the entry too, so a symlink cannot escape the package containment check.
    const packageDir = fs.realpathSync(target.packageDir);
    const entryPath = fs.realpathSync(target.entryPath);
    const readPaths = [...operationReadPaths(params.initialize), ...(options.readPaths ?? [])]
      .flatMap(file => {
        try { return [file, fs.realpathSync(file)]; } catch { return [file]; }
      });
    const launch = importerLaunch({
      nodePath: options.nodePath ?? resolveImporterNodeExecutable(),
      entryPath,
      packageDir,
      readPaths,
      tempDir,
      capabilities: target.capabilities,
      maxHeapMb: options.maxHeapMb,
      parentEnv: options.parentEnv,
    });
    // Descriptors 0–2 are stdin (unused), stdout and stderr; 3 and 4 are the protocol pipes.
    const stdio: Array<'ignore' | 'pipe'> = ['ignore', 'pipe', 'pipe'];
    while (stdio.length <= Math.max(HOST_TO_IMPORTER_FD, IMPORTER_TO_HOST_FD)) stdio.push('pipe');
    const spawned = spawn(launch.command, launch.args, {
      cwd: launch.cwd,
      env: launch.env,
      stdio,
      detached: launch.detached,
      shell: false,
      windowsHide: true,
    });
    child = spawned;
    trackStdioClose(spawned);
    spawned.on('error', (err) => { spawnError = err; });
    if (spawned.pid !== undefined) options.onSpawn?.(spawned.pid);
    stdout = new BoundedTextLog(spawned.stdout, textLimits, (line) => options.onOutput?.('stdout', line));
    stderr = new BoundedTextLog(spawned.stderr, textLimits, (line) => options.onOutput?.('stderr', line));

    const streams = {
      input: spawned.stdio[IMPORTER_TO_HOST_FD] as Readable,
      output: spawned.stdio[HOST_TO_IMPORTER_FD] as Writable,
    };
    const report = await runImporterOperation({
      ...params,
      streams,
      initialize: { ...params.initialize, tempDir },
      limits: { ...PROCESS_HOST_LIMITS, ...params.limits },
    });

    if (report.needsKill) {
      // A crash is reported when the pipe closes; give the exit a moment to
      // arrive, so a process that already ended is not reported as killed.
      if (report.status === 'failed' && report.reason === 'crash') await waitForExit(spawned, 1_000);
      if (!exited(spawned)) {
        killed = true;
        await killProcessTree(spawned);
      }
    }
    if (!(await waitForExit(spawned, exitDeadlineMs))) {
      killed = true;
      await killProcessTree(spawned);
      await waitForExit(spawned, exitDeadlineMs);
    }
    // Let the last stdout/stderr bytes arrive: 'close' follows 'exit' once
    // every stdio stream of the process has ended.
    await waitForStdioClose(spawned, 1_000);

    const exit: ImporterProcessExit = {
      ...(spawned.pid !== undefined ? { pid: spawned.pid } : {}),
      exitCode: spawned.exitCode,
      signal: spawned.signalCode,
      killed,
      stdoutBytes: stdout.bytes,
      stderrBytes: stderr.bytes,
      droppedOutputBytes: stdout.droppedBytes + stderr.droppedBytes,
    };
    return { ...describeFailure(report, exit, stderr.tail(), spawnError, options.maxHeapMb ?? target.capabilities?.maxHeapMb), process: exit };
  } catch (err) {
    if (child && !exited(child)) {
      killed = true;
      await killProcessTree(child);
    }
    const message = err instanceof Error ? err.message : String(err);
    return {
      status: 'failed',
      reason: 'host',
      message,
      diagnostics: [],
      diagnosticsDropped: 0,
      chatterDropped: 0,
      needsKill: false,
      batches: { frames: 0, written: 0, dropped: 0 },
      process: {
        ...(child?.pid !== undefined ? { pid: child.pid } : {}),
        exitCode: child?.exitCode ?? null,
        signal: child?.signalCode ?? null,
        killed,
        stdoutBytes: stdout?.bytes ?? 0,
        stderrBytes: stderr?.bytes ?? 0,
        droppedOutputBytes: (stdout?.droppedBytes ?? 0) + (stderr?.droppedBytes ?? 0),
      },
    };
  } finally {
    try {
      fs.rmSync(tempDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    } catch {
      // A leftover temporary directory is not a failure of the operation.
    }
  }
}

/** Add what the process exit tells to a crash: a start failure, the exit code, heap exhaustion. */
function describeFailure(
  report: OperationReport,
  exit: ImporterProcessExit,
  stderrTail: string,
  spawnError: Error | null,
  heapMb: number | undefined,
): OperationReport {
  if (report.status !== 'failed' || report.reason !== 'crash') return report;
  if (spawnError) {
    return { ...report, message: `the importer host process could not start: ${spawnError.message}` };
  }
  const how = exit.signal ? `signal ${exit.signal}` : `exit code ${exit.exitCode}`;
  if (looksOutOfMemory(stderrTail)) {
    return { ...report, message: `the importer ran out of memory (heap limit ${heapMb ?? DEFAULT_IMPORTER_HEAP_MB} MB; ${how})` };
  }
  const tail = stderrTail ? `; stderr: ${stderrTail.slice(-1_000)}` : '';
  return { ...report, message: `${report.message} (${how}${tail})` };
}
