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
 * Settings › Importers (importer plug-in plans WP13, WP16; proposal §2
 * "Enable and disable", §11 "Trust and security").
 *
 * Lists every installed importer version from both plug-in folders (and the
 * packages built into the application) with its folder, publisher, signature
 * and catalog status, declared capabilities, the sources of the open
 * workspace that use it, its effective state and an enable switch. The switch
 * writes the current user's per-user setting (`importers.setEnabled`); the
 * core checks the effective state before every importer process spawn and
 * before every publication.
 *
 * Plan WP16 adds:
 * - the distribution policy (read-only: user settings never override it), an
 *   error when it is unusable (every importer is then blocked);
 * - the approval of a workspace importer for the current user and this
 *   workspace, after the user has seen its publisher, signature, digest and
 *   capabilities (`importers.approve`), and withdrawing it;
 * - developer mode, only where the policy allows it, with a visible
 *   "unverified importers active" warning while one is in use;
 * - the user's publisher keys, only where the policy sets `allowUserKeys`.
 *
 * A run whose importer is disabled while it runs finishes in its own process
 * and then waits for the user's decision (decision D5). Such runs are listed
 * here with Publish and Discard, so a decision is possible even when the
 * dialog of the run that started them was closed.
 */

import { useState } from 'react';
import { Alert, App as AntdApp, Button, Empty, Input, Space, Spin, Switch, Tag, Tooltip, Typography, theme } from 'antd';
import { useQueryClient } from '@tanstack/react-query';
import type { ImporterSettingsEntry, ImporterSettingsList, PendingImportPublication } from '@riacore/app-contracts';
import { useImporterSettings, useImporterTrustChange, useSetImporterEnabled, IMPORTER_SETTINGS_QUERY_KEY } from '../../hooks/useImporterSettings';
import { api } from '../../api/riacore';
import { invalidateAfterContentChange } from '../../hooks/workspaceCacheReset';

const { Text, Title } = Typography;

const CAPABILITY_LABELS: Record<string, string> = {
  childProcess: 'child processes',
  workers: 'worker threads',
  nativeAddons: 'native add-ons',
};

/** States no setting of the user can change (checks 1 and 2). */
const FIXED_REASONS = new Set(['blocked-by-policy', 'invalid', 'conflicted']);

function stateTag(entry: ImporterSettingsEntry) {
  if (entry.state.enabled) return <Tag color="success">Enabled</Tag>;
  switch (entry.state.reason) {
    case 'user-disabled': return <Tag>Disabled</Tag>;
    case 'not-default': return <Tag>Not enabled by default</Tag>;
    case 'settings-unreadable': return <Tag color="error">Settings unreadable</Tag>;
    case 'blocked-by-policy': return <Tag color="error">Blocked by distribution</Tag>;
    case 'invalid': return <Tag color="error">Cannot be verified</Tag>;
    case 'conflicted': return <Tag color="error">Conflicting copies</Tag>;
    case 'awaiting-approval': return <Tag color="warning">Awaiting your approval</Tag>;
    case 'workspace-disabled': return <Tag>Disabled by workspace</Tag>;
    default: return <Tag>Disabled</Tag>;
  }
}

function signatureText(entry: ImporterSettingsEntry): string {
  const s = entry.signature;
  switch (s.state) {
    case 'built-in': return 'Built into RiaCore';
    case 'trusted': return `Signed by ${s.keyName || 'a trusted key'}`;
    case 'unsigned': return 'Unsigned (developer mode)';
    case 'failed': return 'Signature or contents could not be verified';
    case 'not-read': return 'Not read';
    default: return '';
  }
}

function folderText(entry: ImporterSettingsEntry): string {
  if (entry.builtIn) return 'Installed with RiaCore';
  return entry.folder === 'installation' ? 'Installation plug-in folder' : 'Workspace plug-in folder';
}

function ImporterRow({ entry, busy, onToggle, onApprove, onRevoke }: {
  entry: ImporterSettingsEntry;
  busy: boolean;
  onToggle: (entry: ImporterSettingsEntry, enabled: boolean) => void;
  onApprove: (entry: ImporterSettingsEntry) => void;
  onRevoke: (entry: ImporterSettingsEntry) => void;
}) {
  const { token } = theme.useToken();
  const [confirming, setConfirming] = useState(false);
  const capabilities = entry.capabilities.map((c) => CAPABILITY_LABELS[c] ?? c);
  const label = `${entry.displayName} ${entry.version}`;
  const fixed = !!entry.state.reason && FIXED_REASONS.has(entry.state.reason);
  const secondary = { fontSize: 12, color: token.colorTextSecondary, overflowWrap: 'anywhere' as const };
  return (
    <div
      data-testid={`importer-settings-row-${entry.importerId}@${entry.version}${entry.folder === 'workspace' ? '-workspace' : ''}`}
      style={{ padding: '10px 0', borderBottom: `1px solid ${token.colorBorderSecondary}` }}
    >
      <Space align="start" size={12} style={{ width: '100%' }}>
        <Switch
          aria-label={`Enable ${label}`}
          checked={!entry.userDisabled && entry.state.reason !== 'settings-unreadable' && !fixed}
          loading={busy}
          disabled={busy || fixed}
          onChange={(checked) => onToggle(entry, checked)}
        />
        <div style={{ flex: 1, minWidth: 0 }}>
          <Space size={6} wrap>
            <Text strong>{entry.displayName}</Text>
            <Text type="secondary">{entry.version}</Text>
            {stateTag(entry)}
            {entry.activeRuns > 0 && <Tag color="processing">Running</Tag>}
          </Space>
          <div style={secondary}>
            {entry.importerId} · {entry.publisher || 'unknown publisher'} · {folderText(entry)}
          </div>
          <div style={secondary}>
            {signatureText(entry)}
            {entry.digest && (
              <Tooltip title={`SHA-256 ${entry.digest}`}>
                <span> · {entry.digest.slice(0, 12)}…</span>
              </Tooltip>
            )}
          </div>
          {capabilities.length > 0 && <div style={secondary}>Requests: {capabilities.join(', ')}</div>}
          <div style={secondary}>
            {entry.sources.length === 0
              ? 'No source of the open workspace uses this version.'
              : `Used by ${entry.sources.map((s) => s.name || s.namespace).join(', ')}`}
          </div>
          {entry.problems.length > 0 && (
            <ul style={{ margin: '4px 0 0', paddingLeft: 18, fontSize: 12, color: token.colorError }}>
              {entry.problems.map((p) => <li key={p}>{p}</li>)}
            </ul>
          )}
          {!entry.state.enabled && entry.state.message && entry.problems.length === 0 && (
            <div style={{ fontSize: 12, color: token.colorTextTertiary }}>{entry.state.message}</div>
          )}
          {entry.folder === 'workspace' && entry.state.reason === 'awaiting-approval' && !confirming && (
            <Button size="small" style={{ marginTop: 6 }} onClick={() => setConfirming(true)}>Review and approve…</Button>
          )}
          {confirming && (
            <Alert
              type="warning"
              showIcon
              style={{ marginTop: 6 }}
              message={`Approve ${label} for this workspace?`}
              description={(
                <div style={{ fontSize: 12 }}>
                  <div>It comes with the workspace, not with RiaCore. Approving lets it run for you in this workspace only.</div>
                  <div>Publisher: {entry.publisher || 'unknown'}</div>
                  <div>{signatureText(entry)}</div>
                  {entry.digest && <div style={{ overflowWrap: 'anywhere' }}>SHA-256: {entry.digest}</div>}
                  <div>Capabilities: {capabilities.length ? capabilities.join(', ') : 'none beyond reading its input'}</div>
                  <Space style={{ marginTop: 8 }}>
                    <Button size="small" type="primary" loading={busy} onClick={() => { setConfirming(false); onApprove(entry); }}>Approve</Button>
                    <Button size="small" disabled={busy} onClick={() => setConfirming(false)}>Cancel</Button>
                  </Space>
                </div>
              )}
            />
          )}
          {entry.folder === 'workspace' && entry.approval && (
            <div style={secondary}>
              Approved by {entry.approval.user || 'you'} on {entry.approval.approvedAt.slice(0, 10)}
              <Button type="link" size="small" disabled={busy} onClick={() => onRevoke(entry)}>Withdraw approval</Button>
            </div>
          )}
        </div>
      </Space>
    </div>
  );
}

function PendingRow({ item, onDecide, busy }: {
  item: PendingImportPublication;
  busy: boolean;
  onDecide: (item: PendingImportPublication, publish: boolean) => void;
}) {
  return (
    <Alert
      type="warning"
      showIcon
      style={{ marginBottom: 8 }}
      message={`Import of '${item.namespace}' awaits your decision`}
      description={
        <div>
          <div>{item.message}</div>
          <Space style={{ marginTop: 8 }}>
            <Button size="small" type="primary" loading={busy} onClick={() => onDecide(item, true)}>Publish</Button>
            <Button size="small" disabled={busy} onClick={() => onDecide(item, false)}>Discard</Button>
          </Space>
        </div>
      }
    />
  );
}

function PolicySection({ data }: { data: ImporterSettingsList }) {
  const { token } = theme.useToken();
  const policy = data.policy;
  if (!policy) return null;
  const workspaceRule = {
    allow: 'Workspace importers are accepted after your approval; unsigned ones only in developer mode.',
    signed: 'Workspace importers must be signed by a trusted key and approved by you.',
    deny: 'Workspace plug-in folders are ignored.',
  }[policy.workspaceImporters];
  return (
    <div data-testid="importer-policy" style={{ marginTop: 12, fontSize: 12, color: token.colorTextSecondary }}>
      {policy.problems.length > 0 ? (
        <Alert
          type="error"
          showIcon
          message="The distribution policy cannot be used"
          description={`${policy.problems.join('; ')}. Every importer is blocked until the distribution fixes ${policy.path}.`}
        />
      ) : (
        <div>
          <Text strong style={{ fontSize: 12 }}>Distribution policy. </Text>
          {workspaceRule}
          {policy.blockedImporters.length > 0 && ` Blocked: ${policy.blockedImporters.join(', ')}.`}
          {policy.trustedKeys.length > 0 && ` Trusted keys: ${policy.trustedKeys.map((k) => k.name).join(', ')}.`}
          {' '}Your settings cannot override it.
        </div>
      )}
    </div>
  );
}

function TrustSection({ data, busy, run }: {
  data: ImporterSettingsList;
  busy: boolean;
  run: (label: string, action: () => Promise<ImporterSettingsList>) => void;
}) {
  const { token } = theme.useToken();
  const [keyName, setKeyName] = useState('');
  const [keyPem, setKeyPem] = useState('');
  const dev = data.developerMode;
  return (
    <div style={{ marginTop: 12 }}>
      {data.trustProblem && (
        <Alert
          type="error"
          showIcon
          style={{ marginBottom: 8 }}
          message="Your importer approvals cannot be read"
          description={`${data.trustProblem}. No approval, key or developer mode applies until you change one of them here, which replaces the file.`}
        />
      )}
      {dev?.unverifiedActive && (
        <Alert type="warning" showIcon style={{ marginBottom: 8 }} message="Unverified importers are active" description="Developer mode lets unsigned importers run. Switch it off when you no longer need it." />
      )}
      {dev?.available && (
        <Space size={8} align="center" style={{ marginBottom: 8 }}>
          <Switch
            aria-label="Developer mode"
            checked={dev.enabled}
            disabled={busy}
            onChange={(checked) => run(checked ? 'Developer mode is on' : 'Developer mode is off', () => api.importers.setDeveloperMode(checked))}
          />
          <Text style={{ fontSize: 12 }}>Developer mode: load unsigned importers</Text>
        </Space>
      )}
      {data.policy?.allowUserKeys && (
        <div data-testid="importer-user-keys" style={{ fontSize: 12 }}>
          <Text strong style={{ fontSize: 12 }}>Your publisher keys</Text>
          {(data.userKeys ?? []).length === 0 && <div style={{ color: token.colorTextSecondary }}>None.</div>}
          {(data.userKeys ?? []).map((k) => (
            <div key={k.fingerprint} style={{ overflowWrap: 'anywhere' }}>
              {k.name} · {k.fingerprint.slice(0, 16)}…
              <Button type="link" size="small" disabled={busy} onClick={() => run(`Removed key ${k.name}`, () => api.importers.removeUserKey(k.fingerprint))}>Remove</Button>
            </div>
          ))}
          <Space direction="vertical" size={4} style={{ width: '100%', marginTop: 4 }}>
            <Input size="small" aria-label="Key name" placeholder="Key name" value={keyName} onChange={(e) => setKeyName(e.target.value)} />
            <Input.TextArea aria-label="Public key (PEM)" placeholder="-----BEGIN PUBLIC KEY-----" rows={3} value={keyPem} onChange={(e) => setKeyPem(e.target.value)} />
            <Button
              size="small"
              disabled={busy || !keyName.trim() || !keyPem.trim()}
              onClick={() => run(`Added key ${keyName.trim()}`, async () => {
                const list = await api.importers.addUserKey(keyName.trim(), keyPem.trim());
                setKeyName('');
                setKeyPem('');
                return list;
              })}
            >
              Add key
            </Button>
          </Space>
        </div>
      )}
    </div>
  );
}

export function ImportersSettingsSection() {
  const { token } = theme.useToken();
  const { message } = AntdApp.useApp();
  const queryClient = useQueryClient();
  const settingsQuery = useImporterSettings();
  const setEnabled = useSetImporterEnabled();
  const trustChange = useImporterTrustChange((action: () => Promise<ImporterSettingsList>) => action());
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [deciding, setDeciding] = useState<string | null>(null);

  const rowKey = (entry: ImporterSettingsEntry) => `${entry.importerId}@${entry.version}:${entry.folder}`;

  const handleToggle = (entry: ImporterSettingsEntry, enabled: boolean) => {
    setBusyKey(rowKey(entry));
    setEnabled.mutate({ importerId: entry.importerId, version: entry.version, enabled }, {
      onSuccess: () => {
        if (!enabled && entry.activeRuns > 0) {
          void message.info('A running import of this importer finishes and then asks before it is published.', 6);
        }
      },
      onError: (err) => message.error(String(err?.message ?? 'Failed to save setting')),
      onSettled: () => setBusyKey(null),
    });
  };

  const runTrust = (label: string, action: () => Promise<ImporterSettingsList>, key = 'trust') => {
    setBusyKey(key);
    trustChange.mutate(action, {
      onSuccess: () => { void message.success(label); },
      onError: (err) => message.error(String(err?.message ?? 'Failed to save setting')),
      onSettled: () => setBusyKey(null),
    });
  };

  const handleDecide = async (item: PendingImportPublication, publish: boolean) => {
    setDeciding(item.runId);
    try {
      await api.imports.confirmPublication(item.runId, publish);
      void message.success(publish ? `Published the import of '${item.namespace}'.` : `Discarded the import of '${item.namespace}'; the previous import is unchanged.`);
      if (publish) await invalidateAfterContentChange(queryClient);
    } catch (err) {
      void message.error(err instanceof Error ? err.message : String(err));
    } finally {
      setDeciding(null);
      await queryClient.invalidateQueries({ queryKey: IMPORTER_SETTINGS_QUERY_KEY });
      await queryClient.invalidateQueries({ queryKey: ['imports.listSources'] });
    }
  };

  const data = settingsQuery.data;
  return (
    <div>
      <Title level={5} style={{ marginTop: 0 }}>
        Importers
      </Title>
      <Text type="secondary" style={{ fontSize: 12 }}>
        A disabled importer never runs: no import, re-import or update from a branch starts for the
        sources that use it. Namespaces it produced stay readable, browsable and linkable. These
        settings and approvals are yours on this computer and do not travel with a workspace.
      </Text>
      {data?.settingsProblem && (
        <Alert
          type="error"
          showIcon
          style={{ marginTop: 12 }}
          message="The importer settings cannot be read"
          description={`${data.settingsProblem}. Every importer stays disabled until you change a setting here, which replaces the file.`}
        />
      )}
      {data && <PolicySection data={data} />}
      {data && <TrustSection data={data} busy={busyKey === 'trust'} run={(label, action) => runTrust(label, action)} />}
      {data?.workspace?.settingsProblem && (
        <Alert
          type="error"
          showIcon
          style={{ marginTop: 12 }}
          message="The workspace importer setting cannot be read"
          description={`${data.workspace.settingsProblem}. The workspace's own importers stay disabled until it is fixed.`}
        />
      )}
      <div style={{ marginTop: 12 }}>
        {(data?.pendingPublications ?? []).map((item) => (
          <PendingRow key={item.runId} item={item} busy={deciding === item.runId} onDecide={(i, p) => { void handleDecide(i, p); }} />
        ))}
      </div>
      {settingsQuery.isLoading && <Spin size="small" />}
      {settingsQuery.isError && (
        <Alert type="error" showIcon message={String((settingsQuery.error as Error)?.message ?? 'Failed to load importer settings')} />
      )}
      {data && data.entries.length === 0 && <Empty description="No importer is installed" />}
      {data && data.entries.map((entry) => (
        <ImporterRow
          key={rowKey(entry)}
          entry={entry}
          busy={busyKey === rowKey(entry)}
          onToggle={handleToggle}
          onApprove={(e) => runTrust(`Approved ${e.displayName} ${e.version} for this workspace`, () => api.importers.approve(e.importerId, e.version), rowKey(e))}
          onRevoke={(e) => runTrust(`Withdrew the approval of ${e.displayName} ${e.version}`, () => api.importers.revokeApproval(e.importerId, e.version), rowKey(e))}
        />
      ))}
      {data?.settingsPath && (
        <Tooltip title={data.settingsPath}>
          <div style={{ marginTop: 12, color: token.colorTextTertiary, fontSize: 12, overflowWrap: 'anywhere' }}>
            Changes apply to the next run. Stored in {data.settingsPath}
            {data.workspace && ` · Workspace importers: ${data.workspace.pluginsDir}`}
          </div>
        </Tooltip>
      )}
    </div>
  );
}
