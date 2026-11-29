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
import type { ProfileReviewOption, SafetyRequirementRole } from '@riacore/app-contracts';
/**
 * MalfunctionSections.tsx
 *
 * Self-contained section components extracted from CenterPanel tab bodies.
 * Each component owns its own data-fetching via the same hooks the tab bodies
 * already use, and accepts a minimal prop set:
 *
 *   { fmNodeId: number; namespace: string; workspaceKey: string | null; triggerAutoSave?: () => void }
 *
 * This allows the components to be used both inside CenterPanel's tab bodies
 * (as before) and inside MalfunctionTableView's modal overlay.
 *
 * Requirements: 5.1, 5.2, 5.3, 5.4
 */

import { useImporterCatalog } from '../../../../../hooks/useImporterCatalog';
import { importedSourceBadge } from '../../../../../lib/namespaceTypeDecoration';
import type { TreeNodeNavigator } from '../types';
import { AsilSelect } from './AsilSelect';
import {
  App,
  Button,
  Card,
  ConfigProvider,
  Divider,
  Dropdown,
  Input,
  Select,
  Segmented,
  Space,
  Spin,
  Tag,
  Tooltip,
  Typography,
  theme,
} from 'antd';
import type { InputRef } from 'antd';
import {
  CheckOutlined,
  CommentOutlined,
  CloseOutlined,
  DeleteOutlined,
  DownOutlined,
  EditOutlined,
  FileTextOutlined,
  LinkOutlined,
  MoreOutlined,
  PlusOutlined,
  SafetyCertificateOutlined,
} from '@ant-design/icons';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { ConceptInstanceData, ReviewItemData } from '@riacore/app-contracts';
import {
  useAllSafetyTasks,
  useDirectRequirementsForFm,
  useRequirementsForFm,
  useReviewItems,
  useRiskRating,
  useSafetyTasks,
} from '../hooks/useSafetyQueries';
import {
  useCreateRequirement,
  useCreateReviewItem,
  useCreateRiskRating,
  useCreateSafetyTask,
  useDeleteRiskRating,
  useDeleteSafetyTask,
  useLinkRequirementToFm,
  useLinkSafetyTaskToFm,
  useUnlinkDirectRequirementFromFm,
  useUpdateRequirement,
  useUpdateReviewItem,
  useUpdateRiskRating,
  useUpdateSafetyTask,
  useDeleteRequirement,
  useDeleteReviewItem,
  useUnlinkRequirementFromFm,
  useUnlinkSafetyTaskFromFm,
} from '../hooks/useSafetyMutations';
import { useRequirements } from '../hooks/useSafetyQueries';
import { AsilTag } from './AsilTag';
import { DeleteWithPreview } from './DeleteWithPreview';
import { ImportedRequirementPicker } from './ImportedRequirementPicker';
import { LinkedRequirementRow } from './LinkedRequirementRow';
import { parseAsilLevel } from '../config/asilColors';
import { ReviewInstructionsModal } from './ReviewInstructionsModal';
import { ActionPriorityTag } from './ActionPriorityTag';
import { useSafetyProfileMetadata } from '../hooks/useSafetyProfileMetadata';
import { useSafetyMetamodel } from '../hooks/safetyMetamodelContext';
import './malfunction-editor.css';

// ─────────────────────────────────────────────────────────────────────────────
// Shared prop interface
// ─────────────────────────────────────────────────────────────────────────────

export interface MalfunctionSectionProps {
  fmNodeId: number;
  namespace: string;
  workspaceKey: string | null;
  triggerAutoSave?: () => void;
}

type NavigableSectionProps = MalfunctionSectionProps & {
  onNavigateToNode?: TreeNodeNavigator;
};

// ─────────────────────────────────────────────────────────────────────────────
// Internal helpers (mirrored from CenterPanel)
// ─────────────────────────────────────────────────────────────────────────────

function useSavedFeedback() {
  const [isSaved, setIsSaved] = useState(false);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const markSaved = useCallback(() => {
    setIsSaved(true);
    if (timerRef.current) clearTimeout(timerRef.current);
    timerRef.current = setTimeout(() => setIsSaved(false), 2000);
  }, []);

  return { isSaved, markSaved };
}

function SavedBadge({ visible }: { visible: boolean }) {
  return (
    <Typography.Text
      type="secondary"
      role="status"
      style={{
        fontSize: 12,
        opacity: visible ? 1 : 0,
        transition: 'opacity 0.3s',
        pointerEvents: 'none',
      }}
    >
      Saved ✓
    </Typography.Text>
  );
}

function GhostInputRow({
  placeholder,
  onSubmit,
  loading,
  inputRef,
}: {
  placeholder: string;
  onSubmit: (value: string) => Promise<void>;
  loading?: boolean;
  inputRef?: React.RefObject<InputRef | null>;
}) {
  const { token } = theme.useToken();
  const [active, setActive] = useState(false);
  const [value, setValue] = useState('');

  const handleSubmit = async () => {
    if (!value.trim()) { setActive(false); return; }
    await onSubmit(value.trim());
    setValue('');
    setActive(false);
  };

  if (!active) {
    return (
      <div
        tabIndex={0}
        role="button"
        style={{
          border: `1px solid ${token.colorBorder}`,
          borderRadius: token.borderRadiusSM,
          padding: '6px 10px',
          cursor: 'pointer',
          display: 'flex',
          alignItems: 'center',
          gap: 8,
          background: token.colorBgContainer,
          outline: 'none',
        }}
        onClick={() => setActive(true)}
        onFocus={() => setActive(true)}
      >
        {loading ? <Spin size="small" /> : <PlusOutlined style={{ fontSize: 11, color: token.colorPrimary }} />}
        <span style={{ fontSize: 12, color: token.colorText }}>{placeholder}</span>
      </div>
    );
  }

  return (
    <Input
      ref={inputRef}
      autoFocus
      size="small"
      placeholder={placeholder}
      value={value}
      onChange={(e) => setValue(e.target.value)}
      onPressEnter={() => { void handleSubmit(); }}
      onBlur={() => { void handleSubmit(); }}
      onKeyDown={(e) => { if (e.key === 'Escape') { setValue(''); setActive(false); } }}
      suffix={loading ? <Spin size="small" /> : null}
      style={{ fontSize: 12 }}
    />
  );
}

// ─────────────────────────────────────────────────────────────────────────────
// RiskRatingSection
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Self-contained Risk Rating section.
 * Calls `useRiskRating(fmNodeId)` internally; requires only
 * `{ fmNodeId, namespace, workspaceKey, triggerAutoSave }`.
 *
 * Requirements: 5.4
 */
export function RiskRatingSection({ fmNodeId, workspaceKey: _workspaceKey, triggerAutoSave }: MalfunctionSectionProps) {
  const { token: rrt } = theme.useToken();
  const { message } = App.useApp();
  const riskRatingQuery = useRiskRating(fmNodeId);
  const riskRating = riskRatingQuery.data;
  const loading = riskRatingQuery.isLoading;

  const createRiskRating = useCreateRiskRating(triggerAutoSave);
  const updateRiskRating = useUpdateRiskRating(fmNodeId, triggerAutoSave);
  const deleteRiskRating = useDeleteRiskRating(fmNodeId, triggerAutoSave);
  const profile = useSafetyProfileMetadata();
  // SOTIF reduces the risk rating to a free-text residual-risk argument: no
  // Severity/Occurrence/Detection and no RPN (an ordinal score is not a SOTIF
  // acceptance argument). Keyed off the active metamodel so the same section
  // component serves both worlds.
  const isSotif = useSafetyMetamodel() === 'SOTIF_ANALYSIS';

  const [severity, setSeverity] = useState('');
  const [occurrence, setOccurrence] = useState('');
  const [detection, setDetection] = useState('');
  const [note, setNote] = useState('');
  const { isSaved, markSaved } = useSavedFeedback();
  const [fieldError, setFieldError] = useState('');
  const [instructionsOpen, setInstructionsOpen] = useState(false);

  const storedSeverity = riskRating?.attributes.has_severity;
  const storedOccurrence = riskRating?.attributes.has_occurrence_level;
  const storedDetection = riskRating?.attributes.has_detection_level;
  const storedNote = riskRating?.attributes.risk_rating_note;
  useEffect(() => {
    setSeverity(String(storedSeverity ?? ''));
    setOccurrence(String(storedOccurrence ?? ''));
    setDetection(String(storedDetection ?? ''));
    setFieldError('');
  }, [riskRating?.node_id, storedSeverity, storedOccurrence, storedDetection]);

  useEffect(() => { setNote(String(storedNote ?? '')); }, [riskRating?.node_id, storedNote]);

  const saveField = useCallback(async (updates: Record<string, string>, resetAxes?: true) => {
    if (!riskRating) return;
    try {
      await updateRiskRating.mutateAsync({ nodeId: riskRating.node_id, updates, resetAxes });
      if (resetAxes) {
        setSeverity('');
        setOccurrence('');
        setDetection('');
      }
      setFieldError('');
      markSaved();
    } catch (err: unknown) {
      setFieldError(String((err as Error)?.message ?? 'Failed to update risk rating'));
    }
  }, [riskRating, updateRiskRating, markSaved]);

  const editAxis = (key: string, value: string) => {
    const axes = { has_severity: severity, has_occurrence_level: occurrence, has_detection_level: detection, [key]: value };
    const stored = riskRating?.attributes;
    const complete = profile.severityOptions.some(option => option.value === stored?.has_severity)
      && profile.occurrenceOptions.some(option => option.value === stored?.has_occurrence_level)
      && profile.detectionOptions.some(option => option.value === stored?.has_detection_level);
    if (complete) {
      void saveField({ [key]: value });
    } else if (Object.values(axes).every(Boolean)) void saveField(axes);
    else setFieldError('Choose all three rating levels to save this assessment.');
  };

  const handleCreate = async () => {
    try {
      // SOTIF: create a note-only risk rating — no Severity/Occurrence/Detection,
      // so no S/O/D or RPN is persisted or exported.
      await createRiskRating.mutateAsync(
        isSotif
          ? { failureModeNodeId: fmNodeId }
          : {
              failureModeNodeId: fmNodeId,
              severity: profile.riskDefaults.severity,
              occurrence: profile.riskDefaults.occurrence,
              detection: profile.riskDefaults.detection,
            },
      );
    } catch (err: unknown) {
      message.error(String((err as Error)?.message ?? 'Failed to create risk rating'));
    }
  };

  if (loading || profile.isLoading) {
    return <div style={{ padding: 12, textAlign: 'center' }}><Spin size="small" /></div>;
  }

  if (profile.error) {
    return <Typography.Text type="danger">Could not load safety profile metadata: {profile.error.message}</Typography.Text>;
  }

  if (!riskRating) {
    return (
      <Button
        type="dashed"
        size="small"
        icon={<PlusOutlined />}
        loading={createRiskRating.isPending}
        onClick={() => void handleCreate()}
        style={{ fontSize: 12 }}
      >
        {isSotif ? 'Add Risk Rating Note' : 'Add Risk Rating'}
      </Button>
    );
  }

  const gridLabelStyle: React.CSSProperties = { fontSize: 12, fontWeight: 500, color: rrt.colorTextSecondary, marginBottom: 4, textTransform: 'uppercase', letterSpacing: '0.05em' };

  // SOTIF: note-only view — the residual-risk argument that points at the
  // scenario-based validation evidence. No Severity/Occurrence/Detection/RPN.
  if (isSotif) {
    return (
      <>
        <Card className="malfunction-section" size="small" styles={{ body: { padding: 14 } }}>
          <div style={{ display: 'flex', flexDirection: 'column', gap: 0 }}>
            <div style={gridLabelStyle}>Risk Rating Note — residual-risk argument</div>
            <Input.TextArea
              size="small"
              autoSize={{ minRows: 4 }}
              value={note}
              onChange={(e) => setNote(e.target.value)}
              onBlur={() => saveField({ risk_rating_note: note })}
              placeholder="Summarize why the residual risk is sufficiently reduced and point to the validation evidence (scenario catalog, simulation / real-world results, runtime measures)…"
              style={{ fontSize: 13 }}
            />
            {fieldError && <Typography.Text type="danger" role="alert">{fieldError}</Typography.Text>}
            <Typography.Text type="secondary" style={{ fontSize: 11, marginTop: 8 }}>
              For SOTIF, Severity / Occurrence / Detection and the RPN are not used — an ordinal score is not a SOTIF acceptance argument. Only this free-text argument is kept.
            </Typography.Text>
            <div className="malfunction-actions" style={{ justifyContent: 'space-between', marginTop: 12, paddingTop: 12, borderTop: `1px solid ${rrt.colorBorderSecondary}` }}>
              <SavedBadge visible={isSaved} />
              {['has_severity', 'has_occurrence_level', 'has_detection_level', 'risk_priority_number'].some(key => Object.hasOwn(riskRating.attributes, key)) &&
                <Button size="small" onClick={() => void saveField({}, true)}>Clear legacy rating levels</Button>}
              <DeleteWithPreview nodeId={riskRating.node_id} onConfirm={() => deleteRiskRating.mutateAsync(riskRating.node_id)}>
                {(openPreview) => (
                  <Button size="small" danger icon={<DeleteOutlined />} onClick={openPreview}>Delete</Button>
                )}
              </DeleteWithPreview>
            </div>
          </div>
        </Card>
      </>
    );
  }

  return (
    <>
      {/* Card matches the SafetyTaskSection / RequirementsSection row style:
          same padding, uppercase field labels, and a bordered-top action footer. */}
      <Card className="malfunction-section" size="small" styles={{ body: { padding: 14 } }}>
        <div style={{ display: 'flex', flexDirection: 'column', gap: 0 }}>
          {/* Metadata grid */}
          <div className="malfunction-fields malfunction-fields--risk">
            <div>
              <div style={gridLabelStyle}>Severity</div>
              <Select
                size="small"
                value={severity}
                options={profile.severityOptions}
                onChange={(v) => { setSeverity(v); editAxis('has_severity', v); }}
                style={{ width: '100%' }}
              />
            </div>
            <div>
              <div style={gridLabelStyle}>Occurrence</div>
              <Select
                size="small"
                value={occurrence}
                options={profile.occurrenceOptions}
                onChange={(v) => { setOccurrence(v); editAxis('has_occurrence_level', v); }}
                style={{ width: '100%' }}
                optionRender={(option) => (
                  <div>
                    <div>{option.label}</div>
                    {(option.data as any).desc && <div style={{ fontSize: 11, color: rrt.colorTextTertiary, whiteSpace: 'normal', lineHeight: '1.3' }}>{(option.data as any).desc}</div>}
                  </div>
                )}
                popupMatchSelectWidth={360}
              />
            </div>
            <div>
              <div style={gridLabelStyle}>Detection</div>
              <Select
                size="small"
                value={detection}
                options={profile.detectionOptions}
                onChange={(v) => { setDetection(v); editAxis('has_detection_level', v); }}
                style={{ width: '100%' }}
                optionRender={(option) => (
                  <div>
                    <div>{option.label}</div>
                    {(option.data as any).desc && <div style={{ fontSize: 11, color: rrt.colorTextTertiary, whiteSpace: 'normal', lineHeight: '1.3' }}>{(option.data as any).desc}</div>}
                  </div>
                )}
                popupMatchSelectWidth={360}
              />
            </div>
          </div>

          {fieldError && <Typography.Text type="danger" role="alert">{fieldError}</Typography.Text>}

          {/* Note — full width below grid */}
          <div style={{ marginTop: 10 }}>
            <div style={gridLabelStyle}>Note</div>
            <Input.TextArea
              size="small"
              autoSize={{ minRows: 2 }}
              value={note}
              onChange={(e) => setNote(e.target.value)}
              onBlur={() => saveField({ risk_rating_note: note })}
              placeholder="Rationale…"
              style={{ fontSize: 13 }}
            />
          </div>

          {/* Actions — bordered-top footer matching the Safety Task / Requirement rows */}
          <div className="malfunction-actions" style={{ justifyContent: 'space-between', marginTop: 12, paddingTop: 12, borderTop: `1px solid ${rrt.colorBorderSecondary}` }}>
            <Space size={8} wrap>
              <Tag color="purple" style={{ fontSize: 12, margin: 0 }}>RPN {String(riskRating.attributes?.risk_priority_number ?? 'N/A')}</Tag>
              <ActionPriorityTag
                actionPriority={profile.actionPriority}
                severity={severity}
                occurrence={occurrence}
                detection={detection}
              />
              <SavedBadge visible={isSaved} />
            </Space>
            <Space size={8} wrap>
              <Button size="small" onClick={() => void saveField({}, true)}>Reset rating</Button>
              <Button size="small" icon={<FileTextOutlined />} onClick={() => setInstructionsOpen(true)}>Review Instructions</Button>
              <DeleteWithPreview nodeId={riskRating.node_id} onConfirm={() => deleteRiskRating.mutateAsync(riskRating.node_id)}>
                {(openPreview) => (
                  <Button size="small" danger icon={<DeleteOutlined />} onClick={openPreview}>Delete</Button>
                )}
              </DeleteWithPreview>
            </Space>
          </div>
        </div>
      </Card>
      <ReviewInstructionsModal open={instructionsOpen} onClose={() => setInstructionsOpen(false)} />
    </>
  );
}

// ─────────────────────────────────────────────────────────────────────────────
// SafetyTaskSection
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Self-contained Safety Task section.
 * Layout mirrors RequirementsSection: toolbar top-right, Card list, ghost add-row.
 *
 * Requirements: 5.1
 */
export function SafetyTaskSection({ fmNodeId, namespace, workspaceKey, triggerAutoSave, onNavigateToNode }: NavigableSectionProps) {
  const { token } = theme.useToken();
  const { message } = App.useApp();
  const profile = useSafetyProfileMetadata();
  const tasksQuery = useSafetyTasks(fmNodeId);
  const tasks = tasksQuery.data ?? [];
  const loading = tasksQuery.isLoading;

  const createTask = useCreateSafetyTask(namespace, workspaceKey, triggerAutoSave);
  const linkTask = useLinkSafetyTaskToFm(namespace, triggerAutoSave);
  const allTasksQuery = useAllSafetyTasks(namespace);
  const [linkingExisting, setLinkingExisting] = useState(false);
  const [selectedTaskId, setSelectedTaskId] = useState<number | undefined>();

  // ── Ghost add-row state ───────────────────────────────────────────────────
  const [ghostActive, setGhostActive] = useState(false);
  const [ghostName, setGhostName] = useState('');
  const [ghostType, setGhostType] = useState('');
  const [ghostStatus, setGhostStatus] = useState('');
  const [ghostResponsible, setGhostResponsible] = useState('');
  const [ghostDescription, setGhostDescription] = useState('');
  const [ghostReference, setGhostReference] = useState('');

  useEffect(() => {
    setGhostType((current) => current || profile.taskDefaults.type);
    setGhostStatus((current) => current || profile.taskDefaults.status);
  }, [profile.taskDefaults]);

  const linkedTaskIds = useMemo(() => new Set(tasks.map((task) => task.node_id)), [tasks]);
  const availableTasks = useMemo(
    () => (allTasksQuery.data ?? []).filter((task) => !linkedTaskIds.has(task.node_id)),
    [allTasksQuery.data, linkedTaskIds],
  );

  const resetGhost = () => {
    setGhostActive(false);
    setGhostName('');
    setGhostType(profile.taskDefaults.type);
    setGhostStatus(profile.taskDefaults.status);
    setGhostResponsible('');
    setGhostDescription('');
    setGhostReference('');
  };

  const handleCreate = async () => {
    if (!ghostName.trim()) return;
    try {
      await createTask.mutateAsync({
        failureModeNodeId: fmNodeId,
        name: ghostName.trim(),
        description: ghostDescription.trim() || ghostName.trim(),
        status: ghostStatus,
        type: ghostType,
        responsible: ghostResponsible.trim() || undefined,
        reference: ghostReference.trim() || undefined,
      } as Parameters<typeof createTask.mutateAsync>[0]);
      resetGhost();
    } catch (err: unknown) {
      message.error(String((err as Error)?.message ?? 'Failed to create safety task'));
    }
  };

  const handleLinkExisting = async () => {
    if (selectedTaskId === undefined) return;
    try {
      await linkTask.mutateAsync({ failureModeNodeId: fmNodeId, safetyTaskNodeId: selectedTaskId });
      setSelectedTaskId(undefined);
      setLinkingExisting(false);
    } catch (err: unknown) {
      message.error(String((err as Error)?.message ?? 'Failed to link safety task'));
    }
  };

  if (loading) {
    return <div style={{ padding: 12, textAlign: 'center' }}><Spin size="small" /></div>;
  }

  return (
    <div className="malfunction-section malfunction-stack">
      {/* ── Toolbar: add + link actions top-right (matches RequirementsSection) ── */}
      <div className="malfunction-toolbar">
        <Button
          size="small"
          type="dashed"
          icon={<PlusOutlined />}
          onClick={() => setGhostActive(true)}
          disabled={ghostActive}
          style={{ fontSize: 12 }}
        >
          Add Task
        </Button>
        {linkingExisting ? (
          <Space wrap style={{ minWidth: 0, maxWidth: '100%' }}>
            <Select
              showSearch
              placeholder={availableTasks.length === 0 ? 'No reusable tasks available' : 'Search existing tasks…'}
              value={selectedTaskId}
              onChange={setSelectedTaskId}
              options={availableTasks.map((task) => ({
                value: task.node_id,
                label: String(task.attributes?.has_name ?? `Safety Task ${task.node_id}`),
              }))}
              loading={allTasksQuery.isLoading}
              disabled={availableTasks.length === 0}
              style={{ width: 240, maxWidth: '100%' }}
              optionFilterProp="label"
            />
            <Button size="small" type="primary" onClick={() => void handleLinkExisting()} loading={linkTask.isPending} disabled={selectedTaskId === undefined}>Link</Button>
            <Button size="small" onClick={() => { setLinkingExisting(false); setSelectedTaskId(undefined); }}>Cancel</Button>
          </Space>
        ) : (
          <Button
            size="small"
            type="dashed"
            icon={<LinkOutlined />}
            onClick={() => setLinkingExisting(true)}
            disabled={allTasksQuery.isLoading || availableTasks.length === 0}
            style={{ fontSize: 12 }}
          >
            Link Existing Task
          </Button>
        )}
      </div>

      {/* ── Task list ─────────────────────────────────────────────────────── */}
      {tasks.map((task) => (
        <Card key={task.node_id} size="small" styles={{ body: { padding: 14 } }}>
          <TaskListRow
            namespace={namespace}
            fmNodeId={fmNodeId}
            task={task}
            onNavigate={onNavigateToNode && (() => onNavigateToNode(task.node_id, task.namespace, task.concept))}
            workspaceKey={workspaceKey}
            triggerAutoSave={triggerAutoSave}
          />
        </Card>
      ))}

      {/* ── Ghost add-row ─────────────────────────────────────────────────── */}
      {ghostActive ? (
        <div
          style={{
            border: `1px solid ${token.colorBorder}`,
            borderRadius: token.borderRadius,
            padding: 14,
            display: 'flex',
            flexDirection: 'column',
            gap: 0,
            background: token.colorBgContainer,
          }}
        >
          {/* Name — borderless title input (required — the Save button stays
              disabled until this has text, since a task must have a name). */}
          <div style={{ fontSize: 12, fontWeight: 500, color: token.colorTextSecondary, marginBottom: 4, textTransform: 'uppercase', letterSpacing: '0.05em' }}>
            Task name <span style={{ color: token.colorError }}>*</span>
          </div>
          <Input.TextArea
            autoFocus
            size="small"
            placeholder="Add task name"
            value={ghostName}
            onChange={(e) => setGhostName(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Escape') resetGhost();
              if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); if (ghostName.trim()) void handleCreate(); }
            }}
            autoSize={{ minRows: 1 }}
            style={{ fontSize: 13, fontWeight: 600, resize: 'none', border: 'none', borderBottom: `1px solid ${token.colorBorderSecondary}`, borderRadius: 0, padding: '0 0 8px 0', boxShadow: 'none', background: 'transparent' }}
          />

          {/* Metadata grid */}
          <div className="malfunction-fields" style={{ paddingTop: 12 }}>
            <div>
              <div style={{ fontSize: 12, fontWeight: 500, color: token.colorTextSecondary, marginBottom: 4, textTransform: 'uppercase', letterSpacing: '0.05em' }}>Type</div>
              <Select
                size="small"
                value={ghostType}
                options={profile.taskTypeOptions}
                onChange={setGhostType}
                style={{ width: '100%' }}
              />
            </div>
            <div>
              <div style={{ fontSize: 12, fontWeight: 500, color: token.colorTextSecondary, marginBottom: 4, textTransform: 'uppercase', letterSpacing: '0.05em' }}>Status</div>
              <Select
                size="small"
                value={ghostStatus}
                options={profile.taskStatusOptions}
                onChange={setGhostStatus}
                style={{ width: '100%' }}
              />
            </div>
            <div>
              <div style={{ fontSize: 12, fontWeight: 500, color: token.colorTextSecondary, marginBottom: 4, textTransform: 'uppercase', letterSpacing: '0.05em' }}>Responsible</div>
              <Input
                size="small"
                placeholder="—"
                value={ghostResponsible}
                onChange={(e) => setGhostResponsible(e.target.value)}
                style={{ fontSize: 13 }}
              />
            </div>
            <div>
              <div style={{ fontSize: 12, fontWeight: 500, color: token.colorTextSecondary, marginBottom: 4, textTransform: 'uppercase', letterSpacing: '0.05em' }}>Reference</div>
              <Input
                size="small"
                placeholder="—"
                value={ghostReference}
                onChange={(e) => setGhostReference(e.target.value)}
                onPressEnter={() => { if (ghostName.trim()) void handleCreate(); }}
                style={{ fontSize: 13 }}
              />
            </div>
          </div>

          {/* Description — full width */}
          <div style={{ marginTop: 10 }}>
            <div style={{ fontSize: 12, fontWeight: 500, color: token.colorTextSecondary, marginBottom: 4, textTransform: 'uppercase', letterSpacing: '0.05em' }}>Description</div>
            <Input.TextArea
              size="small"
              placeholder="Optional — describe the task intent, scope, or acceptance criteria."
              value={ghostDescription}
              onChange={(e) => setGhostDescription(e.target.value)}
              onKeyDown={(e) => { if (e.key === 'Escape') resetGhost(); }}
              autoSize={{ minRows: 2 }}
              style={{ fontSize: 13 }}
            />
          </div>

          {/* Actions */}
          <div className="malfunction-actions" style={{ marginTop: 12, paddingTop: 12, borderTop: `1px solid ${token.colorBorderSecondary}` }}>
            <Button size="small" onClick={() => resetGhost()}>Cancel</Button>
            <Tooltip title={ghostName.trim() ? undefined : 'Enter a task name to save'}>
              <Button
                size="small"
                type="primary"
                loading={createTask.isPending}
                disabled={!ghostName.trim()}
                onMouseDown={(e) => { e.preventDefault(); void handleCreate(); }}
              >
                Save
              </Button>
            </Tooltip>
          </div>
        </div>
      ) : null}
    </div>
  );
}

// ─────────────────────────────────────────────────────────────────────────────
// RequirementsSection
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Self-contained Requirements section.
 * Calls `useRequirementsForFm` and `useDirectRequirementsForFm` internally.
 *
 * Requirements: 5.2
 */
type RequirementAction = 'create' | 'internal' | 'imported';

const requirementActionTitles = {
  create: 'Add requirement',
  internal: 'Link safety-internal requirement',
  imported: 'Link imported requirement',
};

export function RequirementsSection(props: NavigableSectionProps) {
  return (
    <div className="malfunction-section" key={props.fmNodeId}>
      <RequirementLinks
        {...props}
        title="Potentially violated requirements"
        description="Link requirements that this malfunction could violate."
      />
      <Divider style={{ marginBlock: 16 }} />
      <RequirementLinks
        {...props}
        title="Risk reduction requirements"
        description="Link requirements for preventing or detecting this malfunction, or mitigating its effects."
        role="riskReduction"
      />
    </div>
  );
}

function RequirementActions({ title, ...props }: MalfunctionSectionProps & { title: string; role: SafetyRequirementRole }) {
  const [action, setAction] = useState<RequirementAction>();
  return (
    <>
      <div className="malfunction-toolbar">
        <Button size="small" icon={<LinkOutlined />}
          disabled={!!action} onClick={() => setAction('imported')}>
          Link Imported
        </Button>
        <Dropdown trigger={['click']} disabled={!!action} destroyOnHidden menu={{
          'aria-label': title,
          items: [
            { key: 'create', label: 'Add internal requirement', onClick: () => setAction('create') },
            { key: 'internal', label: 'Link internal requirement', onClick: () => setAction('internal') },
          ],
        }}>
          <Button size="small" disabled={!!action}>Link / Add Internal <DownOutlined /></Button>
        </Dropdown>
      </div>
      {action && <RequirementForm {...props} action={action} onClose={() => setAction(undefined)} />}
    </>
  );
}

function RequirementForm({ action, onClose, role, namespace, fmNodeId, workspaceKey, triggerAutoSave }:
  MalfunctionSectionProps & { action: RequirementAction; role: SafetyRequirementRole; onClose: () => void }) {
  const { message } = App.useApp();
  const { token } = theme.useToken();
  const [reqId, setReqId] = useState('');
  const [name, setName] = useState('');
  const [asil, setAsil] = useState<string>();
  const [description, setDescription] = useState('');
  const [selectedRequirementId, setSelectedRequirementId] = useState<number>();
  // Use the same query keys as the two lists (the default role is violation).
  const listRole = role === 'riskReduction' ? role : undefined;
  const authored = useRequirementsForFm(action === 'internal' ? fmNodeId : undefined, listRole);
  const imported = useDirectRequirementsForFm(action === 'imported' ? fmNodeId : undefined, listRole);
  const catalog = useRequirements(namespace);
  const linkedIds = new Set(authored.data?.map(r => r.node_id));
  const availableRequirements = (catalog.data ?? []).filter(r => !linkedIds.has(r.node_id));
  const create = useCreateRequirement(namespace, workspaceKey, triggerAutoSave);
  const link = useLinkRequirementToFm(namespace, triggerAutoSave, role);
  const [importPending, setImportPending] = useState(false);
  const pending = create.isPending || link.isPending || importPending;
  const ready = action === 'create' ? !!reqId.trim() && !!name.trim()
    : catalog.isSuccess && authored.isSuccess && availableRequirements.some(r => r.node_id === selectedRequirementId);

  async function submit() {
    if (action === 'imported' || !ready || pending) return;
    try {
      if (action === 'create') {
        await create.mutateAsync({
          name: name.trim(),
          reqId: reqId.trim(),
          reqText: description.trim(),
          asil,
          fmNodeId,
          linkRole: role,
        });
      } else if (action === 'internal' && selectedRequirementId !== undefined) {
        await link.mutateAsync({ failureModeNodeId: fmNodeId, requirementNodeId: selectedRequirementId });
      }
      onClose();
    } catch (error) {
      message.error(error instanceof Error ? error.message : 'Could not save requirement link');
    }
  }

  return (
    <Card size="small" title={requirementActionTitles[action]}>
      <form className="malfunction-stack" aria-label={requirementActionTitles[action]}
        onKeyDown={event => {
          if (event.key === 'Escape' && !event.defaultPrevented && !pending && event.currentTarget.contains(event.target as Node)) {
            event.stopPropagation();
            onClose();
          }
        }}
        onSubmit={event => { event.preventDefault(); void submit(); }}>
        {action === 'create' && (
          <>
            <div className="malfunction-requirement-fields">
              <Input
                size="small"
                aria-label="Requirement ID"
                autoFocus
                placeholder="Req ID"
                value={reqId}
                onChange={(e) => setReqId(e.target.value)}
                style={{ fontSize: 13, fontFamily: 'monospace' }}
              />
              <Input
                size="small"
                aria-label="Requirement name"
                placeholder="Name"
                value={name}
                onChange={(e) => setName(e.target.value)}
                style={{ minWidth: 0, fontSize: 13 }}
              />
              <AsilSelect
                size="small"
                value={asil}
                onChange={(v) => setAsil(v)}
              />
            </div>
            <Input.TextArea
              size="small"
              aria-label="Requirement description"
              placeholder="Description"
              value={description}
              onChange={(e) => setDescription(e.target.value)}
              autoSize={{ minRows: 2 }}
              style={{ fontSize: 13 }}
            />
          </>
        )}
        {action === 'internal' && (
          <Select
            autoFocus
            aria-label="Safety-internal requirement"
            showSearch
            placeholder={availableRequirements.length === 0 ? 'No reusable requirements available' : 'Select a requirement…'}
            value={selectedRequirementId}
            onChange={setSelectedRequirementId}
            options={availableRequirements.map((r) => {
              const a = r.attributes ?? {};
              const reqId = String(a.req_id ?? `Requirement ${r.node_id}`);
              const name = String(a.req_name ?? a.has_name ?? '');
              const asil = String(a.req_asil ?? '');
              return {
                value: r.node_id,
                // Combined string keeps type-to-search working across all fields.
                label: [reqId, name, asil].filter(Boolean).join('  '),
                reqId,
                reqName: name,
                reqAsil: asil,
              };
            })}
            optionRender={(option) => {
              const reqId = String(option.data.reqId ?? '');
              const reqName = String(option.data.reqName ?? '');
              const reqAsil = String(option.data.reqAsil ?? '');
              return (
                <div style={{ display: 'flex', alignItems: 'center', gap: 8, width: '100%' }}>
                  <span style={{ fontFamily: 'monospace', fontSize: 12, flexShrink: 0 }}>{reqId}</span>
                  <span style={{ fontSize: 12, flex: 1, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', color: token.colorTextSecondary }}>
                    {reqName}
                  </span>
                  {reqAsil && (
                    <AsilTag asil={reqAsil} fontSize={10} style={{ flexShrink: 0 }} />
                  )}
                </div>
              );
            }}
            loading={catalog.isLoading || authored.isLoading}
            disabled={!authored.isSuccess || !catalog.isSuccess || availableRequirements.length === 0}
            style={{ width: '100%', marginBottom: 8 }}
            optionFilterProp="label"
          />
        )}
        {action === 'internal' && (catalog.isError || authored.isError) && (
          <Typography.Text type="danger">Could not load safety-internal requirements.</Typography.Text>
        )}
        {action === 'imported' && (imported.isError
          ? <Typography.Text type="danger">Could not load linked requirements.</Typography.Text>
          : imported.isSuccess
            ? <ImportedRequirementPicker fmNodeId={fmNodeId} malfunctionNamespace={namespace}
                linkedNodeIds={new Set(imported.data.map(r => r.node_id))} role={role} inline={{ onLinked: onClose, onPendingChange: setImportPending }} />
            : <Spin size="small" />)}
        <div className="malfunction-actions">
          <Button size="small" disabled={pending} onClick={onClose}>Cancel</Button>
          {action !== 'imported' && (
            <Button size="small" type="primary" htmlType="submit" disabled={!ready} loading={pending}>
              {action === 'create' ? 'Create' : 'Link'}
            </Button>
          )}
        </div>
      </form>
    </Card>
  );
}

function RequirementLinks({
  fmNodeId, namespace, workspaceKey, triggerAutoSave, onNavigateToNode, role, title, description,
}: NavigableSectionProps & { role?: SafetyRequirementRole; title: string; description: string }) {
  const { token } = theme.useToken();
  const authored = useRequirementsForFm(fmNodeId, role);
  const imported = useDirectRequirementsForFm(fmNodeId, role);
  const unlinkDirectReq = useUnlinkDirectRequirementFromFm(triggerAutoSave, role);
  const importers = useImporterCatalog();
  const requirements = authored.data ?? [];
  const directRequirements = imported.data ?? [];
  const count = requirements.length + directRequirements.length;
  const loaded = authored.isSuccess && imported.isSuccess;

  return (
    <section className="malfunction-stack" aria-label={title} style={{ gap: 8 }}>
      <header>
        <Typography.Title level={5} style={{ margin: 0 }}>
          <span aria-hidden="true" className="requirement-role-icon"
            style={{ color: role === 'riskReduction' ? token.green7 : token.orange7 }}>
            {role === 'riskReduction' ? <SafetyCertificateOutlined /> : (
              <svg viewBox="0 0 24 24" width="1em" height="1em" fill="none" stroke="currentColor"
                strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" focusable="false">
                <path d="M13.5 7.4 16 5l3 3-2.4 2.5a7.5 7.5 0 1 1-3.1-3.1Z" />
                <path d="m17.5 6.5 1-1c1.5-1.5-.5-3 1-4M21 4l1-.5" />
              </svg>
            )}
          </span>
          {title}{' '}
          {loaded && (
            <Typography.Text type="secondary" style={{ marginInlineStart: 4, fontWeight: 400, whiteSpace: 'nowrap' }}>
              {count} linked
            </Typography.Text>
          )}
        </Typography.Title>
        <Typography.Paragraph type="secondary" style={{ margin: '4px 0 0' }}>{description}</Typography.Paragraph>
      </header>
      <RequirementActions title={title} fmNodeId={fmNodeId} namespace={namespace}
        workspaceKey={workspaceKey} triggerAutoSave={triggerAutoSave} role={role ?? 'violation'} />
      {authored.isError || imported.isError ? <Typography.Text type="danger">Could not load requirements.</Typography.Text>
        : !loaded && <Spin size="small" />}
      {count > 0 && <ul className="linked-requirement-list">
        {requirements.map(requirement => (
          <li key={requirement.node_id}>
            <AuthoredRequirementRow namespace={namespace} fmNodeId={fmNodeId} requirement={requirement}
              role={role} workspaceKey={workspaceKey} triggerAutoSave={triggerAutoSave} onNavigateToNode={onNavigateToNode} />
          </li>
        ))}
        {directRequirements.map(requirement => {
          const a = requirement.attributes ?? {};
          const identifier = String(a.id ?? a.elementId ?? a.req_id ?? '');
          const name = String(a.title ?? a.name ?? a.has_name ?? '').trim() || identifier || `Requirement ${requirement.node_id}`;
          const level = [a.safety_level, a.asil, a.Asil, a.ASIL, a.req_asil]
            .map(value => String(value ?? '').trim()).find(Boolean) ?? '';
          const asil = level.replace(/^ASIL\s+/i, '').toUpperCase();
          const isAsil = parseAsilLevel(asil) >= 0;
          return <li key={requirement.node_id}>
            <LinkedRequirementRow name={name} identifier={identifier} namespace={requirement.namespace}
              source={importedSourceBadge(requirement.metamodel, requirement.namespace, importers).text}
              description={String(a.content ?? a.description ?? a.req_text ?? '').trim()}
              asil={isAsil ? asil : ''} otherSafetyLevel={isAsil ? undefined : level}
              status={String(a.status ?? a.Status ?? '')} typeName={String(a.type_name ?? a.typeName ?? a.Type_Name ?? '')}
              role={role} unlinkPending={unlinkDirectReq.isPending}
              onNavigate={onNavigateToNode && (() => onNavigateToNode(requirement.node_id, requirement.namespace, requirement.concept))}
              onUnlink={() => unlinkDirectReq.mutate({ failureModeNodeId: fmNodeId, requirementNodeId: requirement.node_id })} />
          </li>;
        })}
      </ul>}
    </section>
  );
}

// ─────────────────────────────────────────────────────────────────────────────
// ReviewSection
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Self-contained Review section.
 * Calls `useReviewItems(fmNodeId)` internally.
 *
 * Requirements: 5.3
 */
export function ReviewSection({ fmNodeId, namespace, workspaceKey, triggerAutoSave, onNavigateToNode }: NavigableSectionProps) {
  const { message } = App.useApp();
  const profile = useSafetyProfileMetadata();
  const reviewItemsQuery = useReviewItems(fmNodeId);
  const reviewItems = reviewItemsQuery.data ?? [];
  const loading = reviewItemsQuery.isLoading;

  const createReviewItem = useCreateReviewItem(namespace, workspaceKey, triggerAutoSave);
  const [createdReviewId, setCreatedReviewId] = useState<number>();
  const [instructionsOpen, setInstructionsOpen] = useState(false);

  const v = (verdict: string) => (r: ReviewItemData) => r.attributes?.reviewer_verdict === verdict;
  const s = (status: string) => (r: ReviewItemData) =>
    (r.attributes?.author_status ?? profile.authorStatusDefault) === status;
  const verdictTags = profile.verdicts.flatMap((verdict) => {
    if (!verdict.showAuthorStatusBreakdown) {
      return [{
        count: reviewItems.filter(v(verdict.value)).length,
        label: verdict.label,
        color: verdict.tag ?? verdict.color ?? 'default',
      }];
    }
    return profile.authorStatuses.map((status) => ({
      count: reviewItems.filter((item) => v(verdict.value)(item) && s(status.value)(item)).length,
      label: `${verdict.label} · Response ${status.label}`,
      color: status.tag ?? status.color ?? 'default',
    }));
  });
  const statTags: { count: number; label: string; color: string }[] = [
    { count: reviewItems.filter(r => !r.attributes?.reviewer_verdict).length, label: 'Awaiting verdict', color: 'default' },
    ...verdictTags,
  ].filter(st => st.count > 0);

  const handleCreate = async () => {
    try {
      const created = await createReviewItem.mutateAsync({ reviewerComment: '', reviewedElementId: fmNodeId });
      setCreatedReviewId(created.node_id);
    } catch (err: unknown) {
      message.error(String((err as Error)?.message ?? 'Failed to create review item'));
    }
  };

  if (loading) {
    return <div style={{ padding: 12, textAlign: 'center' }}><Spin size="small" /></div>;
  }

  return (
    <div className="malfunction-section malfunction-stack">
      {/* ── Toolbar: status summary on the left, add action on the right
          (matches SafetyTaskSection / RequirementsSection). ─────────────── */}
      <div className="malfunction-toolbar">
        {reviewItems.length > 1 && statTags.map(st => (
          <Tag key={st.label} color={st.color} style={{ margin: 0 }}>{st.count} {st.label}</Tag>
        ))}
        <div style={{ flex: 1 }} />
        <Button
          size="small"
          type="dashed"
          icon={<PlusOutlined />}
          onClick={() => { void handleCreate(); }}
          loading={createReviewItem.isPending}
          style={{ fontSize: 12 }}
        >
          Add review
        </Button>
        <Button
          size="small"
          icon={<FileTextOutlined />}
          onClick={() => setInstructionsOpen(true)}
        >
          Review instructions
        </Button>
      </div>

      {reviewItems.map((reviewItem) => (
        <Card key={reviewItem.node_id} size="small" styles={{ body: { padding: 14 } }}>
          <ReviewItemEditorCard
            newlyCreated={reviewItem.node_id === createdReviewId}
            namespace={namespace}
            reviewedElementId={fmNodeId}
            reviewItem={reviewItem}
            onNavigateToNode={onNavigateToNode}
            workspaceKey={workspaceKey}
            triggerAutoSave={triggerAutoSave}
          />
        </Card>
      ))}
      <ReviewInstructionsModal open={instructionsOpen} onClose={() => setInstructionsOpen(false)} />
    </div>
  );
}

// ─────────────────────────────────────────────────────────────────────────────
// TaskListRow — compact read/edit row matching the mockup design
// ─────────────────────────────────────────────────────────────────────────────

const taskStatusDotColors: Record<string, string> = {
  Done: 'var(--ant-color-success)',
  finished: 'var(--ant-color-success)',
  Confirmed: 'var(--ant-color-success)',
  'In Progress': 'var(--ant-color-info)',
  started: 'var(--ant-color-info)',
  'In Review': 'var(--ant-purple)',
  'see Ticket': 'var(--ant-color-warning)',
};

function TaskListRow({
  namespace,
  fmNodeId,
  task,
  workspaceKey,
  triggerAutoSave,
  onNavigate,
}: {
  namespace: string;
  fmNodeId: number;
  task: ConceptInstanceData;
  workspaceKey?: string | null;
  triggerAutoSave?: () => void;
  onNavigate?: () => void;
}) {
  const { token } = theme.useToken();
  const { message } = App.useApp();
  const updateTask = useUpdateSafetyTask(namespace, workspaceKey ?? null, triggerAutoSave);
  const deleteTask = useDeleteSafetyTask(namespace, workspaceKey ?? null, triggerAutoSave);
  const unlinkTask = useUnlinkSafetyTaskFromFm(namespace, triggerAutoSave);
  const profile = useSafetyProfileMetadata();
  const [editing, setEditing] = useState(false);

  // ── Derived display values ────────────────────────────────────────────────
  const taskName = String(task.attributes?.has_name ?? '');
  const taskType = String(task.attributes?.task_type ?? profile.taskDefaults.type);
  const taskStatus = String(task.attributes?.task_status ?? profile.taskDefaults.status);
  const taskResponsible = String(task.attributes?.task_responsible ?? '');

  // ── Edit state ────────────────────────────────────────────────────────────
  const [editName, setEditName] = useState(taskName);
  const [editType, setEditType] = useState(taskType);
  const [editStatus, setEditStatus] = useState(taskStatus);
  const [editResponsible, setEditResponsible] = useState(taskResponsible);
  const [editDescription, setEditDescription] = useState(String(task.attributes?.task_description ?? ''));
  const [editReference, setEditReference] = useState(String(task.attributes?.task_reference ?? ''));
  const [saving, setSaving] = useState(false);

  // Reset the draft on edit/cancel as well as when persisted task data refreshes.
  useEffect(() => {
    setEditName(String(task.attributes?.has_name ?? ''));
    setEditType(String(task.attributes?.task_type ?? profile.taskDefaults.type));
    setEditStatus(String(task.attributes?.task_status ?? profile.taskDefaults.status));
    setEditResponsible(String(task.attributes?.task_responsible ?? ''));
    setEditDescription(String(task.attributes?.task_description ?? ''));
    setEditReference(String(task.attributes?.task_reference ?? ''));
  }, [task, profile.taskDefaults, editing]);

  const handleSave = async () => {
    setSaving(true);
    try {
      await updateTask.mutateAsync({
        nodeId: task.node_id,
        fmNodeId,
        updates: {
          has_name: editName.trim(),
          task_type: editType,
          task_status: editStatus,
          task_responsible: editResponsible.trim(),
          task_description: editDescription.trim(),
          task_reference: editReference.trim(),
        },
      });
      setEditing(false);
    } catch (err: unknown) {
      message.error(String((err as Error)?.message ?? 'Failed to update task'));
    } finally {
      setSaving(false);
    }
  };

  const taskDescription = String(task.attributes?.task_description ?? '');
  const taskReference = String(task.attributes?.task_reference ?? '');
  if (!editing) {
    const fields = [
      { label: 'Status', value: taskStatus },
      { label: 'Type', value: taskType },
      { label: 'Owner', value: taskResponsible },
      { label: 'Reference', value: taskReference },
    ].filter(field => field.value);

    return (
      <div className="task-list-row">
        <div className="malfunction-task-content">
          <Typography.Text strong className="malfunction-task-name">
            {taskName || 'Unnamed'}
          </Typography.Text>
          {taskDescription && taskDescription.trim() !== taskName.trim() && (
            <p className="malfunction-task-description">{taskDescription}</p>
          )}
          {fields.length > 0 && (
            <dl className="malfunction-task-meta">
              {fields.map(({ label, value }) => (
                <div key={label}>
                  <dt>{label}</dt>
                  <dd>
                    {label === 'Status' && (
                      <span aria-hidden="true" className="malfunction-task-status-dot"
                        style={{ backgroundColor: taskStatusDotColors[value] ?? token.colorTextSecondary }} />
                    )}
                    {value}
                  </dd>
                </div>
              ))}
            </dl>
          )}
        </div>
        <div className="malfunction-task-actions">
          <Button type="text" size="small" aria-label="Edit task" icon={<EditOutlined />} onClick={() => setEditing(true)}>
            Edit
          </Button>
          <Button
            type="text"
            size="small"
            onClick={() => unlinkTask.mutate({ failureModeNodeId: fmNodeId, safetyTaskNodeId: task.node_id })}
            loading={unlinkTask.isPending}
          >
            Unlink
          </Button>
          <DeleteWithPreview nodeId={task.node_id} requirePreview
            onConfirm={() => deleteTask.mutateAsync({ nodeId: task.node_id, fmNodeId })}>
            {openPreview => (
              <Dropdown trigger={['click']} menu={{ items: [
                ...(onNavigate ? [{ key: 'navigate', label: 'Show in Tree', onClick: onNavigate }] : []),
                { key: 'delete', label: 'Delete task…', danger: true, onClick: openPreview },
              ] }}>
                <Button type="text" size="small" aria-label={`Actions for ${taskName || 'Unnamed'}`} icon={<MoreOutlined />} />
              </Dropdown>
            )}
          </DeleteWithPreview>
        </div>
      </div>
    );
  }

  // ── Expanded (edit) view ───────────────────────────────────────────────────
  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 0 }}>
      {/* ── Name field — full-width title input (required — the Save button
          stays disabled until this has text). ─── */}
      <div style={{ fontSize: 12, fontWeight: 500, color: token.colorTextSecondary, marginBottom: 4, textTransform: 'uppercase', letterSpacing: '0.05em' }}>
        Task name <span style={{ color: token.colorError }}>*</span>
      </div>
      <Input.TextArea
        value={editName}
        onChange={(e) => setEditName(e.target.value)}
        placeholder="Task name"
        autoSize={{ minRows: 1 }}
        style={{ fontSize: 13, fontWeight: 600, resize: 'none', border: 'none', borderBottom: `1px solid ${token.colorBorderSecondary}`, borderRadius: 0, padding: '0 0 8px 0', boxShadow: 'none', background: 'transparent' }}
        autoFocus
      />

      {/* ── Metadata grid ─────────────────────────────────────────────── */}
      <div className="malfunction-fields" style={{ paddingTop: 12 }}>
        <div>
          <div style={{ fontSize: 12, fontWeight: 500, color: token.colorTextSecondary, marginBottom: 4, textTransform: 'uppercase', letterSpacing: '0.05em' }}>Type</div>
          <Select
            size="small"
            value={editType}
            options={profile.taskTypeOptions}
            onChange={setEditType}
            style={{ width: '100%' }}
          />
        </div>
        <div>
          <div style={{ fontSize: 12, fontWeight: 500, color: token.colorTextSecondary, marginBottom: 4, textTransform: 'uppercase', letterSpacing: '0.05em' }}>Status</div>
          <Select
            size="small"
            value={editStatus}
            options={profile.taskStatusOptions}
            onChange={setEditStatus}
            style={{ width: '100%' }}
          />
        </div>
        <div>
          <div style={{ fontSize: 12, fontWeight: 500, color: token.colorTextSecondary, marginBottom: 4, textTransform: 'uppercase', letterSpacing: '0.05em' }}>Responsible</div>
          <Input
            size="small"
            value={editResponsible}
            onChange={(e) => setEditResponsible(e.target.value)}
            placeholder="—"
            style={{ fontSize: 13 }}
          />
        </div>
        <div>
          <div style={{ fontSize: 12, fontWeight: 500, color: token.colorTextSecondary, marginBottom: 4, textTransform: 'uppercase', letterSpacing: '0.05em' }}>Reference</div>
          <Input
            size="small"
            value={editReference}
            onChange={(e) => setEditReference(e.target.value)}
            placeholder="—"
            style={{ fontSize: 13 }}
          />
        </div>
      </div>

      {/* ── Description — full width below grid ───────────────────────── */}
      <div style={{ marginTop: 10 }}>
        <div style={{ fontSize: 12, fontWeight: 500, color: token.colorTextSecondary, marginBottom: 4, textTransform: 'uppercase', letterSpacing: '0.05em' }}>Description</div>
        <Input.TextArea
          size="small"
          value={editDescription}
          onChange={(e) => setEditDescription(e.target.value)}
          placeholder="Optional — describe the task intent, scope, or acceptance criteria."
          autoSize={{ minRows: 2 }}
          style={{ fontSize: 13 }}
        />
      </div>

      {/* ── Actions ───────────────────────────────────────────────────── */}
      <div className="malfunction-actions" style={{ marginTop: 12, paddingTop: 12, borderTop: `1px solid ${token.colorBorderSecondary}` }}>
        <Button size="small" onClick={() => setEditing(false)}>Cancel</Button>
        <Tooltip title={editName.trim() ? undefined : 'Enter a task name to save'}>
          <Button size="small" type="primary" loading={saving} disabled={!editName.trim()} onClick={() => void handleSave()}>Save</Button>
        </Tooltip>
      </div>
    </div>
  );
}

function TaskEditorCard({
  namespace,
  fmNodeId,
  task,
  workspaceKey,
  triggerAutoSave,
}: {
  namespace: string;
  fmNodeId: number;
  task: ConceptInstanceData;
  workspaceKey?: string | null;
  triggerAutoSave?: () => void;
}) {
  const { message } = App.useApp();
  const updateTask = useUpdateSafetyTask(namespace, workspaceKey ?? null, triggerAutoSave);
  const unlinkTask = useUnlinkSafetyTaskFromFm(namespace, triggerAutoSave);
  const profile = useSafetyProfileMetadata();
  const [name, setName] = useState(String(task.attributes?.has_name ?? ''));
  const [description, setDescription] = useState(String(task.attributes?.task_description ?? ''));
  const [status, setStatus] = useState(String(task.attributes?.task_status ?? ''));
  const [type, setType] = useState(String(task.attributes?.task_type ?? ''));
  const { isSaved, markSaved } = useSavedFeedback();

  useEffect(() => {
    setName(String(task.attributes?.has_name ?? ''));
    setDescription(String(task.attributes?.task_description ?? ''));
    setStatus(String(task.attributes?.task_status ?? profile.taskDefaults.status));
    setType(String(task.attributes?.task_type ?? profile.taskDefaults.type));
  }, [task, profile.taskDefaults]);

  const saveField = async (updates: Record<string, string>) => {
    try {
      await updateTask.mutateAsync({ nodeId: task.node_id, updates });
      markSaved();
    } catch (err: unknown) {
      message.error(String((err as Error)?.message ?? 'Failed to update safety task'));
    }
  };

  return (
    <Space direction="vertical" size={8} style={{ width: '100%' }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
        <Input
          size="small"
          value={name}
          onChange={(e) => setName(e.target.value)}
          placeholder="Task name"
          style={{ flex: 1 }}
          onBlur={() => { if (name.trim()) saveField({ has_name: name.trim() }); }}
          onPressEnter={() => { if (name.trim()) saveField({ has_name: name.trim() }); }}
        />
        <SavedBadge visible={isSaved} />
        <Button
          size="small"
          type="text"
          danger
          onClick={() => unlinkTask.mutate({ failureModeNodeId: fmNodeId, safetyTaskNodeId: task.node_id })}
        >
          Unlink
        </Button>
      </div>
      <Input.TextArea
        size="small"
        autoSize={{ minRows: 2 }}
        value={description}
        onChange={(e) => setDescription(e.target.value)}
        onBlur={() => saveField({ task_description: description.trim() })}
        placeholder="Task description"
        style={{ fontSize: 12 }}
      />
      <div style={{ display: 'flex', gap: 8 }}>
        <Select
          size="small"
          value={status}
          options={profile.taskStatusOptions}
          onChange={(v) => { setStatus(v); saveField({ task_status: v }); }}
          style={{ flex: 1 }}
        />
        <Select
          size="small"
          value={type}
          options={profile.taskTypeOptions}
          onChange={(v) => { setType(v); saveField({ task_type: v }); }}
          style={{ flex: 1 }}
        />
      </div>
    </Space>
  );
}

function AuthoredRequirementRow({
  namespace,
  fmNodeId,
  requirement,
  role,
  workspaceKey,
  triggerAutoSave,
  onNavigateToNode,
}: {
  namespace: string;
  fmNodeId: number;
  requirement: ConceptInstanceData;
  role?: SafetyRequirementRole;
  workspaceKey?: string | null;
  triggerAutoSave?: () => void;
  onNavigateToNode?: (nodeId: number, namespace: string, concept: string) => void;
}) {
  const { token } = theme.useToken();
  const { message } = App.useApp();
  const updateRequirement = useUpdateRequirement(namespace, workspaceKey ?? null, triggerAutoSave);
  const unlinkRequirement = useUnlinkRequirementFromFm(namespace, triggerAutoSave, role);
  const deleteRequirement = useDeleteRequirement(namespace, workspaceKey ?? null, triggerAutoSave);
  const [reqId, setReqId] = useState(String(requirement.attributes?.req_id ?? ''));
  const [reqName, setReqName] = useState(String(requirement.attributes?.req_name ?? requirement.attributes?.has_name ?? ''));
  const [asil, setAsil] = useState<string | undefined>(String(requirement.attributes?.req_asil ?? '') || undefined);
  const [reqText, setReqText] = useState(String(requirement.attributes?.req_text ?? ''));
  const [editing, setEditing] = useState(false);
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    setReqId(String(requirement.attributes?.req_id ?? ''));
    setReqName(String(requirement.attributes?.req_name ?? requirement.attributes?.has_name ?? ''));
    setAsil(String(requirement.attributes?.req_asil ?? '') || undefined);
    setReqText(String(requirement.attributes?.req_text ?? ''));
  }, [requirement, editing]);

  const handleSave = async () => {
    if (!reqId.trim() || !reqName.trim()) return;
    setSaving(true);
    try {
      await updateRequirement.mutateAsync({
        nodeId: requirement.node_id,
        fmNodeId,
        updates: {
          req_id: reqId.trim(),
          req_name: reqName.trim(),
          ...((asil ?? '') !== String(requirement.attributes.req_asil ?? '') && { req_asil: asil ?? '' }),
          req_text: reqText.trim(),
        },
      });
      setEditing(false);
    } catch (err: unknown) {
      message.error(String((err as Error)?.message ?? 'Failed to update requirement'));
    } finally {
      setSaving(false);
    }
  };

  const displayId = String(requirement.attributes?.req_id ?? '');
  const displayName = String(requirement.attributes?.req_name ?? requirement.attributes?.has_name ?? '');
  const displayAsil = String(requirement.attributes?.req_asil ?? '');
  const displayText = String(requirement.attributes?.req_text ?? '');

  if (!editing) {
    return (
      <DeleteWithPreview nodeId={requirement.node_id} onConfirm={() => deleteRequirement.mutateAsync(requirement.node_id)}>
        {openPreview => <LinkedRequirementRow name={displayName || displayId || 'Unnamed requirement'} identifier={displayId}
          source="Safety-internal" namespace={requirement.namespace} asil={displayAsil} description={displayText}
          role={role} unlinkPending={unlinkRequirement.isPending}
          onNavigate={onNavigateToNode && (() => onNavigateToNode(requirement.node_id, requirement.namespace, requirement.concept))}
          onEdit={() => setEditing(true)} onDelete={openPreview}
          onUnlink={() => unlinkRequirement.mutate({ failureModeNodeId: fmNodeId, requirementNodeId: requirement.node_id })} />}
      </DeleteWithPreview>
    );
  }

  // ── Expanded (edit) view — mirrors the create form ─────────────────────────
  return (
    <div className="linked-requirement-edit">
      <div className="malfunction-requirement-fields">
        <Input
          size="small"
          value={reqId}
          onChange={(e) => setReqId(e.target.value)}
          onKeyDown={(e) => { if (e.key === 'Escape') setEditing(false); }}
          aria-label="Requirement ID"
          placeholder="Req ID"
          style={{ fontSize: 13, fontFamily: 'monospace' }}
          autoFocus
        />
        <Input
          size="small"
          value={reqName}
          onChange={(e) => setReqName(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter') { void handleSave(); }
            if (e.key === 'Escape') setEditing(false);
          }}
          aria-label="Requirement name"
          placeholder="Name"
          style={{ minWidth: 0, fontSize: 13 }}
        />
        <AsilSelect
          size="small"
          value={asil}
          onChange={(v) => setAsil(v)}
        />
      </div>
      <Input.TextArea
        size="small"
        autoSize={{ minRows: 2 }}
        value={reqText}
        onChange={(e) => setReqText(e.target.value)}
        onKeyDown={(e) => { if (e.key === 'Escape') setEditing(false); }}
        aria-label="Requirement description"
        placeholder="Description"
        style={{ fontSize: 13 }}
      />
      <div className="malfunction-actions" style={{ marginTop: 4, paddingTop: 12, borderTop: `1px solid ${token.colorBorderSecondary}` }}>
        <Button size="small" onClick={() => setEditing(false)}>Cancel</Button>
        <Button size="small" type="primary" loading={saving} disabled={!reqId.trim() || !reqName.trim()} onClick={() => void handleSave()}>Save</Button>
      </div>
    </div>
  );
}

type ReviewRole = 'reviewer' | 'author';

function ReviewRoleIcon({ role }: { role: ReviewRole }) {
  return (
    <svg className="review-role-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor"
      strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" focusable="false">
      <circle cx="9" cy="7" r="3.5" />
      <path d="M2.5 20v-1.5a6.5 6.5 0 0 1 10.6-5" />
      {role === 'reviewer'
        ? <path d="m14 17 2.5 2.5L22 14" />
        : <path d="m14 17.5 5.8-5.8 2.2 2.2-5.8 5.8-3 .8.8-3Zm4.4-4.4 2.2 2.2" />}
    </svg>
  );
}

function ReviewState({ label, value, color }: { label: string; value: string; color?: string }) {
  return (
    <span className="review-state">
      <span className="review-state-label">{label}</span>
      <span className="review-state-value">
        <span className="review-option-dot" style={{ background: color }} aria-hidden="true" />{value}
      </span>
    </span>
  );
}

function ReviewEntryForm({ role, value, comment, options, onSave, onClose }: {
  role: ReviewRole;
  value: string;
  comment: string;
  options: ProfileReviewOption[];
  onSave: (updates: Record<string, string>) => Promise<boolean>;
  onClose: () => void;
}) {
  const { token } = theme.useToken();
  const [draftValue, setDraftValue] = useState<string>();
  const [draftComment, setDraftComment] = useState<string>();
  const [saving, setSaving] = useState(false);
  const isReviewer = role === 'reviewer';
  const updates: Record<string, string> = {};
  if (draftValue !== undefined && draftValue !== value) {
    updates[isReviewer ? 'reviewer_verdict' : 'author_status'] = draftValue;
  }
  if (draftComment !== undefined && draftComment !== comment) {
    updates[isReviewer ? 'reviewer_comment' : 'author_comment'] = draftComment;
  }
  const hasChanges = Object.keys(updates).length > 0;

  return (
    <form className="malfunction-review-form" aria-label={isReviewer ? 'Reviewer finding' : 'Author response'}
      onSubmit={async event => {
        event.preventDefault();
        if (!hasChanges || saving) return;
        setSaving(true);
        if (await onSave(updates)) onClose();
        else setSaving(false);
      }}>
      <div className="malfunction-verdict review-choice">
        <span className="review-state-label">{isReviewer ? 'Verdict' : 'Response status'}</span>
        <ConfigProvider theme={{ token: { motion: false } }}>
          <Segmented aria-label={isReviewer ? 'Reviewer verdict' : 'Author status'}
            value={draftValue ?? value} disabled={saving} onChange={v => setDraftValue(String(v))}
            options={options.map(option => ({
              value: option.value,
              label: <><span aria-hidden="true" className="review-option-dot"
                style={{ background: option.color ?? token.colorTextTertiary }} />{option.label}</>,
            }))} />
        </ConfigProvider>
      </div>
      <Input.TextArea autoFocus autoSize={{ minRows: 2 }} disabled={saving} value={draftComment ?? comment}
        aria-label={isReviewer ? 'Reviewer comment' : 'Author comment'}
        placeholder={isReviewer ? 'Reviewer finding or acceptance statement' : 'Author response or rejection rationale'}
        onChange={event => setDraftComment(event.target.value)} />
      <div className="malfunction-actions">
        <Button size="small" disabled={saving} onClick={onClose}>Cancel</Button>
        <Button size="small" type="primary" htmlType="submit" loading={saving} disabled={!hasChanges}>
          {isReviewer ? 'Save review' : 'Save response'}
        </Button>
      </div>
    </form>
  );
}

export function ReviewItemEditorCard({
  namespace,
  reviewedElementId,
  reviewItem,
  newlyCreated,
  onNavigateToNode,
  workspaceKey,
  triggerAutoSave,
}: {
  namespace: string;
  reviewedElementId: number;
  reviewItem: ReviewItemData;
  newlyCreated: boolean;
  onNavigateToNode?: TreeNodeNavigator;
  workspaceKey?: string | null;
  triggerAutoSave?: () => void;
}) {
  const { message } = App.useApp();
  const updateReviewItem = useUpdateReviewItem(namespace, workspaceKey ?? null, triggerAutoSave);
  const deleteReviewItem = useDeleteReviewItem(namespace, workspaceKey ?? null, triggerAutoSave);
  const profile = useSafetyProfileMetadata();
  const resolutionStatus = profile.authorStatuses.find((option) => option.isResolution)?.value ?? '';
  const storedVerdict = String(reviewItem.attributes?.reviewer_verdict ?? '');
  const storedFinding = String(reviewItem.attributes?.reviewer_comment ?? '');
  const authorComment = String(reviewItem.attributes?.author_comment ?? '');
  const authorStatus = String(reviewItem.attributes?.author_status || profile.authorStatusDefault);
  const hasResponse = Boolean(authorComment.trim() || (authorStatus && authorStatus !== profile.authorStatusDefault));
  const [editing, setEditing] = useState<ReviewRole | null>(null);
  useEffect(() => {
    if (newlyCreated) setEditing('reviewer');
  }, [newlyCreated]);
  const { isSaved, markSaved } = useSavedFeedback();

  const saveField = useCallback(async (updates: Record<string, string>) => {
    try {
      await updateReviewItem.mutateAsync({ nodeId: reviewItem.node_id, reviewedElementId, updates });
      markSaved();
      return true;
    } catch (err: unknown) {
      message.error(String((err as Error)?.message ?? 'Failed to update review item'));
      return false;
    }
  }, [updateReviewItem, reviewItem.node_id, reviewedElementId, markSaved, message]);

  const reviewerHasVerdict = Boolean(storedVerdict.trim());
  const isResolved = resolutionStatus.length > 0 && authorStatus === resolutionStatus;
  const verdict = profile.verdicts.find(option => option.value === storedVerdict);
  const responseStatus = profile.authorStatuses.find(option => option.value === authorStatus);

  return (
    <DeleteWithPreview nodeId={reviewItem.node_id} onConfirm={() => deleteReviewItem.mutateAsync({ nodeId: reviewItem.node_id, reviewedElementId })}>
      {(openDeletePreview) => {
        const moreMenuItems = [
          onNavigateToNode ? {
            key: 'navigate',
            label: 'Show in Tree',
            onClick: () => onNavigateToNode(reviewItem.node_id, reviewItem.namespace, reviewItem.concept),
          } : null,
          reviewerHasVerdict && resolutionStatus && !isResolved ? {
            key: 'resolve',
            disabled: editing !== null,
            label: 'Resolve',
            icon: <CheckOutlined />,
            onClick: () => {
              void saveField({ author_status: resolutionStatus });
            },
          } : null,
          isResolved ? {
            key: 'reopen',
            disabled: editing !== null,
            label: 'Reopen',
            onClick: () => {
              void saveField({ author_status: profile.authorStatusDefault });
            },
          } : null,
          { type: 'divider' as const },
          {
            key: 'delete',
            label: 'Delete',
            danger: true,
            icon: <DeleteOutlined />,
            onClick: openDeletePreview,
          },
        ].filter(Boolean);

        return (
          <div className="review-thread">
            <section className="review-entry" aria-label="Reviewer finding">
              <ReviewRoleIcon role="reviewer" />
              <div className="review-entry-heading">
                <strong>Reviewer</strong>
                {editing !== 'reviewer' && <ReviewState label="Verdict" color={verdict?.color}
                  value={verdict?.label || storedVerdict || 'Awaiting verdict'} />}
                {reviewItem.suspect && <Tag color="warning">Suspect</Tag>}
              </div>
              <div className="review-entry-actions">
                {!editing && <Button size="small" type="text" icon={<EditOutlined />}
                  onClick={() => setEditing('reviewer')}>Edit review</Button>}
                <Dropdown menu={{ items: moreMenuItems as import('antd').MenuProps['items'] }} trigger={['click']}>
                  <Button size="small" type="text" aria-label="Review actions" icon={<MoreOutlined />} />
                </Dropdown>
              </div>
              {editing === 'reviewer' ? (
                <ReviewEntryForm role="reviewer" value={storedVerdict} comment={storedFinding}
                  options={profile.verdicts} onSave={saveField} onClose={() => setEditing(null)} />
              ) : storedFinding && <p className="review-entry-text">{storedFinding}</p>}
            </section>
            {(hasResponse || editing === 'author' || (reviewerHasVerdict && editing !== 'reviewer')) && (
              <section className="review-entry malfunction-review-reply" aria-label="Author response">
                <ReviewRoleIcon role="author" />
                <div className="review-entry-heading">
                  <strong>Author</strong>
                  {editing !== 'author' && <ReviewState label="Response status" color={responseStatus?.color}
                    value={responseStatus?.label || authorStatus || 'No status'} />}
                </div>
                {!editing && (
                  <div className="review-entry-actions">
                    <Button size="small" type={hasResponse ? 'text' : 'default'}
                      icon={hasResponse ? <EditOutlined /> : <CommentOutlined />} onClick={() => setEditing('author')}>
                      {hasResponse ? 'Edit response' : 'Reply as author'}
                    </Button>
                  </div>
                )}
                {editing === 'author' ? (
                  <ReviewEntryForm role="author" value={authorStatus} comment={authorComment}
                    options={profile.authorStatuses} onSave={saveField} onClose={() => setEditing(null)} />
                ) : authorComment && <p className="review-entry-text">{authorComment}</p>}
              </section>
            )}

            {isSaved && (
              <div style={{ marginTop: 8 }}>
                <SavedBadge visible={isSaved} />
              </div>
            )}
          </div>
        );
      }}
    </DeleteWithPreview>
  );
}
