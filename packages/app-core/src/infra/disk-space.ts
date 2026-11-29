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
 * Free disk space checks for the workspace volume.
 *
 * A fixed reserve, not an estimate: the size an import adds depends on the
 * source, its configuration and whether it is a delta, so it cannot be predicted
 * reliably up front. Instead the volume must keep
 *
 *     reserve = max(2 GiB, 2 × current graph database size)
 *
 * free. That leaves room to finish safely — mark a run failed, checkpoint the
 * database, store ria-data/, run Git and keep logging — whatever the import was
 * going to add. Long imports re-check between write batches (see
 * createDiskReserveGuard), so they stop while that room still exists instead of
 * running the disk full.
 *
 * Every check degrades open: when the volume cannot be queried (an unsupported
 * filesystem, a network share without quota information) nothing is blocked.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { graphDbFiles } from '../db/graph-engine.js';

const GIB = 1024 ** 3;

/** Minimum free space kept on the workspace volume. */
export const DISK_RESERVE_MIN_BYTES = 2 * GIB;
/** Multiple of the current graph database size kept free when that is larger. */
export const DISK_RESERVE_DB_FACTOR = 2;
/** Minimum interval between two checks made by a reserve guard. */
export const DISK_RESERVE_GUARD_INTERVAL_MS = 2000;

export interface DiskSpaceInfo {
  /** Bytes available to this (non-privileged) process. */
  freeBytes: number;
  totalBytes: number;
}

/** Reads free space for an existing path. Replaceable for tests. */
export type DiskSpaceProbe = (existingPath: string) => Promise<DiskSpaceInfo>;

const statfsProbe: DiskSpaceProbe = async (existingPath) => {
  const s = await fs.promises.statfs(existingPath);
  return { freeBytes: Number(s.bavail) * Number(s.bsize), totalBytes: Number(s.blocks) * Number(s.bsize) };
};

let probe: DiskSpaceProbe = statfsProbe;

/**
 * Replace the free-space probe (tests and fault injection). Pass null to
 * restore the real statfs probe.
 */
export function setDiskSpaceProbe(next: DiskSpaceProbe | null): void {
  probe = next ?? statfsProbe;
}

/** Nearest existing ancestor of `dir` (statfs needs an existing path). */
function nearestExisting(dir: string): string {
  let current = path.resolve(dir);
  while (!fs.existsSync(current)) {
    const parent = path.dirname(current);
    if (parent === current) break;
    current = parent;
  }
  return current;
}

/** Root of the volume holding `dir`: `C:\`, `\\server\share\` or `/`. */
export function volumeRoot(dir: string, platform: NodeJS.Platform = process.platform): string {
  const paths = platform === 'win32' ? path.win32 : path.posix;
  return paths.parse(paths.resolve(dir)).root;
}

/** Free space of the volume holding `dir`, or null when it cannot be read. */
export async function getFreeSpace(dir: string): Promise<DiskSpaceInfo | null> {
  try {
    const info = await probe(nearestExisting(dir));
    if (!Number.isFinite(info.freeBytes) || info.freeBytes < 0) return null;
    return info;
  } catch {
    return null;
  }
}

async function pathSize(target: string): Promise<number> {
  let stat: fs.Stats;
  try {
    stat = await fs.promises.stat(target);
  } catch {
    return 0; // missing files (e.g. no WAL yet) count as empty
  }
  if (!stat.isDirectory()) return stat.size;
  let total = 0;
  let entries: string[] = [];
  try {
    entries = await fs.promises.readdir(target);
  } catch {
    return 0;
  }
  for (const entry of entries) total += await pathSize(path.join(target, entry));
  return total;
}

/** Size on disk of every configured engine's database, WAL and bookkeeping. */
export async function graphDbSizeBytes(workingDir: string): Promise<number> {
  let total = 0;
  for (const file of graphDbFiles(path.join(workingDir, 'db'))) total += await pathSize(file);
  return total;
}

/** The reserve for a database of `dbBytes`: max(2 GiB, 2 × dbBytes). */
export function computeDiskReserve(dbBytes: number): number {
  return Math.max(DISK_RESERVE_MIN_BYTES, DISK_RESERVE_DB_FACTOR * dbBytes);
}

export interface DiskReserveStatus {
  /** False only when free space was read and is below the reserve. */
  ok: boolean;
  volume: string;
  /** Null when the volume could not be queried. */
  freeBytes: number | null;
  requiredBytes: number;
  dbBytes: number;
}

/** Compare the free space of the workspace volume with its reserve. */
export async function checkDiskReserve(workingDir: string): Promise<DiskReserveStatus> {
  const dbBytes = await graphDbSizeBytes(workingDir);
  const requiredBytes = computeDiskReserve(dbBytes);
  const info = await getFreeSpace(workingDir);
  const freeBytes = info?.freeBytes ?? null;
  return {
    ok: freeBytes === null || freeBytes >= requiredBytes,
    volume: volumeRoot(workingDir),
    freeBytes,
    requiredBytes,
    dbBytes,
  };
}

/** Human-readable size: `512 B`, `1.4 MB`, `2.0 GiB`-style binary units. */
export function formatBytes(bytes: number): string {
  const units = ['B', 'KiB', 'MiB', 'GiB', 'TiB'];
  let value = bytes;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit++;
  }
  return unit === 0 ? `${value} B` : `${value.toFixed(1)} ${units[unit]}`;
}

/** Sentence explaining the shortfall, shared by every message. */
export function describeDiskShortfall(status: DiskReserveStatus): string {
  const free = status.freeBytes === null ? 'unknown' : formatBytes(status.freeBytes);
  const basis = status.requiredBytes > DISK_RESERVE_MIN_BYTES
    ? `${DISK_RESERVE_DB_FACTOR} × database size ${formatBytes(status.dbBytes)}`
    : `minimum reserve`;
  return `${free} free on ${status.volume}, at least ${formatBytes(status.requiredBytes)} required (${basis})`;
}

export class InsufficientDiskSpaceError extends Error {
  readonly code = 'INSUFFICIENT_DISK_SPACE';
  readonly status: DiskReserveStatus;

  constructor(message: string, status: DiskReserveStatus) {
    super(message);
    this.name = 'InsufficientDiskSpaceError';
    this.status = status;
  }

  static is(err: unknown): err is InsufficientDiskSpaceError {
    return err instanceof Error && (err as { code?: unknown }).code === 'INSUFFICIENT_DISK_SPACE';
  }
}

/**
 * Throw InsufficientDiskSpaceError when the workspace volume is below its
 * reserve. `operation` names what is refused, e.g. "start the import".
 */
export async function assertDiskReserve(workingDir: string, operation: string): Promise<DiskReserveStatus> {
  const status = await checkDiskReserve(workingDir);
  if (!status.ok) {
    throw new InsufficientDiskSpaceError(
      `Not enough free disk space to ${operation}: ${describeDiskShortfall(status)}. ` +
      'Free up disk space and try again.',
      status,
    );
  }
  return status;
}

/**
 * A throttled reserve check for long-running writes: call it before every
 * write batch; it queries the volume at most once per `intervalMs` and throws
 * InsufficientDiskSpaceError (with `message(status)`) once free space falls
 * below the reserve.
 */
export function createDiskReserveGuard(
  workingDir: string,
  message: (status: DiskReserveStatus) => string,
  intervalMs: number = DISK_RESERVE_GUARD_INTERVAL_MS,
  now: () => number = Date.now,
): () => Promise<void> {
  let lastCheck = -Infinity;
  let latest: Promise<void> | undefined;
  let stopped: InsufficientDiskSpaceError | undefined;
  return () => {
    if (stopped) return Promise.reject(stopped);
    const t = now();
    if (!latest || t - lastCheck >= intervalMs) {
      lastCheck = t;
      latest = checkDiskReserve(workingDir).then(status => {
        if (!status.ok) {
          stopped = new InsufficientDiskSpaceError(message(status), status);
          throw stopped;
        }
      });
    }
    // Concurrent batches await the same probe. A failed check remains fatal
    // for this run, even if a later batch arrives inside the throttle interval.
    return latest;
  };
}

const DISK_FULL_CODES = new Set(['ENOSPC', 'EDQUOT']);
const DISK_FULL_PATTERNS = [
  /no space left on device/i,
  /out of disk ?space/i,
  /not enough space on the disk/i,
  /disk (is )?full/i,
  /disk quota exceeded/i,
];

/**
 * Whether `err` reports a full disk: Node's ENOSPC/EDQUOT codes or the messages
 * of child processes and native engines (Git prints "Out of diskspace",
 * Windows "There is not enough space on the disk"). Follows `cause` chains.
 */
export function isDiskFullError(err: unknown): boolean {
  const seen = new Set<unknown>();
  let current: unknown = err;
  while (current !== undefined && current !== null && !seen.has(current)) {
    seen.add(current);
    if (typeof current === 'string') return DISK_FULL_PATTERNS.some((p) => p.test(current as string));
    if (typeof current !== 'object') return false;
    const code = (current as { code?: unknown }).code;
    if (typeof code === 'string' && DISK_FULL_CODES.has(code)) return true;
    const message = (current as { message?: unknown }).message;
    if (typeof message === 'string' && DISK_FULL_PATTERNS.some((p) => p.test(message))) return true;
    current = (current as { cause?: unknown }).cause;
  }
  return false;
}
