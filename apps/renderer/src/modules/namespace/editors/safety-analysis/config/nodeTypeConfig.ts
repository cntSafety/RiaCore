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
import {
  WarningOutlined,
  SafetyOutlined,
  CheckSquareOutlined,
  FileTextOutlined,
  MessageOutlined,
  AuditOutlined,
  CodeOutlined,
  TagOutlined,
  FunctionOutlined,
  ThunderboltOutlined,
} from '@ant-design/icons';
import { conceptPresentationFor } from '@riacore/app-contracts';
import { ICON_REGISTRY } from '../../../../../lib/iconRegistry';
import type { ComponentType } from 'react';
import type { MetamodelRenderingConfig } from '@riacore/app-contracts';

export interface NodeDecoration {
  icon: ComponentType;
  color: string;
}

/**
 * Static decoration of the authored analysis concepts (the profiles' concepts)
 * and the `default` fallback. Imported concepts are decorated from package
 * data: the importers' manifest `presentation.concepts` and the metamodel
 * `rendering:` blocks, merged by `useTreeDecorations` (importer plug-in plan
 * WP4).
 */
export const NODE_TYPE_CONFIG: Record<string, NodeDecoration> = {
  // Safety concepts
  malfunction:          { icon: WarningOutlined,       color: '#faad14' },
  risk_rating:           { icon: SafetyOutlined,        color: '#cf1322' },
  safety_task:           { icon: CheckSquareOutlined,   color: '#52c41a' },
  requirement:           { icon: FileTextOutlined,      color: '#722ed1' },
  safety_note:           { icon: MessageOutlined,       color: '#1677ff' },
  review_item:           { icon: AuditOutlined,         color: '#eb2f96' },
  tag:                   { icon: TagOutlined,           color: '#597ef7' },

  // SOTIF concepts
  functional_insufficiency: { icon: FunctionOutlined,    color: '#9254de' },
  triggering_condition:     { icon: ThunderboltOutlined, color: '#fa8c16' },

  // Default fallback
  default:               { icon: CodeOutlined,          color: '#8c8c8c' },
};

/**
 * Resolve icon + color for a concept type.
 *
 * Precedence: the static {@link NODE_TYPE_CONFIG} (analysis concepts) is
 * authoritative, then the package-data overlay from `useTreeDecorations`
 * (exact concept names first, then the longest matching prefix pattern such
 * as `prefix_*`), then the static `default` fallback.
 */
export function getNodeDecoration(
  concept: string,
  overlay?: Record<string, NodeDecoration>,
): NodeDecoration {
  return (
    NODE_TYPE_CONFIG[concept] ??
    conceptPresentationFor(overlay, concept) ??
    NODE_TYPE_CONFIG['default']
  );
}

export { ICON_REGISTRY };

/** Fallback decoration used when a concept omits an icon name or color. */
export const DEFAULT_DECORATION: NodeDecoration = {
  icon: CodeOutlined,
  color: '#8c8c8c',
};

/**
 * Build a concept → {@link NodeDecoration} overlay from rendering config: the
 * metamodel rendering config, or the importers' concept presentation. Unknown
 * icon names fall back to the default icon and absent colors fall
 * back to the default color, so every entry resolves to a valid decoration.
 */
export function buildSysmlDecorations(
  config: MetamodelRenderingConfig | Record<string, { icon?: string; color?: string }>,
): Record<string, NodeDecoration> {
  const out: Record<string, NodeDecoration> = {};
  for (const [concept, r] of Object.entries(config)) {
    const fallback = getNodeDecoration(concept);
    const icon = r.icon ? (ICON_REGISTRY[r.icon] || DEFAULT_DECORATION.icon) : fallback.icon;
    const color = r.color || fallback.color;
    out[concept] = { icon, color };
  }
  return out;
}
