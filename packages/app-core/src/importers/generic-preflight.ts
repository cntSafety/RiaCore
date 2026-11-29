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
 * generic-preflight.ts — the core's preflight for declared paths and globs
 * (importer plug-in plan WP4, proposal §3 step 3).
 *
 * Runs before the namespace is touched, from the property schema alone:
 *
 *   - a `path` property with `mustExist` must exist and be of its `kind`;
 *   - a `globList` property with `mustMatch` must match at least one file under
 *     its `matchUnder` path (the workspace root when that is unset), limited
 *     to its `extensions` and minus the patterns of its `excludedBy` list. An
 *     empty pattern list matches every file with one of the extensions.
 *
 * The importer's optional preflight hook runs after this one. Paths are
 * resolved with `resolveWorkspacePath`, so drive letters, UNC paths, spaces
 * and non-ASCII characters are handled by the platform path API.
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import type { ImporterPropertyDef, ImporterPropertySchema, ImporterPropertyValues } from '@riacore/app-contracts';
import { isPropertySet } from '@riacore/app-contracts';
import { resolveWorkspacePath } from '@riacore/importer-sdk';

/** The absolute form of every set `path` property. */
export function resolveDeclaredPaths(
  schema: ImporterPropertySchema,
  values: ImporterPropertyValues,
  workspaceRoot: string,
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const p of schema.properties) {
    if (p.type !== 'path') continue;
    const value = values[p.key];
    if (typeof value === 'string' && value.trim() !== '') out[p.key] = resolveWorkspacePath(workspaceRoot, value);
  }
  return out;
}

/**
 * Match a pattern against a forward-slash relative path. `**` matches any
 * number of segments (including none), `*` any characters within a segment.
 * The same dialect the importers' own file selection uses.
 */
export function globMatch(pattern: string, relativePath: string): boolean {
  const normPath = relativePath.replace(/\\/g, '/');
  const parts = pattern.replace(/\\/g, '/').split('**');
  let regex = '';
  for (let i = 0; i < parts.length; i++) {
    regex += parts[i].split('*').map(escapeRegex).join('[^/]*');
    if (i < parts.length - 1) {
      if (parts[i + 1].startsWith('/')) {
        regex += '(?:.*/)?';
        parts[i + 1] = parts[i + 1].slice(1);
      } else {
        regex += '.*';
      }
    }
  }
  return new RegExp(`^${regex}$`).test(normPath);
}

function escapeRegex(text: string): string {
  return text.replace(/[.+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Files under `dir` with one of `extensions` (any file when none is given).
 * Skips `node_modules` and dot entries, as the importers do. Stops after
 * `limit` matches of `accept`, so a preflight never walks more than needed.
 */
function findFiles(dir: string, extensions: string[] | undefined, accept: (relative: string) => boolean, limit: number): string[] {
  const wanted = extensions?.map((e) => e.toLowerCase());
  const found: string[] = [];
  const walk = (current: string): void => {
    let entries: string[];
    try { entries = fs.readdirSync(current); } catch { return; }
    for (const entry of entries) {
      if (found.length >= limit) return;
      if (entry === 'node_modules' || entry.startsWith('.')) continue;
      const full = path.join(current, entry);
      let stat: fs.Stats;
      try { stat = fs.statSync(full); } catch { continue; }
      if (stat.isDirectory()) {
        walk(full);
      } else if (stat.isFile() && (!wanted || wanted.includes(path.extname(entry).toLowerCase()))) {
        const relative = path.relative(dir, full).split(path.sep).join('/');
        if (accept(relative)) found.push(full);
      }
    }
  };
  walk(dir);
  return found;
}

function stringList(value: unknown, fallback: unknown): string[] {
  const list = Array.isArray(value) && value.length > 0 ? value : Array.isArray(fallback) ? fallback : [];
  return list.map(String).filter((s) => s.trim() !== '');
}

/** Files a `globList` property selects; at most `limit` are returned. */
export function selectGlobFiles(
  schema: ImporterPropertySchema,
  property: ImporterPropertyDef,
  values: ImporterPropertyValues,
  resolvedPaths: Record<string, string>,
  workspaceRoot: string,
  limit = Number.POSITIVE_INFINITY,
): { base: string; include: string[]; files: string[] } {
  const base = property.matchUnder ? resolvedPaths[property.matchUnder] ?? workspaceRoot : workspaceRoot;
  const include = stringList(values[property.key], property.default);
  const excludeDef = property.excludedBy ? schema.properties.find((p) => p.key === property.excludedBy) : undefined;
  const exclude = excludeDef ? stringList(values[excludeDef.key], excludeDef.default) : [];
  const files = findFiles(base, property.extensions, (relative) =>
    (include.length === 0 || include.some((p) => globMatch(p, relative)))
    && !exclude.some((p) => globMatch(p, relative)), limit);
  return { base, include, files };
}

/**
 * The generic preflight. Throws an `Error` naming the property label on the
 * first failed check.
 */
export function runGenericPreflight(
  schema: ImporterPropertySchema,
  values: ImporterPropertyValues,
  workspaceRoot: string,
  resolvedPaths: Record<string, string> = resolveDeclaredPaths(schema, values, workspaceRoot),
): void {
  for (const p of schema.properties) {
    if (p.type !== 'path' || !p.mustExist || !isPropertySet(values[p.key])) continue;
    const target = resolvedPaths[p.key];
    if (!target || !fs.existsSync(target)) throw new Error(`${p.label} does not exist: ${target ?? String(values[p.key])}`);
    const stat = fs.statSync(target);
    if (p.kind === 'directory' && !stat.isDirectory()) throw new Error(`${p.label} is not a directory: ${target}`);
    if (p.kind === 'file' && !stat.isFile()) throw new Error(`${p.label} is not a file: ${target}`);
  }
  for (const p of schema.properties) {
    if (p.type !== 'globList' || !p.mustMatch) continue;
    const { base, include, files } = selectGlobFiles(schema, p, values, resolvedPaths, workspaceRoot, 1);
    if (files.length === 0) {
      const kinds = p.extensions?.length ? `${p.extensions.join(', ')} ` : '';
      const patterns = include.length > 0 ? include.join(', ') : '(all files)';
      throw new Error(`No ${kinds}files matched ${patterns} (${p.label}) under: ${base}`);
    }
  }
}
