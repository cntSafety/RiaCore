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
 * importer-catalog.ts — the importers the core knows, read from package data.
 *
 * The catalog reads each importer package's `riaimporter.json` manifest and
 * nothing else; it never loads importer code. It replaces the compile-time
 * importer list (importer plug-in plan WP1). Importer code runs only in an
 * importer host process, started from the manifest's `entry` (plan WP7).
 *
 * Package directories:
 *
 *   - packaged app (`RIACORE_APP_ROOT` set): the staged workspace packages under
 *     `<app root>/node_modules/@riacore/*`;
 *   - development and CLI: the in-repository `packages/importers/*`;
 *   - `RIACORE_IMPORTER_DIRS`, a `path.delimiter`-separated list of package
 *     directories or directories of packages, replaces both (tests, tools).
 *
 * These are the built-in packages. Packages from the plug-in folders (plan
 * WP16: the installation's `plugins/importers/` and a workspace's
 * `ria-plugins/importers/`) are verified and extracted by
 * `importer-plugins.ts` and passed in as `packages` with their origin.
 *
 * Several versions of one importer are separate entries (`id@version`,
 * proposal §2 "Versions in parallel"). They must agree on what they share: a
 * metamodel version number that two versions of a family ship must have the
 * same descriptor bytes, and an ID, source type or alias belongs to one
 * importer ID. `findById` returns the newest installed version.
 *
 * Resolution rules (proposal §3 step 1, §9):
 *
 *   - an explicit importer ID, or the source type a source has stored, is
 *     authoritative and resolves exactly;
 *   - manifest `detect` rules only *suggest* an importer for a configuration
 *     that names neither.
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import { createHash } from 'node:crypto';
import { parse as parseYaml } from 'yaml';
import { propertySchemaProblems, type ImporterPropertySchema } from '@riacore/app-contracts';
import {
  MANIFEST_FILE_NAME,
  parseImporterManifest,
  type ImporterDetectRule,
  type ImporterManifest,
} from '@riacore/importer-sdk';
import type { CachedPackage } from './package-cache.js';
import { compareImporterVersions, importerVersionKey } from './importer-version.js';
import { parseLinkMLSchema } from './linkml-parser.js';
import { parseUcmRuleSet, ruleDigest, type UcmRuleSet } from '../ucm/rules.js';
import { validateUcmRuleSet, type UcmDiagnostic } from '../ucm/rule-engine.js';

/** Where a catalog entry comes from (plan WP16). */
export interface ImporterPackageOrigin {
  folder: 'installation' | 'workspace';
  /** A package built into the application (an unpacked package directory, no archive). */
  builtIn: boolean;
  /** The `.riaimporter` file, for a plug-in folder package. */
  archivePath?: string;
  /** SHA-256 of the archive bytes. */
  digest?: string;
  /** Fingerprint and name of the key that signed it; null for an unsigned package. */
  signer?: { keyFingerprint: string; keyName: string } | null;
  /** The verified extraction it runs from; reverified before every spawn. */
  cached?: CachedPackage;
}

const BUILT_IN: ImporterPackageOrigin = { folder: 'installation', builtIn: true };

export interface ImporterCatalogEntry {
  manifest: ImporterManifest;
  /** Absolute package directory. */
  packageDir: string;
  /** Absolute path of the manifest file. */
  manifestPath: string;
  /**
   * Absolute path of the bundled entry (`entry`, `dist/importer.mjs`), inside
   * the package. The core never loads it; it runs it as an importer host
   * process (plan WP7). It is checked at run time, so an unbuilt development
   * package is listed but fails its operations with a clear message.
   */
  entryPath: string;
  /** Absolute path of the descriptor for `manifest.metamodel.version`. */
  metamodelPath: string;
  /**
   * Absolute descriptor path of every metamodel version the importer writes
   * (`metamodel.writes`), keyed by version number (plan WP9).
   */
  metamodelPaths: Readonly<Record<number, string>>;
  /** Absolute path of the configuration template, when the package has one. */
  configTemplatePath?: string;
  /** Detection order (`detect.priority`); lower is tried first. */
  detectOrder: number;
  /** The configuration property schema (§4); an empty schema when none is declared. */
  propertySchema: ImporterPropertySchema;
  /** Concept decoration from `presentation.concepts` (WP4); empty when none is declared. */
  conceptPresentation: Record<string, { icon?: string; color?: string }>;
  /** Validated package data, never importer JavaScript (WP21). */
  categorization?: { path: string; rules: UcmRuleSet; digest: string; diagnostics: UcmDiagnostic[] };
  /** Folder, archive and signature (plan WP16). */
  origin: ImporterPackageOrigin;
}

export interface ImporterCatalogProblem {
  location: string;
  errors: string[];
}

export interface IImporterCatalog {
  /** Every accepted entry, ordered by manifest ID, then version. */
  list(): ImporterCatalogEntry[];
  /** The newest installed version of an importer ID. */
  findById(id: string): ImporterCatalogEntry | null;
  /** One exact version (plan WP16). */
  findVersion(id: string, version: string): ImporterCatalogEntry | null;
  /** Every installed version of an ID, newest first. */
  versionsOf(id: string): ImporterCatalogEntry[];
  /** Exact source type, or a legacy alias (descriptor name). */
  findBySourceType(sourceType: string): ImporterCatalogEntry | null;
  /** The manifest ID, a source type or a legacy alias. */
  findByAnyName(name: string): ImporterCatalogEntry | null;
  /**
   * Resolve a configuration file. An `importer:` key or a `sourceType:` key
   * is authoritative; otherwise this is a detection *suggestion*.
   */
  resolveConfigFile(configPath: string): { entry: ImporterCatalogEntry; how: 'explicit' | 'suggested' } | null;
  /** Detection suggestion from manifest hints alone. */
  suggest(configPath: string, raw?: Record<string, unknown>): ImporterCatalogEntry | null;
  /** Manifests that failed validation or conflict; they are not listed. */
  problems(): ImporterCatalogProblem[];
}

/** In-repository importer packages: `packages/importers`, beside app-core. */
function repositoryImportersDir(): string {
  // src/importers or dist/importers → packages/app-core → packages
  return path.resolve(__dirname, '..', '..', '..', 'importers');
}

function packagedImporterDirs(appRoot: string): string[] {
  const scope = path.join(appRoot, 'node_modules', '@riacore');
  if (!fs.existsSync(scope)) return [];
  return fs.readdirSync(scope, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => path.join(scope, entry.name));
}

function childDirs(dir: string): string[] {
  if (!fs.existsSync(dir) || !fs.statSync(dir).isDirectory()) return [];
  return fs.readdirSync(dir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => path.join(dir, entry.name));
}

/**
 * Candidate package directories. A directory with a manifest is a package;
 * otherwise its immediate children are scanned.
 */
export function defaultImporterPackageDirs(env: NodeJS.ProcessEnv = process.env): string[] {
  const override = env.RIACORE_IMPORTER_DIRS;
  if (override) {
    return override
      .split(path.delimiter)
      .filter(Boolean)
      .flatMap((dir) => {
        const resolved = path.resolve(dir);
        return fs.existsSync(path.join(resolved, MANIFEST_FILE_NAME)) ? [resolved] : childDirs(resolved);
      });
  }
  const appRoot = env.RIACORE_APP_ROOT;
  if (appRoot) {
    if (!path.isAbsolute(appRoot)) throw new Error('RIACORE_APP_ROOT must be an absolute path');
    return packagedImporterDirs(appRoot);
  }
  return childDirs(repositoryImportersDir());
}

/** A package path from the manifest, as an absolute path inside the package. */
function packageFile(packageDir: string, packagePath: string): string {
  const target = path.resolve(packageDir, ...packagePath.split('/'));
  const relative = path.relative(packageDir, target);
  if (relative === '' || relative.startsWith('..') || path.isAbsolute(relative)) {
    throw new Error(`package path escapes the package: ${packagePath}`);
  }
  return target;
}

/** Read one package directory as a catalog entry; never loads its code. */
export function readCatalogEntry(
  packageDir: string,
  origin: ImporterPackageOrigin = BUILT_IN,
): { entry?: ImporterCatalogEntry; problem?: ImporterCatalogProblem } {
  const read = readEntry(packageDir, origin);
  return read;
}

type ReadResult = { entry?: ImporterCatalogEntry; problem?: ImporterCatalogProblem };

/**
 * Read results by package directory and origin, each with the files it read
 * and a digest over their contents. Reading an entry parses the metamodel
 * descriptors and the categorization rule set (WP21/WP22 validation), which
 * costs about a second for the shipped importers, and one import builds the
 * catalog several times (plug-in scan, enablement state, registry). A hit
 * re-reads and re-hashes the same files, so a changed package is read again;
 * only the parse and validation are saved.
 */
const entryCache = new Map<string, { deps: string[]; digest: string; result: ReadResult }>();
/** Bounded: a long-running process sees few package directories, but each extraction is a new one. */
const ENTRY_CACHE_LIMIT = 256;

function depsDigest(deps: readonly string[]): string {
  const hash = createHash('sha256');
  for (const file of deps) {
    hash.update(file).update('\0');
    try {
      hash.update('+').update(fs.readFileSync(file));
    } catch {
      hash.update('-');
    }
    hash.update('\0');
  }
  return hash.digest('hex');
}

function readEntry(packageDir: string, origin: ImporterPackageOrigin): ReadResult {
  const key = `${path.resolve(packageDir)}\0${JSON.stringify(origin)}`;
  const cached = entryCache.get(key);
  if (cached && depsDigest(cached.deps) === cached.digest) return cached.result;
  const deps: string[] = [];
  const result = readEntryUncached(packageDir, origin, deps);
  // The digest is taken after the read: a file changed during it is read
  // again on the next lookup rather than trusted.
  const unique = [...new Set(deps)];
  if (entryCache.size >= ENTRY_CACHE_LIMIT) entryCache.delete(entryCache.keys().next().value!);
  entryCache.set(key, { deps: unique, digest: depsDigest(unique), result });
  return result;
}

function readEntryUncached(packageDir: string, origin: ImporterPackageOrigin, deps: string[]): ReadResult {
  const manifestPath = path.join(packageDir, MANIFEST_FILE_NAME);
  deps.push(manifestPath);
  let raw: unknown;
  try {
    raw = JSON.parse(fs.readFileSync(manifestPath, 'utf-8'));
  } catch (err) {
    return { problem: { location: manifestPath, errors: [`unreadable manifest: ${err instanceof Error ? err.message : String(err)}`] } };
  }
  const parsed = parseImporterManifest(raw);
  if (!parsed.ok) return { problem: { location: manifestPath, errors: parsed.errors } };
  const manifest = parsed.manifest;

  const errors: string[] = [];
  let entryPath = '';
  try {
    entryPath = packageFile(packageDir, manifest.entry);
  } catch (err) {
    errors.push(err instanceof Error ? err.message : String(err));
  }
  const metamodelPaths: Record<number, string> = {};
  for (const [version, rel] of Object.entries(manifest.metamodel.writes)) {
    try {
      const file = packageFile(packageDir, rel);
      deps.push(file);
      if (!fs.existsSync(file)) errors.push(`metamodel descriptor is missing for version ${version}: ${file}`);
      metamodelPaths[Number(version)] = file;
    } catch (err) {
      errors.push(err instanceof Error ? err.message : String(err));
    }
  }
  const metamodelPath = metamodelPaths[manifest.metamodel.version] ?? '';
  let configTemplatePath: string | undefined;
  if (manifest.configTemplate) {
    try {
      configTemplatePath = packageFile(packageDir, manifest.configTemplate);
      deps.push(configTemplatePath);
      if (!fs.existsSync(configTemplatePath)) errors.push(`configuration template is missing: ${configTemplatePath}`);
    } catch (err) {
      errors.push(err instanceof Error ? err.message : String(err));
    }
  }
  let propertySchema: ImporterPropertySchema = { configVersion: manifest.configVersion, properties: [] };
  if (manifest.properties !== undefined) {
    try {
      if (typeof manifest.properties === 'string') deps.push(packageFile(packageDir, manifest.properties));
      propertySchema = typeof manifest.properties === 'string'
        ? JSON.parse(fs.readFileSync(packageFile(packageDir, manifest.properties), 'utf-8')) as ImporterPropertySchema
        : manifest.properties as unknown as ImporterPropertySchema;
      for (const problem of propertySchemaProblems(propertySchema)) errors.push(`property schema: ${problem}`);
      if (propertySchema.configVersion !== manifest.configVersion) {
        errors.push(`property schema configVersion ${propertySchema.configVersion} differs from manifest configVersion ${manifest.configVersion}`);
      }
    } catch (err) {
      errors.push(`property schema is unreadable: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  let conceptPresentation: Record<string, { icon?: string; color?: string }> = {};
  if (manifest.presentation.concepts) {
    try {
      deps.push(packageFile(packageDir, manifest.presentation.concepts));
      const parsedConcepts = JSON.parse(fs.readFileSync(packageFile(packageDir, manifest.presentation.concepts), 'utf-8')) as unknown;
      const problems = conceptPresentationProblems(parsedConcepts);
      if (problems.length > 0) errors.push(...problems.map((p) => `concept presentation: ${p}`));
      else conceptPresentation = parsedConcepts as Record<string, { icon?: string; color?: string }>;
    } catch (err) {
      errors.push(`concept presentation is unreadable: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  let categorization: ImporterCatalogEntry['categorization'];
  if (manifest.categorization) {
    try {
      const rulePath = packageFile(packageDir, manifest.categorization.path);
      deps.push(rulePath);
      const rules = parseUcmRuleSet(fs.readFileSync(rulePath, 'utf8'));
      if (rules.metamodel.name !== manifest.metamodel.name) throw new Error('Rule metamodel family differs from its importer manifest.');
      if (rules.ucm !== manifest.categorization.ucm) throw new Error('Rule UCM range differs from its importer manifest.');
      const targets = manifest.metamodel.kind === 'generated' ? manifest.metamodel.extensionPolicy?.attributeTargets : undefined;
      if (targets !== undefined && (!Array.isArray(targets) || targets.some(target => typeof target !== 'string'))) throw new Error('Generated attributeTargets must be an array of declared target names.');
      const schemas = Object.entries(metamodelPaths).map(([version, file]) => ({ version: Number(version), schema: parseLinkMLSchema(file), ...(targets ? { generatedAttributeTargets: targets as string[] } : {}) }));
      const validation = validateUcmRuleSet(rules, schemas, Object.keys(manifest.metamodel.writes).map(Number));
      if (!validation.ok) throw new Error(validation.diagnostics.filter(item => item.level === 'error').map(item => `${item.version ?? '*'}: ${item.message}`).join('; '));
      categorization = { path: rulePath, rules, digest: ruleDigest(rules), diagnostics: validation.diagnostics };
    } catch (error) {
      errors.push(`categorization rules: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  if (errors.length > 0) return { problem: { location: manifestPath, errors } };

  return {
    entry: {
      manifest,
      packageDir,
      manifestPath,
      entryPath,
      metamodelPath,
      metamodelPaths,
      configTemplatePath,
      detectOrder: manifest.detect.priority,
      propertySchema,
      conceptPresentation,
      ...(categorization ? { categorization } : {}),
      origin,
    },
  };
}

const CONCEPT_KEY = /^[A-Za-z_][A-Za-z0-9_]*[*]?$/;
const ICON_NAME = /^[A-Za-z][A-Za-z0-9]*$/;
const COLOR = /^#[0-9a-fA-F]{6}$/;

/** Problems of a `presentation.concepts` file: concept keys, icon names, colors. */
export function conceptPresentationProblems(value: unknown): string[] {
  if (!isRecord(value)) return ['must be a JSON object mapping concept names to { icon, color }'];
  const problems: string[] = [];
  for (const [key, entry] of Object.entries(value)) {
    if (!CONCEPT_KEY.test(key)) problems.push(`${JSON.stringify(key)} is not a concept name or a prefix pattern ending in *`);
    if (!isRecord(entry)) { problems.push(`${key} must be an object`); continue; }
    for (const field of Object.keys(entry)) if (field !== 'icon' && field !== 'color') problems.push(`${key} has unknown field ${field}`);
    if (entry.icon !== undefined && (typeof entry.icon !== 'string' || !ICON_NAME.test(entry.icon))) problems.push(`${key} icon must be an icon name`);
    if (entry.color !== undefined && (typeof entry.color !== 'string' || !COLOR.test(entry.color))) problems.push(`${key} color must be #rrggbb`);
  }
  return problems;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

/** Does one detect rule match? Every present condition must hold. */
export function detectRuleMatches(rule: ImporterDetectRule, fileName: string, raw: Record<string, unknown>): boolean {
  const name = fileName.toLowerCase();
  if (rule.filenameContains && !rule.filenameContains.every((token) => name.includes(token.toLowerCase()))) return false;
  if (rule.formatContains) {
    const format = raw.format;
    if (typeof format !== 'string' || !format.toLowerCase().includes(rule.formatContains.toLowerCase())) return false;
  }
  if (rule.stringKeys && !rule.stringKeys.every((key) => typeof raw[key] === 'string')) return false;
  if (rule.elementKeys) {
    const elements = raw.elements;
    if (!isRecord(elements) || !Object.keys(elements).some((key) => rule.elementKeys!.includes(key))) return false;
  }
  if (rule.includeContains) {
    const files = raw.files;
    const include = isRecord(files) && Array.isArray(files.include) ? files.include : [];
    const token = rule.includeContains.toLowerCase();
    if (!include.some((pattern) => typeof pattern === 'string' && pattern.toLowerCase().includes(token))) return false;
  }
  return true;
}

/** A rule that a file name alone can decide. */
function isFilenameRule(rule: ImporterDetectRule): boolean {
  return Object.keys(rule).length === 1 && !!rule.filenameContains;
}

export interface ImporterCatalogOptions {
  /** Built-in package directories; defaults to {@link defaultImporterPackageDirs}. */
  packageDirs?: string[];
  /** Verified plug-in folder packages (plan WP16), after the built-in ones. */
  packages?: ReadonlyArray<{ dir: string; origin: ImporterPackageOrigin }>;
}

function fileDigest(file: string): string {
  try {
    return createHash('sha256').update(fs.readFileSync(file)).digest('hex');
  } catch {
    return '';
  }
}

export function createImporterCatalog(options: ImporterCatalogOptions = {}): IImporterCatalog {
  const dirs = options.packageDirs ?? defaultImporterPackageDirs();
  const entries: ImporterCatalogEntry[] = [];
  const problems: ImporterCatalogProblem[] = [];

  for (const dir of [...dirs].sort()) {
    if (!fs.existsSync(path.join(dir, MANIFEST_FILE_NAME))) continue;
    const { entry, problem } = readEntry(dir, BUILT_IN);
    if (problem) problems.push(problem);
    if (entry) entries.push(entry);
  }
  for (const pkg of options.packages ?? []) {
    const { entry, problem } = readEntry(pkg.dir, pkg.origin);
    if (problem) problems.push({ ...problem, location: pkg.origin.archivePath ?? problem.location });
    if (entry) entries.push(entry);
  }

  // One entry per id@version. An ID, its source type and aliases belong to
  // one importer ID, and a metamodel family to one importer ID; several
  // versions of that ID share them. A later claim is refused rather than
  // shadowing the first (built-in packages come first, then the installation
  // folder, then the workspace folder).
  const byKey = new Map<string, ImporterCatalogEntry>();
  const nameOwner = new Map<string, string>();
  const familyOwner = new Map<string, string>();
  /** `<family>#<n>` → descriptor digest and the version key that first shipped it. */
  const descriptors = new Map<string, { digest: string; key: string }>();
  const accepted: ImporterCatalogEntry[] = [];
  for (const entry of entries) {
    const { manifest } = entry;
    const key = importerVersionKey(manifest.id, manifest.version);
    const location = entry.origin.archivePath ?? entry.manifestPath;
    const names = [manifest.sourceType, ...(manifest.aliases ?? [])];
    let clash: string | undefined;
    if (byKey.has(key)) clash = `importer ${key} is also provided by ${byKey.get(key)!.origin.archivePath ?? byKey.get(key)!.manifestPath}`;
    else if (familyOwner.has(manifest.metamodel.name) && familyOwner.get(manifest.metamodel.name) !== manifest.id) {
      clash = `metamodel family ${manifest.metamodel.name} already belongs to ${familyOwner.get(manifest.metamodel.name)}`;
    } else {
      clash = [manifest.id, ...names]
        .filter((n) => nameOwner.has(n) && nameOwner.get(n) !== manifest.id)
        .map((n) => `name ${n} is already claimed by ${nameOwner.get(n)}`)[0];
    }
    if (!clash) {
      // Two packages of one family must ship identical descriptors for a
      // version number they both write (proposal §12, plan WP9 handover).
      for (const [n, file] of Object.entries(entry.metamodelPaths)) {
        const known = descriptors.get(`${manifest.metamodel.name}#${n}`);
        if (known && known.digest !== fileDigest(file)) {
          clash = `metamodel ${manifest.metamodel.name} version ${n} differs from the descriptor ${known.key} ships`;
          break;
        }
      }
    }
    if (clash) {
      problems.push({ location, errors: [clash] });
      continue;
    }
    byKey.set(key, entry);
    familyOwner.set(manifest.metamodel.name, manifest.id);
    for (const n of [manifest.id, ...names]) nameOwner.set(n, manifest.id);
    for (const [n, file] of Object.entries(entry.metamodelPaths)) {
      const id = `${manifest.metamodel.name}#${n}`;
      if (!descriptors.has(id)) descriptors.set(id, { digest: fileDigest(file), key });
    }
    accepted.push(entry);
  }
  // Listing order is by ID, then version; detection order is separate and explicit.
  accepted.sort((a, b) => a.manifest.id.localeCompare(b.manifest.id) || compareImporterVersions(a.manifest.version, b.manifest.version));
  const versions = new Map<string, ImporterCatalogEntry[]>();
  for (const entry of accepted) {
    const list = versions.get(entry.manifest.id) ?? [];
    list.push(entry);
    versions.set(entry.manifest.id, list);
  }
  for (const list of versions.values()) list.sort((a, b) => compareImporterVersions(b.manifest.version, a.manifest.version));
  const newest = (id: string | undefined): ImporterCatalogEntry | null => (id ? versions.get(id)?.[0] ?? null : null);
  // Detection suggests the newest version of each importer.
  const detectionOrder = [...versions.values()].map((list) => list[0])
    .sort((a, b) => a.detectOrder - b.detectOrder || a.manifest.id.localeCompare(b.manifest.id));

  const catalog: IImporterCatalog = {
    list: () => [...accepted],
    findById: (id) => newest(id),
    findVersion: (id, version) => byKey.get(importerVersionKey(id, version)) ?? null,
    versionsOf: (id) => [...(versions.get(id) ?? [])],
    findBySourceType: (sourceType) => newest(nameOwner.get(sourceType)),
    findByAnyName: (name) => newest(nameOwner.get(name)),

    suggest(configPath, raw) {
      const fileName = path.basename(configPath);
      // File-name rules first, as the compile-time registry did, so a file
      // named after its importer is suggested without reading it.
      for (const entry of detectionOrder) {
        if (entry.manifest.detect.rules.some((rule) => isFilenameRule(rule) && detectRuleMatches(rule, fileName, {}))) return entry;
      }
      const content = raw ?? readYamlRecord(configPath);
      if (!content) return null;
      for (const entry of detectionOrder) {
        if (entry.manifest.detect.rules.some((rule) => detectRuleMatches(rule, fileName, content))) return entry;
      }
      return null;
    },

    resolveConfigFile(configPath) {
      const raw = readYamlRecord(configPath);
      if (raw) {
        const importer = raw.importer;
        const explicitId = typeof importer === 'string'
          ? importer
          : isRecord(importer) && typeof importer.id === 'string' ? importer.id : undefined;
        if (explicitId) {
          const explicitVersion = isRecord(importer) && typeof importer.version === 'string' ? importer.version : undefined;
          const entry = (explicitVersion ? catalog.findVersion(explicitId, explicitVersion) : null) ?? catalog.findById(explicitId);
          return entry ? { entry, how: 'explicit' } : null;
        }
        if (typeof raw.sourceType === 'string') {
          const entry = catalog.findBySourceType(raw.sourceType);
          if (entry) return { entry, how: 'explicit' };
        }
      }
      const suggested = catalog.suggest(configPath, raw ?? undefined);
      return suggested ? { entry: suggested, how: 'suggested' } : null;
    },

    problems: () => [...problems],
  };
  return catalog;
}

function readYamlRecord(configPath: string): Record<string, unknown> | null {
  try {
    if (!fs.existsSync(configPath)) return null;
    const parsed = parseYaml(fs.readFileSync(configPath, 'utf-8')) as unknown;
    return isRecord(parsed) ? parsed : null;
  } catch {
    return null;
  }
}
