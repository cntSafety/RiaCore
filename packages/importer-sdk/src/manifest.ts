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
 * manifest.ts — the importer package manifest (`riaimporter.json`).
 *
 * The core learns an importer from this file only: its identity and version,
 * the source type it serves, the immediate metamodel family it writes and the
 * hints used to *suggest* it for an unclaimed configuration. The core never
 * evaluates importer code to read a manifest.
 *
 * See the importer plug-in proposal §1 (Manifest) and §5 (metamodel
 * ownership). Fields the proposal defines for later phases (migrations,
 * categorization, views, assistant hints) are accepted but not interpreted
 * yet.
 */

import { z } from 'zod';

/** The only protocol this SDK speaks. */
export const IMPORTER_PROTOCOL = 'ria-importer/1';

/** Windows device names, reserved with or without an extension. */
const WINDOWS_RESERVED = new Set([
  'con', 'prn', 'aux', 'nul',
  'com1', 'com2', 'com3', 'com4', 'com5', 'com6', 'com7', 'com8', 'com9',
  'lpt1', 'lpt2', 'lpt3', 'lpt4', 'lpt5', 'lpt6', 'lpt7', 'lpt8', 'lpt9',
  'com¹', 'com²', 'com³', 'lpt¹', 'lpt²', 'lpt³',
]);

const ID_SEGMENT = /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/;
const MAX_ID_LENGTH = 128;

/**
 * Validate an importer ID: lowercase ASCII dot-separated segments of letters,
 * digits and internal hyphens. Empty segments, `.`/`..`, trailing dots or
 * spaces and Windows reserved device names are refused, because an ID becomes
 * part of package file names (`<id>-<version>.riaimporter`). Returns the
 * problem, or `null` for a valid ID.
 */
export function importerIdProblem(id: string): string | null {
  if (typeof id !== 'string' || id.length === 0) return 'importer id is empty';
  if (id.length > MAX_ID_LENGTH) return `importer id is longer than ${MAX_ID_LENGTH} characters`;
  if (/[\s]$/.test(id) || id.endsWith('.')) return 'importer id ends with a dot or space';
  const segments = id.split('.');
  if (segments.length < 2) return 'importer id needs at least two dot-separated segments';
  for (const segment of segments) {
    if (segment === '') return 'importer id has an empty segment';
    if (!ID_SEGMENT.test(segment)) {
      return `importer id segment '${segment}' must be lowercase ASCII letters, digits and internal hyphens`;
    }
    if (WINDOWS_RESERVED.has(segment)) return `importer id segment '${segment}' is a Windows reserved device name`;
  }
  // The file name `<id>-<version>.riaimporter` starts with the first segment;
  // a reserved first segment would also be refused above.
  return null;
}

/** Strict semantic version with optional prerelease, no build metadata. */
const SEMVER = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/;

export function importerVersionProblem(version: string): string | null {
  const match = SEMVER.exec(version);
  if (!match || match[0] !== version) return `importer version '${version}' is not a semantic version (x.y.z)`;
  const prerelease = version.split('-').slice(1).join('-');
  if (prerelease.split('.').some((part) => /^0\d+$/.test(part))) return `importer version '${version}' has a numeric prerelease identifier with a leading zero`;
  if (version.length > 64) return 'importer version is longer than 64 characters';
  return null;
}

/**
 * A path inside the package: relative, forward slashes, no `..`, no drive or
 * UNC prefix, no empty or reserved segment. Package paths are logical; the
 * catalog builds filesystem paths from them with the path APIs.
 */
export function packagePathProblem(value: string): string | null {
  if (typeof value !== 'string' || value === '') return 'package path is empty';
  if (value.includes('\\')) return `package path '${value}' must use forward slashes`;
  if (value.startsWith('/') || /^[A-Za-z]:/.test(value)) return `package path '${value}' must be relative`;
  for (const segment of value.split('/')) {
    if (segment === '' || segment === '.' || segment === '..') return `package path '${value}' has an empty, '.' or '..' segment`;
    if (/[<>:"|?*\u0000-\u001f]/.test(segment)) return `package path '${value}' has a character that is not portable`;
    if (/[. ]$/.test(segment)) return `package path '${value}' has a segment ending in a dot or space`;
    const stem = segment.split('.')[0].toLowerCase();
    if (WINDOWS_RESERVED.has(stem)) return `package path '${value}' has a Windows reserved name`;
  }
  return null;
}

const refine = (check: (value: string) => string | null) => (value: string, ctx: z.RefinementCtx) => {
  const problem = check(value);
  if (problem) ctx.addIssue({ code: 'custom', message: problem });
};

const packagePath = z.string().superRefine(refine(packagePathProblem));
const snakeName = z.string().regex(/^[a-z][a-z0-9_]*$/, 'must be lowercase snake_case');

/**
 * Declarative detection hints. They only ever *suggest* an importer for a
 * configuration that names none; a source's stored importer ID is
 * authoritative. A rule matches when all of its conditions hold; a manifest
 * matches when any rule does.
 */
const detectRule = z.object({
  /** Every token occurs in the lower-cased configuration file name. */
  filenameContains: z.array(z.string().min(1)).min(1).optional(),
  /** The `format` value, lower-cased, contains this token. */
  formatContains: z.string().min(1).optional(),
  /** Each key holds a string value. */
  stringKeys: z.array(z.string().min(1)).min(1).optional(),
  /** At least one of these keys appears under `elements`. */
  elementKeys: z.array(z.string().min(1)).min(1).optional(),
  /** At least one `files.include` pattern contains this token (case-insensitive). */
  includeContains: z.string().min(1).optional(),
}).strict().refine((rule) => Object.keys(rule).length > 0, 'a detect rule needs at least one condition');

export type ImporterDetectRule = z.infer<typeof detectRule>;

const metamodel = z.object({
  /** Family name. Today's names (`SW_ARXML`, …) are kept as the family name. */
  name: z.string().regex(/^[A-Za-z][A-Za-z0-9_]*$/, 'must be an identifier'),
  /** `static`: one descriptor per version. `generated`: a base plus bounded extensions (§5). */
  kind: z.enum(['static', 'generated']),
  /** The newest metamodel version this importer version writes. */
  version: z.number().int().min(1),
  /** Every metamodel version this importer version writes, with its descriptor. */
  writes: z.record(z.string().regex(/^[1-9]\d*$/), packagePath),
  /**
   * How the registered metamodel is named in a workspace today. `family`: the
   * family name. `per-namespace`: `<family>_<normalized namespace>`, the legacy
   * naming of generated Sphinx-Needs schemas. This is the registration key of
   * metamodel version 1; version n >= 2 registers as `<name>@<n>`. Since WP9
   * the key resolves to an immutable schema identity through its metamodel
   * row; consumers read family and version from that row.
   */
  registeredName: z.enum(['family', 'per-namespace']).default('family'),
  /** Legacy registered names, for display and migration only. */
  aliases: z.array(z.string()).optional(),
  extensionPolicy: z.record(z.string(), z.unknown()).optional(),
  /**
   * Descriptor digests (`ria-metamodel-descriptor/1`) that a version written
   * here had before it was amended in place, by version. Only for versions
   * that were never released: a workspace that registered one of them is
   * rebound to the current descriptor on its next import instead of being
   * refused as conflicted. A released version is never amended; it gets a new
   * version number.
   */
  supersedes: z.record(z.string().regex(/^[1-9]\d*$/), z.array(z.string().regex(/^[0-9a-f]{64}$/))).optional(),
}).strict().superRefine((value, ctx) => {
  for (const key of Object.keys(value.supersedes ?? {})) {
    if (!(key in value.writes)) {
      ctx.addIssue({ code: 'custom', message: `metamodel.supersedes lists version ${key}, which metamodel.writes does not` });
    }
  }
  if (!(String(value.version) in value.writes)) {
    ctx.addIssue({ code: 'custom', message: `metamodel.writes must include the newest version ${value.version}` });
  }
  for (const key of Object.keys(value.writes)) {
    if (Number(key) > value.version) {
      ctx.addIssue({ code: 'custom', message: `metamodel.writes lists version ${key}, newer than metamodel.version ${value.version}` });
    }
  }
});

export const ImporterManifestSchema = z.object({
  id: z.string().superRefine(refine(importerIdProblem)),
  displayName: z.string().min(1).max(120),
  version: z.string().superRefine(refine(importerVersionProblem)),
  publisher: z.string().min(1).max(120),
  protocol: z.literal(IMPORTER_PROTOCOL),
  engines: z.object({ riacore: z.string().optional(), node: z.string().optional() }).strict().optional(),
  entry: packagePath,
  sourceType: snakeName,
  /** Older names that resolve to this importer: descriptor names and source-type aliases. */
  aliases: z.array(z.string().min(1)).optional(),
  metamodel,
  migrations: z.array(z.object({
    from: z.number().int().min(1),
    to: z.number().int().min(2),
    steps: packagePath,
  }).strict().refine((m) => m.to === m.from + 1, 'migrations connect consecutive metamodel versions')).optional(),
  categorization: z.object({ path: packagePath, ucm: z.string() }).strict().optional(),
  configVersion: z.number().int().min(1),
  /** Property schema, inline or as a package path (WP2). */
  properties: z.union([packagePath, z.record(z.string(), z.unknown())]).optional(),
  configTemplate: packagePath.optional(),
  detect: z.object({
    /**
     * Order in which suggestions are tried, lower first (default 1000). Only
     * orders hints between importers; it never overrides a stored importer.
     */
    priority: z.number().int().min(0).max(1_000_000).default(1_000),
    rules: z.array(detectRule).default([]),
    fileGlobs: z.array(z.string()).optional(),
    configKeys: z.array(z.string()).optional(),
  }).strict().default({ priority: 1_000, rules: [] }),
  capabilities: z.object({
    childProcess: z.boolean().default(false),
    workers: z.boolean().default(false),
    nativeAddons: z.boolean().default(false),
    maxHeapMb: z.number().int().min(64).max(65_536).optional(),
  }).strict().default({ childProcess: false, workers: false, nativeAddons: false }),
  presentation: z.object({
    label: z.string().min(1).max(80),
    icon: z.string().optional(),
    color: z.string().regex(/^#[0-9a-fA-F]{6}$/).optional(),
    /**
     * Package path of a JSON object mapping concept names to `{ icon, color }`
     * (WP4). A key ending in `*` is a prefix pattern for generated concept
     * names. Read at runtime from the installed package, so it also decorates
     * workspaces imported before the file changed.
     */
    concepts: packagePath.optional(),
  }).strict(),
  views: z.record(z.string(), z.unknown()).optional(),
  assistant: z.record(z.string(), z.unknown()).optional(),
}).strict();

export type ImporterManifest = z.infer<typeof ImporterManifestSchema>;

export type ManifestParseResult =
  | { ok: true; manifest: ImporterManifest }
  | { ok: false; errors: string[] };

/** Validate parsed manifest JSON. Errors name the offending field. */
export function parseImporterManifest(value: unknown): ManifestParseResult {
  const result = ImporterManifestSchema.safeParse(value);
  if (result.success) return { ok: true, manifest: result.data };
  return {
    ok: false,
    errors: result.error.issues.map((issue) => `${issue.path.join('.') || '(root)'}: ${issue.message}`),
  };
}

/** The file name of an importer package manifest. */
export const MANIFEST_FILE_NAME = 'riaimporter.json';

/**
 * Registered metamodel name for a namespace. `per-namespace` reproduces the
 * legacy Sphinx-Needs naming `SN_<namespace>`, with the namespace lower-cased
 * and every run of other characters folded to `_`.
 */
export function registeredMetamodelName(manifest: Pick<ImporterManifest, 'metamodel'>, namespace: string): string {
  if (manifest.metamodel.registeredName !== 'per-namespace') return manifest.metamodel.name;
  const ns = (namespace || 'sphinx_needs')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '') || 'unknown';
  return `${manifest.metamodel.name}_${ns}`;
}
