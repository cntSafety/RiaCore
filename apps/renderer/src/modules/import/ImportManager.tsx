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
import { Card, Empty, Spin, Tag, Typography, theme } from 'antd';
import { createElement } from 'react';
import type { ImporterInfo } from '@riacore/app-contracts';
import { useImporterCatalog } from '../../hooks/useImporterCatalog';
import { importerDecoration } from '../../lib/namespaceTypeDecoration';

const { useToken } = theme;

/**
 * The installed importers, as the core's catalog reports them (importer
 * plug-in plan WP4).
 *
 * Read-only: each row shows the manifest presentation, display name, version,
 * manifest ID and source type. Import sources are configured and run from
 * their tiles on the workspace canvas. This page replaced a demo list of three
 * hard-coded importers with a configuration drawer of placeholder file
 * values that saved and ran nothing; enabling and disabling importers is the
 * Settings › Importers work of later plan packages.
 */
function ImporterRow({ importer }: { importer: ImporterInfo }) {
  const { token } = useToken();
  const decoration = importerDecoration(importer);
  return (
    <Card
      size="small"
      className="riacore-card"
      style={{ marginBottom: 8 }}
      styles={{ body: { padding: '8px 12px' } }}
    >
      <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
        {createElement(decoration.icon, { style: { color: decoration.color, fontSize: 16 } } as Record<string, unknown>)}
        <div style={{ flex: 1, minWidth: 0 }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 2, flexWrap: 'wrap' }}>
            <span style={{ fontSize: 13, fontWeight: 600 }}>{importer.label}</span>
            <Tag style={{ fontSize: 10 }}>{importer.version}</Tag>
          </div>
          <Typography.Text style={{ fontSize: 11, color: token.colorTextTertiary, fontFamily: token.fontFamilyCode }}>
            {importer.id ?? importer.name} · {importer.sourceType}
          </Typography.Text>
        </div>
      </div>
    </Card>
  );
}

export function ImportManager() {
  const importers = useImporterCatalog();

  return (
    <div style={{ padding: 20, flex: 1, overflow: 'auto' }}>
      <div style={{ marginBottom: 16 }}>
        <span style={{ fontSize: 14, fontWeight: 600 }}>Installed Importers</span>
      </div>

      {importers === undefined ? (
        <Spin size="small" />
      ) : importers.length === 0 ? (
        <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="No importers installed" />
      ) : (
        importers.map((importer) => <ImporterRow key={importer.id ?? importer.name} importer={importer} />)
      )}
    </div>
  );
}
