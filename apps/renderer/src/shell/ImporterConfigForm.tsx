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
 * ImporterConfigForm — the configuration form generated from an importer's
 * property schema (importer plug-in plan WP2, proposal §4).
 *
 * The importer declares typed properties in its package data; this component
 * renders them. It replaces the hand-written per-source-type sections of the
 * configuration modal, so the renderer no longer knows any importer's fields.
 *
 * Fields are named by property key under `properties` (`['properties',
 * 'project_dir']`; a `multiEnum` is one switch per option under its key),
 * matching `ImportConfigView.properties` and `SaveImportConfigParams` (WP4).
 * The callbacks receive the property key.
 */

import { Alert, Form, Input, InputNumber, Select, Switch, Tooltip, Typography, theme } from 'antd';
import { FolderOpenOutlined } from '@ant-design/icons';
import type { CSSProperties, ReactNode } from 'react';
import {
  orderedProperties,
  propertyValuesForValidation,
  validateImporterProperties,
  evaluatePropertyCondition,
} from '@riacore/app-contracts';
import type { ImporterPropertyDef, ImporterPropertySchema } from '@riacore/app-contracts';

const { Text } = Typography;
const { useToken } = theme;

export interface ImporterConfigFormProps {
  schema: ImporterPropertySchema;
  /** Current form values; `values.properties` drives `visibleWhen` and constraints. */
  values: { properties?: Record<string, unknown> } & Record<string, unknown>;
  formDisabled: boolean;
  renderSection: (title: string, description?: ReactNode) => ReactNode;
  pathFieldLabel: (text: string) => ReactNode;
  normalizePathValue: (field: string) => (e: React.ChangeEvent<HTMLInputElement>) => string;
  pathConversionNotice: (field: string) => ReactNode;
  onBrowseDirectory: (field: string) => void;
}

const linesFromEvent = (e: React.ChangeEvent<HTMLTextAreaElement>) => e.target.value.split('\n').filter(Boolean);
const linesToProps = (v: string[]) => ({ value: Array.isArray(v) ? v.join('\n') : '' });

export function ImporterConfigForm({
  schema,
  values,
  formDisabled,
  renderSection,
  pathFieldLabel,
  normalizePathValue,
  pathConversionNotice,
  onBrowseDirectory,
}: ImporterConfigFormProps) {
  const { token } = useToken();
  const propertyValues = propertyValuesForValidation(schema, values.properties);
  const validation = validateImporterProperties(schema, propertyValues);
  const constraintMessages = validation.errors.filter((e) => e.kind === 'constraint').map((e) => e.message);

  const codeFontStyle: CSSProperties = { fontFamily: token.fontFamilyCode };
  const fieldGroupStyle: CSSProperties = { display: 'grid', gap: 10 };
  const categoryGridStyle: CSSProperties = {
    display: 'grid',
    gridTemplateColumns: 'repeat(auto-fit, minmax(220px, 1fr))',
    gap: '0 18px',
  };
  const categoryRowStyle: CSSProperties = {
    minHeight: 30,
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 12,
    padding: '4px 0',
    borderBottom: `1px solid ${token.colorBorderSecondary}`,
  };
  const browseIconStyle: CSSProperties = {
    color: token.colorTextSecondary,
    cursor: formDisabled ? 'not-allowed' : 'pointer',
    fontSize: 15,
  };

  const extraText = (p: ImporterPropertyDef, field: string): ReactNode => {
    const notice = p.type === 'path' ? pathConversionNotice(field) : null;
    if (!p.description && !notice) return undefined;
    return (
      <>
        {p.description && <Text style={{ fontSize: 11, color: token.colorTextTertiary }}>{p.description}</Text>}
        {p.description && notice && <br />}
        {notice}
      </>
    );
  };

  const rulesFor = (p: ImporterPropertyDef) =>
    p.required ? [{ required: true, message: p.requiredMessage ?? `${p.label} is required` }] : undefined;

  const renderProperty = (p: ImporterPropertyDef): ReactNode => {
    // `field` (the property key) identifies the property to the callbacks;
    // `name` is its form path.
    const field = p.key;
    const name = ['properties', p.key];
    switch (p.type) {
      case 'path':
        return (
          <Form.Item
            key={p.key}
            label={pathFieldLabel(p.label)}
            name={name}
            getValueFromEvent={normalizePathValue(field)}
            rules={rulesFor(p)}
            extra={extraText(p, field)}
          >
            <Input
              placeholder={p.placeholder}
              styles={{ input: codeFontStyle }}
              addonAfter={p.kind === 'directory' ? (
                <Tooltip title="Browse for folder">
                  <FolderOpenOutlined style={browseIconStyle} onClick={() => onBrowseDirectory(field)} />
                </Tooltip>
              ) : undefined}
            />
          </Form.Item>
        );
      case 'globList':
        return (
          <Form.Item key={p.key} label={p.label} name={name} rules={rulesFor(p)} extra={extraText(p, field)}
            getValueFromEvent={linesFromEvent} getValueProps={linesToProps}>
            <Input.TextArea rows={2} placeholder={p.placeholder} styles={{ textarea: codeFontStyle }} />
          </Form.Item>
        );
      case 'multiEnum': {
        const described = (p.options ?? []).some((o) => o.description);
        return (
          <Form.Item key={p.key} name={name} noStyle>
            <div style={described ? { display: 'grid', gap: 8 } : categoryGridStyle}>
              {(p.options ?? []).map((o) => (
                <div key={o.value} style={described
                  ? { display: 'flex', alignItems: 'flex-start', justifyContent: 'space-between', gap: 12 }
                  : categoryRowStyle}>
                  <div style={{ minWidth: 0 }}>
                    <Text style={{ fontSize: 12, display: described ? 'block' : undefined }}>{o.label}</Text>
                    {o.description && <Text style={{ fontSize: 11, color: token.colorTextTertiary }}>{o.description}</Text>}
                  </div>
                  <Form.Item name={[...name, o.value]} valuePropName="checked" noStyle>
                    <Switch size="small" aria-label={o.label} />
                  </Form.Item>
                </div>
              ))}
            </div>
          </Form.Item>
        );
      }
      case 'boolean':
        return (
          <Form.Item key={p.key} label={p.label} name={name} valuePropName="checked" extra={extraText(p, field)}>
            <Switch size="small" />
          </Form.Item>
        );
      case 'enum':
        return (
          <Form.Item key={p.key} label={p.label} name={name} rules={rulesFor(p)} extra={extraText(p, field)}>
            <Select placeholder={p.placeholder} options={(p.options ?? []).map((o) => ({ value: o.value, label: o.label }))} />
          </Form.Item>
        );
      case 'integer':
      case 'number':
        return (
          <Form.Item key={p.key} label={p.label} name={name} rules={rulesFor(p)} extra={extraText(p, field)}>
            <InputNumber min={p.min} max={p.max} step={p.step ?? (p.type === 'integer' ? 1 : undefined)} precision={p.type === 'integer' ? 0 : undefined} />
          </Form.Item>
        );
      case 'stringList':
        return (
          <Form.Item key={p.key} label={p.label} name={name} rules={rulesFor(p)} extra={extraText(p, field)}>
            <Select mode="tags" placeholder={p.placeholder} />
          </Form.Item>
        );
      case 'text':
        return (
          <Form.Item key={p.key} label={p.label} name={name} rules={rulesFor(p)} extra={extraText(p, field)}>
            <Input.TextArea rows={3} placeholder={p.placeholder} />
          </Form.Item>
        );
      case 'secret':
        return (
          <Form.Item key={p.key} label={p.label} name={name} rules={rulesFor(p)} extra={extraText(p, field)}>
            <Input.Password placeholder={p.placeholder} autoComplete="off" />
          </Form.Item>
        );
      default:
        return (
          <Form.Item key={p.key} label={p.label} name={name} rules={rulesFor(p)} extra={extraText(p, field)}>
            <Input placeholder={p.placeholder} />
          </Form.Item>
        );
    }
  };

  const visible = orderedProperties(schema).filter((p) => evaluatePropertyCondition(p.visibleWhen, propertyValues));
  const groups = [...(schema.groups ?? []), { id: '', title: '' }];
  const sections = groups
    .map((g) => ({ group: g, properties: visible.filter((p) => (p.group ?? '') === g.id || (g.id === '' && p.group && !schema.groups?.some((x) => x.id === p.group))) }))
    .filter((s) => s.properties.length > 0);

  if (schema.properties.length === 0) {
    return (
      <Alert
        type="info"
        showIcon
        message="Generic importer configuration"
        description="This importer declares no configuration properties beyond the shared identity fields."
      />
    );
  }

  return (
    <div data-testid="importer-config-form">
      {sections.map(({ group, properties }) => (
        <div key={group.id || 'ungrouped'}>
          {group.title && renderSection(group.title, 'description' in group ? group.description : undefined)}
          <div style={fieldGroupStyle}>{properties.map(renderProperty)}</div>
        </div>
      ))}
      {constraintMessages.length > 0 && (
        <Alert type="info" showIcon style={{ marginTop: 8 }} message={constraintMessages.join(' ')} />
      )}
    </div>
  );
}
