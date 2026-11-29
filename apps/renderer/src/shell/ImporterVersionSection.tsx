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
import { Alert, Button, Space, Spin, Typography } from 'antd';
import { useQuery } from '@tanstack/react-query';
import { useState } from 'react';
import type { ImportConfigView, VersionChangePreview } from '@riacore/app-contracts';
import { api } from '../api/riacore';
import { useImporterSettings } from '../hooks/useImporterSettings';
import { useSetImporterVersionMutation } from '../hooks/useRiacoreMutations';

const names = (values: readonly (string | number)[]) => values.length ? values.join(', ') : 'None';

function Preview({ preview }: { preview: VersionChangePreview }) {
  return (
    <Space orientation="vertical" size={8} style={{ width: '100%', overflowWrap: 'anywhere' }}>
      {!preview.allowed && <Alert type="warning" showIcon title="Version change unavailable" description={preview.refusal ?? 'This version cannot use the saved configuration.'} />}
      <div><strong>Configuration</strong>: version {preview.properties.configVersion.from ?? 'unbound'} → {preview.properties.configVersion.to}</div>
      <div>Added properties: {names(preview.properties.added)}. Removed properties: {names(preview.properties.removed)}.</div>
      {preview.properties.changed.map((property) => <div key={property.key}>{property.key}: {names(property.changes)}</div>)}
      <div>Configuration migration: {names(preview.properties.migration)}</div>
      {preview.properties.migrationProblems.length > 0 && <Alert type="error" title="Configuration cannot be migrated" description={names(preview.properties.migrationProblems)} />}
      <div><strong>Metamodel {preview.metamodel.family}</strong>: current version {preview.metamodel.current ?? 'unbound'}; target writes {names(preview.metamodel.toWrites)}. {preview.metamodel.current === null ? `The next run starts at metamodel version ${preview.metamodel.toNewest}.` : preview.metamodel.canKeep ? 'The next run keeps the current metamodel version.' : 'The current metamodel version cannot be kept.'}</div>
      <div>Added capabilities: {names(preview.capabilities.added)}. Removed capabilities: {names(preview.capabilities.removed)}.</div>
      {!preview.targetState.enabled && <Alert type="info" showIcon title="Importer is not ready to run" description={preview.targetState.message ?? preview.targetState.reason} />}
      <div>Categorization: {preview.categorization}</div>
      <div>Views: {preview.views}</div>
      <Typography.Text type="secondary">{preview.note}</Typography.Text>
    </Space>
  );
}

/** Version selection previews the stored configuration. Unsaved edits must be saved first. */
export function ImporterVersionSection({ config, workingDir, disabled, unsaved, onChanging, onApplied }: {
  config: ImportConfigView;
  workingDir: string;
  disabled: boolean;
  unsaved: boolean;
  onChanging: (changing: boolean) => void;
  onApplied: () => void;
}) {
  const settings = useImporterSettings();
  const change = useSetImporterVersionMutation(workingDir);
  const [version, setVersion] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [refused, setRefused] = useState<VersionChangePreview | null>(null);
  const preview = useQuery({
    queryKey: ['imports.previewVersionChange', workingDir, config.sourceId, version],
    queryFn: () => api.imports.previewVersionChange({ sourceId: config.sourceId, version: version! }),
    enabled: !!version,
    staleTime: 0,
    retry: false,
  });
  const importerId = config.importerId ?? settings.data?.entries.find((entry) => entry.sources.some((source) => source.sourceId === config.sourceId))?.importerId;
  const candidates = [...new Set(settings.data?.entries.filter((entry) => entry.importerId === importerId && entry.version !== config.importerVersion).map((entry) => entry.version) ?? [])];
  const currentPreview = refused ?? preview.data;
  const busy = disabled || change.isPending || unsaved;

  const apply = async () => {
    if (busy || !version || !currentPreview?.allowed) return;
    setError(null);
    onChanging(true);
    try {
      const result = await change.mutateAsync({ sourceId: config.sourceId, version });
      if (!result.applied) {
        setRefused(result.preview);
        return;
      }
      setVersion(null);
      onApplied();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      onChanging(false);
    }
  };

  return (
    <section aria-label="Importer version" style={{ marginBottom: 16 }}>
      <Typography.Text strong>Importer version: {config.importerVersion ?? 'unbound'}</Typography.Text>
      {settings.error && <Alert type="error" title="Cannot list importer versions" description={String(settings.error)} />}
      {candidates.length > 0 && <>
        <div><Typography.Text type="secondary">Changing the version updates the saved configuration. Run the import separately to update namespace data.</Typography.Text></div>
        {unsaved && <div role="status">Save or discard configuration changes before changing the importer version.</div>}
        <Space wrap style={{ marginTop: 8 }}>
          {candidates.map((candidate) => <Button key={candidate} size="small" disabled={busy} onClick={() => { setRefused(null); setError(null); setVersion(candidate); }}>Use importer {candidate}</Button>)}
        </Space>
      </>}
      {version && <div style={{ marginTop: 12 }}>
        <h3>Review importer {config.importerVersion ?? 'unbound'} → {version}</h3>
        {preview.isFetching && <Spin size="small" aria-label="Loading version preview" />}
        {preview.error && <Alert type="error" title="Cannot preview version change" description={String(preview.error)} />}
        {currentPreview && !preview.isFetching && <Preview preview={currentPreview} />}
        {error && <Alert type="error" title="Version change failed" description={error} />}
        <Space style={{ marginTop: 12 }}>
          <Button size="small" disabled={change.isPending} onClick={() => { setVersion(null); setError(null); setRefused(null); }}>Cancel version change</Button>
          <Button size="small" type="primary" loading={change.isPending} disabled={busy || preview.isFetching || !!preview.error || !currentPreview?.allowed} onClick={() => void apply()}>Confirm version change</Button>
        </Space>
      </div>}
    </section>
  );
}
