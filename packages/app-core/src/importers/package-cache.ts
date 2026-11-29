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
 * package-cache.ts — the per-user extraction cache of verified importer
 * packages (importer plug-in plan WP14, proposal §2 "Plug-in folders" and
 * §11 "Archive safety").
 *
 * A `.riaimporter` file is verified completely (`verifyPackage` of the SDK)
 * and extracted into `<cacheDir>/<archive sha256>/`. The entry is written to
 * a temporary sibling directory, every file is resolved under it with path
 * APIs and checked for containment, files are made read-only, and only then
 * is the directory renamed into place, so a cache entry is published only
 * after complete verification. Before an entry is used it is verified again
 * against the package's file list: a missing, changed or additional file
 * makes the entry stale, and it is deleted and extracted again from the
 * archive. The cache is disposable; nothing is inferred from its presence.
 *
 * Where the cache directory lives is the shared state resolver's decision
 * (plan WP15); this module takes it as a parameter.
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import { randomBytes } from 'node:crypto';
import { readPackageArchive } from './package-file.js';
import {
  CONTROL_ENTRIES,
  sha256Hex,
  verifyPackage,
  type FileDigest,
  type VerifiedPackage,
  type VerifyOptions,
} from '@riacore/importer-sdk/dist/package/index.js';

export interface CachedPackage {
  /** Absolute directory of the extracted, verified package. */
  dir: string;
  verified: VerifiedPackage;
  /** True when this call extracted it (a new or a stale entry). */
  extracted: boolean;
}

/** Resolve a POSIX entry path under `root`; throws when it would leave it. */
export function containedPath(root: string, entry: string): string {
  const full = path.resolve(root, ...entry.split('/'));
  const rel = path.relative(root, full);
  if (rel === '' || rel.startsWith('..') || path.isAbsolute(rel)) {
    throw new Error(`entry ${JSON.stringify(entry)} resolves outside the extraction directory`);
  }
  return full;
}

function listFiles(dir: string, prefix = ''): string[] {
  const out: string[] = [];
  for (const d of fs.readdirSync(dir, { withFileTypes: true })) {
    const rel = prefix ? `${prefix}/${d.name}` : d.name;
    if (d.isDirectory()) out.push(...listFiles(path.join(dir, d.name), rel));
    else out.push(rel);
  }
  return out;
}

/**
 * Problems of a cache entry against the package's verified file list, or an
 * empty list when it is exactly that package. Symbolic links and other
 * non-regular files are problems.
 */
export function cacheEntryProblems(dir: string, files: readonly FileDigest[], control: ReadonlyMap<string, Buffer>): string[] {
  const rootProblem = entryRootProblem(dir);
  if (rootProblem) return [rootProblem];
  const problems: string[] = [];
  const expected = new Map<string, string>(files.map((f) => [f.path, f.sha256]));
  for (const [name, data] of control) expected.set(name, sha256Hex(data));
  let present: string[];
  try {
    present = listFiles(dir);
  } catch (err) {
    return [`cannot read the cache entry: ${err instanceof Error ? err.message : String(err)}`];
  }
  for (const rel of present) {
    const full = path.join(dir, ...rel.split('/'));
    const stat = fs.lstatSync(full);
    if (!stat.isFile()) { problems.push(`${rel} is not a regular file`); continue; }
    const digest = expected.get(rel.normalize('NFC'));
    if (digest === undefined) { problems.push(`${rel} is not part of the package`); continue; }
    if (sha256Hex(fs.readFileSync(full)) !== digest) problems.push(`${rel} was modified`);
  }
  const presentSet = new Set(present.map((p) => p.normalize('NFC')));
  for (const name of expected.keys()) if (!presentSet.has(name)) problems.push(`${name} is missing`);
  return problems;
}

/**
 * The entry directory itself must be a real directory directly inside the
 * cache directory: not a symbolic link, junction or other reparse point that
 * would make a verified-looking tree elsewhere count as the cache entry.
 */
function entryRootProblem(dir: string): string | null {
  let stat: fs.Stats;
  try {
    stat = fs.lstatSync(dir);
  } catch (err) {
    return `cannot read the cache entry: ${err instanceof Error ? err.message : String(err)}`;
  }
  if (stat.isSymbolicLink() || !stat.isDirectory()) return 'the cache entry is not a directory (a link or another file type)';
  try {
    const real = fs.realpathSync.native(dir);
    const expected = path.join(fs.realpathSync.native(path.dirname(dir)), path.basename(dir));
    if (path.relative(expected, real) !== '') return 'the cache entry resolves outside the cache directory';
  } catch (err) {
    return `cannot resolve the cache entry: ${err instanceof Error ? err.message : String(err)}`;
  }
  return null;
}

function removeTree(dir: string): void {
  let stat: fs.Stats;
  try { stat = fs.lstatSync(dir); } catch { return; }
  // A link in place of an entry is removed itself; what it points to is not touched.
  if (stat.isSymbolicLink() || !stat.isDirectory()) {
    try { fs.unlinkSync(dir); } catch { fs.rmdirSync(dir); }
    return;
  }
  // Read-only files must be made writable before Windows lets them go.
  for (const rel of listFiles(dir)) {
    try { fs.chmodSync(path.join(dir, ...rel.split('/')), 0o644); } catch { /* best effort */ }
  }
  fs.rmSync(dir, { recursive: true, force: true });
}

function controlEntries(verified: VerifiedPackage): Map<string, Buffer> {
  const control = new Map<string, Buffer>();
  for (const name of CONTROL_ENTRIES) {
    const data = verified.control.get(name);
    if (data) control.set(name, data);
  }
  return control;
}

/**
 * Verify `archivePath` and return its cache entry, extracting it when it is
 * missing or stale. Throws `PackageVerificationError` for a package that does
 * not verify; nothing is written for it.
 */
export function cachePackage(archivePath: string, cacheDir: string, options: VerifyOptions = {}): CachedPackage {
  const archive = readPackageArchive(archivePath);
  const verified = verifyPackage(archive, options);
  const control = controlEntries(verified);
  const root = path.resolve(cacheDir);
  const dir = path.join(root, verified.archiveSha256);

  if (fs.existsSync(dir)) {
    if (cacheEntryProblems(dir, verified.files, control).length === 0) return { dir, verified, extracted: false };
    removeTree(dir);
  }

  fs.mkdirSync(root, { recursive: true });
  const tmp = path.join(root, `.tmp-${verified.archiveSha256.slice(0, 16)}-${process.pid}-${randomBytes(4).toString('hex')}`);
  fs.mkdirSync(tmp);
  try {
    const all = new Map<string, Buffer>([...control, ...verified.payload]);
    for (const [name, data] of all) {
      const full = containedPath(tmp, name);
      fs.mkdirSync(path.dirname(full), { recursive: true });
      fs.writeFileSync(full, data, { flag: 'wx' });
      fs.chmodSync(full, 0o444);
    }
    const problems = cacheEntryProblems(tmp, verified.files, control);
    if (problems.length > 0) throw new Error(`extraction check failed: ${problems.join('; ')}`);
    try {
      fs.renameSync(tmp, dir);
    } catch (err) {
      // Another process published the same digest first: use it if it verifies.
      if (fs.existsSync(dir) && cacheEntryProblems(dir, verified.files, control).length === 0) {
        removeTree(tmp);
        return { dir, verified, extracted: false };
      }
      throw err;
    }
  } catch (err) {
    removeTree(tmp);
    throw err;
  }
  return { dir, verified, extracted: true };
}

/** Verify a cache entry again right before its code runs; throws when it changed. */
export function reverifyCacheEntry(cached: CachedPackage): void {
  const problems = cacheEntryProblems(cached.dir, cached.verified.files, controlEntries(cached.verified));
  if (problems.length > 0) throw new Error(`the cached package at ${cached.dir} changed since it was verified: ${problems.join('; ')}`);
}

