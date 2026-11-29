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
export interface ProvisionConfigParams {
  importerName: string;
  workingDir: string;
  namespace?: string;
  overwrite?: boolean; // default false
}

export interface ProvisionConfigResult {
  ok: true;
  configPath?: string; // optional, only set if YAML was also written
  sourceId: string;    // the created source ID
}

export interface ImporterInfo {
  /** Manifest ID of the importer package (`riaimporter.json`). */
  id?: string;
  name: string;
  label: string;
  version: string;
  sourceType: string;
  hasConfigTemplate: boolean;
  /** Manifest `presentation`: tile label, icon name and accent color. */
  presentation?: ImporterPresentationInfo;
  /**
   * How the importer's metamodel is named in a workspace, so namespaces and
   * elements can be attributed to it without naming importers in the UI.
   */
  metamodel?: ImporterMetamodelInfo;
}

export interface ImporterConceptPresentation {
  icon?: string;
  color?: string;
}

export interface ImporterPresentationInfo {
  label: string;
  /** An icon name the renderer resolves (for example an Ant Design icon name). */
  icon?: string;
  /** `#rrggbb`. */
  color?: string;
  /**
   * Per-concept decoration from package data. A key ending in `*` is a prefix
   * pattern (`need_*`) for generated concept names.
   */
  concepts?: Record<string, ImporterConceptPresentation>;
}

export interface ImporterMetamodelInfo {
  /** Metamodel family name. */
  family: string;
  /** `family`: registered as the family name; `per-namespace`: `<family>_<namespace>`. */
  registeredName: 'family' | 'per-namespace';
  /** Legacy registered names. */
  aliases?: string[];
}
