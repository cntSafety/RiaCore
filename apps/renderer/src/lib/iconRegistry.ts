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
  ApartmentOutlined,
  ApiOutlined,
  AuditOutlined,
  BlockOutlined,
  BranchesOutlined,
  CodeOutlined,
  ContainerOutlined,
  DatabaseOutlined,
  DeploymentUnitOutlined,
  ExportOutlined,
  FileOutlined,
  FileTextOutlined,
  FolderOutlined,
  HddOutlined,
  ImportOutlined,
  LinkOutlined,
  LockOutlined,
  MinusSquareOutlined,
  NumberOutlined,
  OrderedListOutlined,
  SettingOutlined,
  ShareAltOutlined,
  SwapOutlined,
  TableOutlined,
  TagOutlined,
  ThunderboltOutlined,
  WarningOutlined,
} from '@ant-design/icons';

/**
 * Icon names that package data may use, mapped to their components: the
 * metamodel `rendering:` blocks of LinkML descriptors and the importer
 * manifest `presentation` (namespace icon and per-concept decoration).
 *
 * A name missing from this map degrades silently to the caller's default
 * icon while still taking the declared colour, which looks like the package
 * declared nothing — so a package that starts using a new icon needs it added
 * here in the same change.
 */
export const ICON_REGISTRY: Record<string, ComponentType> = {
  ApartmentOutlined,
  ApiOutlined,
  AuditOutlined,
  BlockOutlined,
  BranchesOutlined,
  CodeOutlined,
  ContainerOutlined,
  DatabaseOutlined,
  DeploymentUnitOutlined,
  ExportOutlined,
  FileOutlined,
  FileTextOutlined,
  FolderOutlined,
  HddOutlined,
  ImportOutlined,
  LinkOutlined,
  LockOutlined,
  MinusSquareOutlined,
  NumberOutlined,
  OrderedListOutlined,
  SettingOutlined,
  ShareAltOutlined,
  SwapOutlined,
  TableOutlined,
  TagOutlined,
  ThunderboltOutlined,
  WarningOutlined,
};

/** The component for an icon name, or `undefined` when the name is unknown. */
export function iconByName(name: string | undefined): ComponentType | undefined {
  return name ? ICON_REGISTRY[name] : undefined;
}
