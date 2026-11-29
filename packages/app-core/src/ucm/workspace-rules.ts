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
import * as fs from 'node:fs';
import * as path from 'node:path';
import type { ImporterCatalogEntry } from '../importers/importer-catalog.js';
import type { LinkMLSchema } from '../importers/import-write-service.js';
import { parseLinkMLSchema } from '../importers/linkml-parser.js';
import { applyUcmOverlay, parseUcmRuleOverlay, ruleDigest, type UcmRuleOverlay, type UcmRuleSet } from './rules.js';
import { validateUcmRuleSet } from './rule-engine.js';
import { canonicalMetamodelDescriptor } from '../importers/schema-identity.js';
import type { CategorizationRuleSnapshot } from './rule-snapshot-format.js';

export interface EffectiveWorkspaceRules { rules: UcmRuleSet; importerRules: UcmRuleSet; overlay: UcmRuleOverlay | null; declaredSchemas: CategorizationRuleSnapshot['declaredSchemas']; importerRuleDigest: string; overlayDigest: string | null; warnings: string[] }
export function workspaceOverlayPath(workspaceRoot: string, importerId: string): string {
  if (!/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(importerId)) throw new Error('Invalid importer id for workspace overlay.');
  return path.join(workspaceRoot, 'ria-config', 'categorization', `${importerId}.rules.yaml`);
}
export function readWorkspaceOverlay(workspaceRoot: string, importerId: string): ReturnType<typeof parseUcmRuleOverlay> | null {
  const file = workspaceOverlayPath(workspaceRoot, importerId);
  if (!fs.existsSync(file)) return null;
  if (fs.statSync(file).size > 2 * 1024 * 1024) throw new Error('Workspace categorization overlay exceeds 2 MiB.');
  return parseUcmRuleOverlay(fs.readFileSync(file, 'utf8'));
}

/** The complete generated descriptor is validated before accepting its first batch. */
export function effectiveWorkspaceRules(entry: ImporterCatalogEntry, workspaceRoot: string, version: number, schema: LinkMLSchema): EffectiveWorkspaceRules | null {
  if (!entry.categorization) return null;
  const overlay = readWorkspaceOverlay(workspaceRoot, entry.manifest.id);
  const base = entry.categorization.rules;
  const generatedAttributeTargets = entry.manifest.metamodel.kind === 'generated' ? entry.manifest.metamodel.extensionPolicy?.attributeTargets as string[] | undefined : undefined;
  const effective = overlay ? applyUcmOverlay(base, overlay, entry.manifest.id, version) : { rules: base, warnings: [] };
  if (overlay) for (const declared of overlay.metamodelVersions) {
    const file = entry.metamodelPaths[declared];
    if (!file) throw new Error(`Workspace overlay declares unavailable metamodel version ${declared}.`);
    const applied = applyUcmOverlay(base, overlay, entry.manifest.id, declared).rules;
    const checked = validateUcmRuleSet({ ...applied, metamodel: { ...applied.metamodel, versions: [declared] } }, [{ version: declared, schema: declared === version ? schema : parseLinkMLSchema(file), ...(declared !== version ? { generatedAttributeTargets } : {}) }]);
    if (!checked.ok) throw new Error('Invalid workspace categorization overlay: ' + checked.diagnostics.filter(item => item.level === 'error').map(item => item.message).join('; '));
  }
  const validation = validateUcmRuleSet({ ...effective.rules, metamodel: { ...effective.rules.metamodel, versions: [version] } }, [{ version, schema }]);
  if (!base.metamodel.versions.includes(version) || !validation.ok) throw new Error('Effective categorization rules do not match the generated schema: ' + validation.diagnostics.filter(item => item.level === 'error').map(item => item.message).join('; '));
  const declaredSchemas = base.metamodel.versions.map(declared => {
    const file = entry.metamodelPaths[declared];
    if (!file) throw new Error(`Missing written categorization descriptor ${declared}.`);
    return { version: declared, descriptor: canonicalMetamodelDescriptor(declared === version ? schema : parseLinkMLSchema(file)), ...(declared !== version && generatedAttributeTargets ? { generatedAttributeTargets } : {}) };
  });
  return { ...effective, importerRules: base, overlay, declaredSchemas, importerRuleDigest: entry.categorization.digest, overlayDigest: overlay ? ruleDigest(overlay) : null };
}
