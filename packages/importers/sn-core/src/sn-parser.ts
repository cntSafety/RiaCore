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
import { readFileSync } from 'node:fs';

export interface JsonSchemaProperty {
  field_type?: string;
  type?: string | string[];
  items?: { type?: string | string[] };
  description?: string;
  required?: boolean;
}

export interface NeedRecord {
  id: string;
  type: string;
  attributes: Record<string, unknown>;
}

export interface ParsedNeedsModel {
  selectedVersion: string;
  needsFilePath: string;
  needs: NeedRecord[];
  properties: Record<string, JsonSchemaProperty>;
  linkFieldNames: string[];
  backlinkFieldNames: string[];
  skippedElements: Map<string, number>;
}

interface NeedsVersionSection {
  needs?: Record<string, Record<string, unknown>>;
  needs_schema?: { properties?: Record<string, JsonSchemaProperty> };
}

interface NeedsRoot {
  current_version?: string;
  versions?: Record<string, NeedsVersionSection>;
}

function normalizeTypeName(value: string): string {
  return value
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '') || 'unknown';
}

function selectVersion(root: NeedsRoot, explicitVersion?: string): string {
  const versions = root.versions ?? {};
  const keys = Object.keys(versions);
  if (keys.length === 0) {
    throw new Error('needs.json has no versions section');
  }

  if (explicitVersion && versions[explicitVersion]) {
    return explicitVersion;
  }

  if (root.current_version && versions[root.current_version]) {
    return root.current_version;
  }

  if (versions['']) {
    return '';
  }

  return keys.sort()[keys.length - 1];
}

/**
 * Fields every Sphinx-Needs need carries. They are declared on `need_base`
 * even when needs.json has no `needs_schema` (minimal files, older exports),
 * because the shipped categorization rules match on `type` and project
 * `title`, `id` and `content`, and the generated effective schema is
 * validated strictly against them (RIA-GAP-176).
 */
export const CORE_NEED_FIELDS: Readonly<Record<string, JsonSchemaProperty>> = {
  id: { type: 'string', description: 'Need ID' },
  type: { type: 'string', description: 'Need type' },
  type_name: { type: 'string', description: 'Display name of the need type' },
  title: { type: 'string', description: 'Need title' },
  content: { type: 'string', description: 'Need content' },
  status: { type: ['string', 'null'], description: 'Need status' },
  tags: { type: 'array', items: { type: 'string' }, description: 'Need tags' },
  docname: { type: ['string', 'null'], description: 'Document the need is defined in' },
  links: { field_type: 'links', type: 'array', items: { type: 'string' }, description: 'Links to other needs' },
};

/** The JSON type of one field value for an inferred property; null when it cannot be one. */
function inferredType(value: unknown): string | null {
  if (typeof value === 'string') return 'string';
  if (typeof value === 'boolean') return 'boolean';
  if (typeof value === 'number') return Number.isInteger(value) ? 'integer' : 'number';
  if (Array.isArray(value) && value.every((item) => typeof item === 'string')) return 'array';
  return null;
}

/**
 * The need properties of a needs.json version: its `needs_schema` when
 * present, else fields inferred from the needs themselves (scalars and
 * string lists; `_back` backlink fields are left to their link fields), with
 * the core fields added where missing. A complete `needs_schema` already
 * declares the core fields, so its generated schema is unchanged.
 */
function needProperties(
  schema: Record<string, JsonSchemaProperty> | undefined,
  needs: Record<string, unknown>[],
): Record<string, JsonSchemaProperty> {
  const properties: Record<string, JsonSchemaProperty> = { ...(schema ?? {}) };
  if (!schema) {
    const inferred = new Map<string, Set<string>>();
    for (const need of needs) {
      for (const [field, value] of Object.entries(need)) {
        if (field in CORE_NEED_FIELDS || field.endsWith('_back') || value === null || value === undefined) continue;
        const type = inferredType(value);
        const types = inferred.get(field) ?? new Set<string>();
        types.add(type ?? 'unsupported');
        inferred.set(field, types);
      }
    }
    for (const [field, types] of [...inferred].sort(([a], [b]) => a.localeCompare(b))) {
      if (types.has('unsupported')) continue;
      const [only] = types;
      properties[field] = types.size === 1 && only === 'array'
        ? { type: 'array', items: { type: 'string' } }
        : { type: types.size === 1 ? only : 'string' };
    }
  }
  for (const [field, property] of Object.entries(CORE_NEED_FIELDS)) {
    if (!(field in properties)) properties[field] = property;
  }
  return properties;
}

export function parseNeedsFile(needsFilePath: string, explicitVersion?: string): ParsedNeedsModel {
  const raw = readFileSync(needsFilePath, 'utf-8');
  const root = JSON.parse(raw) as NeedsRoot;

  const selectedVersion = selectVersion(root, explicitVersion);
  const versionBlock = root.versions?.[selectedVersion];
  if (!versionBlock) {
    throw new Error(`Selected version '${selectedVersion}' not found in needs.json`);
  }

  const needsMap = versionBlock.needs ?? {};
  const properties = needProperties(versionBlock.needs_schema?.properties, Object.values(needsMap));
  const linkFieldNames = Object.entries(properties)
    .filter(([, p]) => p.field_type === 'links')
    .map(([name]) => name)
    .sort();
  const backlinkFieldNames = Object.entries(properties)
    .filter(([, p]) => p.field_type === 'backlinks')
    .map(([name]) => name)
    .sort();

  const skippedElements = new Map<string, number>();
  const needs: NeedRecord[] = [];

  for (const [fallbackId, obj] of Object.entries(needsMap)) {
    const id = typeof obj.id === 'string' && obj.id.trim().length > 0 ? obj.id : fallbackId;
    const typeRaw = typeof obj.type === 'string' ? obj.type : 'unknown';
    const type = normalizeTypeName(typeRaw);

    if (!id) {
      skippedElements.set('missing_id', (skippedElements.get('missing_id') ?? 0) + 1);
      continue;
    }

    needs.push({
      id,
      type,
      attributes: obj,
    });
  }

  return {
    selectedVersion,
    needsFilePath,
    needs,
    properties,
    linkFieldNames,
    backlinkFieldNames,
    skippedElements,
  };
}

export function parseLinkToken(token: string): { targetId: string; condition?: string } {
  const trimmed = token.trim();
  const m = /^(.+?)\[(.+)\]$/.exec(trimmed);
  if (!m) {
    return { targetId: trimmed };
  }
  return {
    targetId: m[1].trim(),
    condition: m[2].trim(),
  };
}
