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
 * importer-presentation.ts — attribute namespaces and elements to an importer
 * from catalog data (importer plug-in plan WP4).
 *
 * The renderer receives the installed importers from `importers.listAvailable`
 * and resolves decoration through these functions instead of tables of
 * importer names. Pure; no Node or DOM dependency.
 */

import type { ImporterConceptPresentation, ImporterInfo } from './provisioning-types.js';

/**
 * The registered name a metamodel registration key extends. Version 1 of a
 * family is registered under its name; version n >= 2 under `<name>@<n>`
 * (importer plug-in plan WP9). Family names cannot contain `@`, so the split
 * is exact. For presentation only: which importer decorates a namespace is
 * the same for every version of its family. Family, version and schema
 * identity come from the metamodel row, never from this key.
 */
export function metamodelRegistrationBase(key: string): string {
  const match = /^(.+)@[1-9]\d*$/.exec(key);
  return match ? match[1] : key;
}

/** `true` when `metamodel` is a registered name (any version) of the importer's metamodel. */
export function writesMetamodel(importer: ImporterInfo, registrationKey: string): boolean {
  const m = importer.metamodel;
  const metamodel = registrationKey ? metamodelRegistrationBase(registrationKey) : registrationKey;
  if (!m || !metamodel) return false;
  if (m.aliases?.includes(metamodel)) return true;
  return m.registeredName === 'per-namespace'
    ? metamodel.startsWith(`${m.family}_`) && metamodel.length > m.family.length + 1
    : metamodel === m.family;
}

/** The importer whose metamodel is registered as `metamodel`, if any. */
export function importerForMetamodel(importers: readonly ImporterInfo[] | undefined, metamodel: string): ImporterInfo | null {
  return (importers ?? []).find((i) => writesMetamodel(i, metamodel)) ?? null;
}

/** The importer serving `sourceType`, if any. */
export function importerForSourceType(importers: readonly ImporterInfo[] | undefined, sourceType: string): ImporterInfo | null {
  return (importers ?? []).find((i) => i.sourceType === sourceType) ?? null;
}

/**
 * Concept decoration declared by the importers' package data, merged into one
 * flat map. Exact keys come first; prefix patterns (`need_*`) are kept as
 * patterns for {@link conceptPresentationFor}. Importers are merged in the
 * given (catalog) order, so the result is deterministic.
 */
export function importerConceptPresentations(importers: readonly ImporterInfo[] | undefined): Record<string, ImporterConceptPresentation> {
  const out: Record<string, ImporterConceptPresentation> = {};
  for (const importer of importers ?? []) Object.assign(out, importer.presentation?.concepts ?? {});
  return out;
}

/** Look a concept up in a map from {@link importerConceptPresentations}: exact key, then the longest matching prefix pattern. */
export function conceptPresentationFor<T>(map: Record<string, T> | undefined, concept: string): T | undefined {
  if (!map) return undefined;
  if (Object.prototype.hasOwnProperty.call(map, concept)) return map[concept];
  let best: string | null = null;
  for (const key of Object.keys(map)) {
    if (!key.endsWith('*')) continue;
    const prefix = key.slice(0, -1);
    if (prefix && concept.startsWith(prefix) && (best === null || prefix.length > best.length - 1)) best = key;
  }
  return best === null ? undefined : map[best];
}
