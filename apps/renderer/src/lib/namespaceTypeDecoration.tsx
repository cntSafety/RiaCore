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
import type { ComponentType } from 'react';
import {
  FileTextOutlined,
  SafetyCertificateOutlined,
  SecurityScanOutlined,
  ThunderboltOutlined,
  RadarChartOutlined,
} from '@ant-design/icons';
import type { ImporterInfo } from '@riacore/app-contracts';
import { importerForMetamodel, importerForSourceType } from '@riacore/app-contracts';
import { iconByName } from './iconRegistry';

/**
 * Shared namespace "kind" → icon/color mapping.
 *
 * Single source of truth for the type-specific icon and accent color shown
 * for a namespace, whether on the workspace canvas card (WorkspaceCanvas.tsx)
 * or the namespace root row in the safety-analysis tree (NamespaceTreePanel.tsx).
 * Keeping this in one place is what keeps the two views visually consistent.
 *
 * Imported namespaces take their decoration from the importer's manifest
 * `presentation`, resolved through the installed-importer catalog
 * (`useImporterCatalog`), so this module names no importer (importer plug-in
 * plan WP4). Authored analysis namespaces keep the table below; it is keyed by
 * the analysis profiles' metamodel names.
 */
export interface NamespaceTypeDecoration {
  icon: ComponentType;
  color: string;
  label: string;
}

type AnalysisKind =
  | 'safety_analysis'
  | 'system_safety_analysis'
  | 'monitoring_analysis'
  | 'sotif_analysis'
  | 'security_analysis';

const ANALYSIS_DECORATION: Record<AnalysisKind, NamespaceTypeDecoration> = {
  // Matches the riacoreTokens.colorWarning override in theme/tokens.ts — fixed
  // regardless of light/dark algorithm, so hardcoding here stays in sync.
  safety_analysis:   { icon: SafetyCertificateOutlined,   color: '#d97706', label: 'SW Safety Analysis' },
  // System safety shares Safety's certificate shield but uses a lighter orange
  // accent (icon + card frame) and its own label so it's visually distinct from
  // SW Safety on the canvas and in the tree. Keyed off the SYSTEM_SAFETY_ANALYSIS
  // metamodel, so it stays driven by the profile's YAML identity, not per-tile.
  system_safety_analysis: { icon: SafetyCertificateOutlined, color: '#f59e0b', label: 'System Safety Analysis' },
  // Monitoring analysis shares the safety family's orange accent so it reads as
  // "a safety analysis", but uses a thunderbolt/sparks icon to signal the
  // runtime-monitoring viewpoint. Keyed off the MONITORING_ANALYSIS metamodel.
  monitoring_analysis: { icon: ThunderboltOutlined,        color: '#ea7317', label: 'Monitoring Analysis' },
  // SOTIF analysis shares the safety family's orange accent so it reads as
  // "a safety analysis", but uses a radar/scenario icon to signal the
  // no-fault, scenario-based SOTIF viewpoint. Keyed off the SOTIF_ANALYSIS
  // metamodel, so it stays driven by the profile's YAML identity.
  sotif_analysis:    { icon: RadarChartOutlined,           color: '#e8590c', label: 'SOTIF Analysis' },
  security_analysis: { icon: SecurityScanOutlined,         color: '#d4a017', label: 'Security Analysis' },
};

/** Fallback decoration for a sourceType/metamodel this module doesn't recognize. */
export const UNKNOWN_IMPORT_DECORATION: NamespaceTypeDecoration = {
  icon: FileTextOutlined,
  color: '#8c8c8c',
  label: 'Import',
};

/**
 * Resolve an authored analysis "kind" from a RIA_UNIV_Namespace metamodel
 * name (the analysis profiles' metamodels).
 */
function analysisKindFromMetamodel(metamodel: string): AnalysisKind | null {
  if (metamodel === 'SAFETY_ANALYSIS') return 'safety_analysis';
  if (metamodel === 'SYSTEM_SAFETY_ANALYSIS') return 'system_safety_analysis';
  if (metamodel === 'MONITORING_ANALYSIS') return 'monitoring_analysis';
  if (metamodel === 'SOTIF_ANALYSIS') return 'sotif_analysis';
  if (metamodel === 'SECURITY_ANALYSIS') return 'security_analysis';
  return null;
}

/** The decoration an importer's manifest `presentation` declares. */
export function importerDecoration(importer: ImporterInfo): NamespaceTypeDecoration {
  const presentation = importer.presentation;
  return {
    icon: iconByName(presentation?.icon) ?? UNKNOWN_IMPORT_DECORATION.icon,
    color: presentation?.color ?? UNKNOWN_IMPORT_DECORATION.color,
    label: presentation?.label ?? importer.label,
  };
}

/** Decoration of an import source tile, from the importer serving `sourceType`. */
export function getNamespaceDecorationBySourceType(
  sourceType: string,
  importers: readonly ImporterInfo[] | undefined,
): NamespaceTypeDecoration {
  const importer = importerForSourceType(importers, sourceType);
  return importer ? importerDecoration(importer) : UNKNOWN_IMPORT_DECORATION;
}

/**
 * Decoration of a namespace from its metamodel name: an analysis profile's
 * table entry, or the presentation of the importer that writes the metamodel
 * (the registered name follows the manifest's `metamodel` naming, so the
 * per-namespace names of generated schemas are matched too).
 *
 * Returns null when the metamodel isn't recognized, so callers (e.g. the
 * tree's namespace-root icon) can fall back to their own role-based default
 * instead of the generic import icon above.
 */
export function getNamespaceDecorationByMetamodel(
  metamodel: string,
  importers: readonly ImporterInfo[] | undefined,
): NamespaceTypeDecoration | null {
  const kind = analysisKindFromMetamodel(metamodel);
  if (kind) return ANALYSIS_DECORATION[kind];
  const importer = importerForMetamodel(importers, metamodel);
  return importer ? importerDecoration(importer) : null;
}

/**
 * Source badge of an imported element (for example a requirement linked to a
 * malfunction): the display name and accent of the importer that writes the
 * element's metamodel, or the namespace name on a neutral tag when no
 * installed importer writes it.
 */
export function importedSourceBadge(
  metamodel: string,
  namespace: string,
  importers: readonly ImporterInfo[] | undefined,
): { text: string; color: string } {
  const importer = importerForMetamodel(importers, metamodel);
  if (!importer) return { text: namespace, color: 'default' };
  return { text: importer.label, color: importer.presentation?.color ?? 'default' };
}
