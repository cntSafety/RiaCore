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
import { lazy, Suspense, useState, useCallback, useRef, useMemo, useEffect } from 'react';
import { Input, Popover, Button, List, Tag, Spin, Empty, Typography, theme, App } from 'antd';
import type { InputRef } from 'antd';
import { SearchOutlined, LinkOutlined, InfoCircleOutlined, ApartmentOutlined } from '@ant-design/icons';
import { isImportedRequirementConcept, type ConceptInstanceData, type SafetyRequirementRole } from '@riacore/app-contracts';
import { useMalfunction, useImportedRequirementSources, useSearchRequirementsAcrossNamespaces } from '../hooks/useSafetyQueries';
import { useLinkDirectRequirementToFm } from '../hooks/useSafetyMutations';
import { useNamespaceConnections } from '../../../../../hooks/useNamespaceConnections';
import { useImporterCatalog } from '../../../../../hooks/useImporterCatalog';
import { importedSourceBadge } from '../../../../../lib/namespaceTypeDecoration';
import type { SelectedTreeElement } from '../types';

const GenericModelBrowserModal = lazy(() => import('../../generic/GenericModelBrowserModal').then(m => ({ default: m.GenericModelBrowserModal })));

type RequirementTarget = Pick<ConceptInstanceData, 'node_id' | 'namespace'>;

interface ImportedRequirementPickerProps {
  fmNodeId: number;
  role?: SafetyRequirementRole;
  inline?: { onLinked: () => void; onPendingChange: (pending: boolean) => void };
  linkedNodeIds: Set<number>;
  malfunctionNamespace: string;
}

function getLabel(req: ConceptInstanceData): string {
  const a = req.attributes as Record<string, unknown>;
  const name = a.title ?? a.name ?? a.has_name ?? a.declared_name ?? a.qualified_name;
  return String(name ?? (getElementId(req) || req.node_id));
}

function getElementId(req: ConceptInstanceData): string {
  const a = req.attributes as Record<string, unknown>;
  return String(a.id ?? a.element_id ?? a.elementId ?? a.sysml_id ?? a.req_id ?? '');
}

export function ImportedRequirementPicker({ fmNodeId, linkedNodeIds, malfunctionNamespace, role, inline }: ImportedRequirementPickerProps) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState('');
  const [browseOpen, setBrowseOpen] = useState(false);
  const [browseNamespace, setBrowseNamespace] = useState('');
  const [selecting, setSelecting] = useState(false);
  const selectingRef = useRef(false);
  const inputRef = useRef<InputRef>(null);
  useEffect(() => {
    if (!open) return;
    const timer = setTimeout(() => inputRef.current?.focus(), 100);
    return () => clearTimeout(timer);
  }, [open]);
  const link = useLinkDirectRequirementToFm(undefined, role);
  const { message } = App.useApp();
  const { token } = theme.useToken();
  const importers = useImporterCatalog();

  const { data: connectionGraph, isError: connectionError } = useNamespaceConnections();
  const malfunction = useMalfunction(browseOpen ? fmNodeId : undefined);

  // Namespaces already connected (imported -> this malfunction's authored namespace).
  const connectedNamespaces = useMemo(() => {
    const names = (connectionGraph?.connections ?? [])
      .filter((c) => c.target === malfunctionNamespace)
      .map((c) => c.source);
    return new Set(names.sort());
  }, [connectionGraph, malfunctionNamespace]);

  const isConnected = useCallback(
    (req: RequirementTarget) => connectedNamespaces.has(req.namespace),
    [connectedNamespaces],
  );

  const { data: results, isFetching, isError, error } = useSearchRequirementsAcrossNamespaces(
    query, malfunctionNamespace, [...connectedNamespaces], role,
  );
  const visibleResults = results?.filter(req => isConnected(req) && isImportedRequirementConcept(req.concept));

  const browseSources = useImportedRequirementSources(
    malfunctionNamespace, [...connectedNamespaces], !!connectionGraph && (!!inline || open || browseOpen),
  );
  const browseNamespaces = (browseSources.data ?? [])
    .filter(name => connectedNamespaces.has(name))
    .map(name => ({ value: name, label: name }));
  const activeBrowseNamespace = browseNamespaces.some(ns => ns.value === browseNamespace)
    ? browseNamespace : browseNamespaces[0]?.value ?? '';
  const selectionDisabledReason = (element: SelectedTreeElement): string | undefined => {
    if (!browseNamespaces.some(ns => ns.value === element.namespace)) return 'This source is no longer available for linking.';
    if (!isImportedRequirementConcept(element.concept)) return 'Select a requirement; documents and other elements cannot be linked.';
    if (linkedNodeIds.has(element.nodeId)) return 'This requirement is already linked.';
    return undefined;
  };

  const handleOpen = useCallback((visible: boolean) => {
    setOpen(visible);
    if (visible) {
      setQuery('');
    }
  }, []);

  const performLink = useCallback(async (req: RequirementTarget) => {
    await link.mutateAsync({ failureModeNodeId: fmNodeId, requirementNodeId: req.node_id });
    setOpen(false);
    setQuery('');
    setBrowseOpen(false);
    inline?.onLinked();
  }, [link, fmNodeId, inline]);

  const setSelectionPending = (pending: boolean) => {
    selectingRef.current = pending;
    setSelecting(pending);
    inline?.onPendingChange(pending);
  };
  const finishSelection = () => setSelectionPending(false);
  const handleSelect = (req: RequirementTarget) => {
    if (selectingRef.current || linkedNodeIds.has(req.node_id)) return;
    if (!isConnected(req)) return;
    setSelectionPending(true);
    performLink(req).catch((err: unknown) => {
      message.error(String((err as Error)?.message ?? 'Failed to link requirement'));
    }).finally(finishSelection);
  };

  const content = (
    <div style={inline ? undefined : { width: 380, maxWidth: 'calc(100vw - 64px)' }}>
      <Input
        ref={inputRef}
        autoFocus={!!inline}
        size="small"
        prefix={<SearchOutlined style={{ color: '#8c8c8c' }} />}
        placeholder="Search by ID or name (min 2 chars)"
        value={query}
        onChange={e => setQuery(e.target.value)}
        style={{ marginBottom: 8 }}
        allowClear
      />
      {isFetching ? (
        <div style={{ textAlign: 'center', padding: '12px 0' }}><Spin size="small" /></div>
      ) : isError ? (
        <Typography.Text type="danger" style={{ fontSize: 12, padding: '8px 0', display: 'block' }}>
          Search failed: {error instanceof Error ? error.message : 'Unknown error'}
        </Typography.Text>
      ) : query.trim().length < 2 ? (
        <Typography.Text type="secondary" style={{ fontSize: 12, padding: '8px 0', display: 'block' }}>
          Search requirements connected to this analysis
        </Typography.Text>
      ) : !visibleResults || visibleResults.length === 0 ? (
        <Empty description="No matching requirements found" image={Empty.PRESENTED_IMAGE_SIMPLE} style={{ margin: '8px 0' }} />
      ) : (
        <List
          size="small"
          dataSource={visibleResults}
          style={{ maxHeight: 280, overflowY: 'auto' }}
          renderItem={(req) => {
            const already = linkedNodeIds.has(req.node_id);
            const badge = req.concept.startsWith('need_') ? undefined : importedSourceBadge(req.metamodel, req.namespace, importers);
            return (
              <List.Item style={{ padding: 0 }}>
                <Button
                  type="text"
                  block
                  disabled={already || selecting}
                  onClick={() => handleSelect(req)}
                  style={{ justifyContent: 'flex-start', gap: 6, padding: '4px 8px', height: 'auto' }}
                >
                  {badge && <Tag color={badge.color} style={{ fontSize: 10, margin: 0 }}>{badge.text}</Tag>}
                  <span style={{ fontSize: 12, fontWeight: 500, flexShrink: 0 }}>{getElementId(req)}</span>
                  <span style={{ fontSize: 12, color: token.colorTextSecondary, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                    {getLabel(req)}
                  </span>
                  {already && <Tag style={{ marginLeft: 'auto', fontSize: 10 }}>Linked</Tag>}
                </Button>
              </List.Item>
            );
          }}
        />
      )}
      <div style={{ borderTop: `1px solid ${token.colorBorderSecondary}`, marginTop: 8, paddingTop: 8 }}>
        <Button icon={<ApartmentOutlined />} block disabled={!connectionGraph || !browseSources.data || selecting} onClick={() => {
          setOpen(false);
          setBrowseNamespace('');
          setBrowseOpen(true);
        }}>Browse requirement hierarchy…</Button>
        {(connectionError || browseSources.isError) && <Typography.Text type="danger">Could not load connected import sources.</Typography.Text>}
      </div>
    </div>
  );

  return (
    <>
    {inline ? content : <Popover
      open={open}
      onOpenChange={handleOpen}
      content={content}
      title={
        <span style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
          Link Imported Requirement
          <Popover
            trigger="hover"
            placement="topLeft"
            content={
              <Typography.Text style={{ fontSize: 12 }}>
                Search connected requirements by ID or name.
              </Typography.Text>
            }
          >
            <InfoCircleOutlined style={{ fontSize: 12, color: token.colorTextQuaternary, cursor: 'help' }} />
          </Popover>
        </span>
      }
      trigger="click"
      placement="bottomLeft"
    >
      <Button size="small" type="dashed" icon={<LinkOutlined />} style={{ fontSize: 11, height: 22 }}>
        Link Imported
      </Button>
    </Popover>}
    {browseOpen && (
      <Suspense fallback={<Spin description="Opening requirement browser…"><div style={{ minHeight: 40 }} /></Spin>}>
        <GenericModelBrowserModal
          open
          onClose={() => setBrowseOpen(false)}
          namespace={activeBrowseNamespace}
          selection={{
            analysisNamespace: malfunctionNamespace,
            targetLabel: String(malfunction.data?.attributes.has_name ?? `Malfunction #${fmNodeId}`),
            namespaces: browseNamespaces,
            onNamespaceChange: setBrowseNamespace,
            disabledReason: selectionDisabledReason,
            onConfirm: (element) => {
              if (!selectionDisabledReason(element)) handleSelect({ node_id: element.nodeId, namespace: element.namespace });
            },
            isLinked: (element) => linkedNodeIds.has(element.nodeId),
            pending: selecting,
          }}
        />
      </Suspense>
    )}
    </>
  );
}
