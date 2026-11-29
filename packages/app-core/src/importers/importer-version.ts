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
 * importer-version.ts — exact importer version keys and version order
 * (importer plug-in plans WP13, WP16). Shared by the catalog, the policy and
 * enablement without import cycles.
 */

/** An exact importer version key. */
export function importerVersionKey(importerId: string, version: string): string {
  return `${importerId}@${version}`;
}

/** Policy operands may omit minor/patch; build metadata does not affect order. */
const ORDERABLE_VERSION = /^(0|[1-9]\d*)(?:\.(0|[1-9]\d*))?(?:\.(0|[1-9]\d*))?(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/;

function parsedVersion(version: string): { core: string[]; prerelease: string[] } | null {
  const match = ORDERABLE_VERSION.exec(version);
  if (!match || match[0] !== version) return null;
  const prerelease = match[4]?.split('.') ?? [];
  if (prerelease.some((part) => /^0\d+$/.test(part))) return null;
  return { core: [match[1], match[2] ?? '0', match[3] ?? '0'], prerelease };
}

export function importerVersionOrderProblem(version: string): string | null {
  return parsedVersion(version) ? null : `version ${JSON.stringify(version)} is not a semantic version or abbreviated numeric version`;
}

/** Compare arbitrary-size numeric identifiers without rounding them through Number. */
function compareNumeric(a: string, b: string): number {
  if (a.length !== b.length) return a.length < b.length ? -1 : 1;
  return a === b ? 0 : a < b ? -1 : 1;
}

/** SemVer precedence; `1` and `1.0` mean `1.0.0` in policy operands. */
export function compareImporterVersions(a: string, b: string): number {
  const pa = parsedVersion(a);
  const pb = parsedVersion(b);
  if (!pa || !pb) throw new TypeError(importerVersionOrderProblem(!pa ? a : b)!);
  for (let i = 0; i < 3; i++) {
    const cmp = compareNumeric(pa.core[i], pb.core[i]);
    if (cmp !== 0) return cmp;
  }
  if (pa.prerelease.length === 0 || pb.prerelease.length === 0) {
    return pa.prerelease.length === pb.prerelease.length ? 0 : pa.prerelease.length === 0 ? 1 : -1;
  }
  for (let i = 0; i < Math.max(pa.prerelease.length, pb.prerelease.length); i++) {
    const x = pa.prerelease[i];
    const y = pb.prerelease[i];
    if (x === undefined || y === undefined) return x === undefined ? -1 : 1;
    if (x === y) continue;
    const numericX = /^\d+$/.test(x);
    const numericY = /^\d+$/.test(y);
    if (numericX && numericY) return compareNumeric(x, y);
    if (numericX !== numericY) return numericX ? -1 : 1;
    return x < y ? -1 : 1;
  }
  return 0;
}
