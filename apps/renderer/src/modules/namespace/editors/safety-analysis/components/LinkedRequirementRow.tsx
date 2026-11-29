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
import { MoreOutlined, RightOutlined } from '@ant-design/icons';
import { Button, Dropdown } from 'antd';
import type { SafetyRequirementRole } from '@riacore/app-contracts';
import { useId, useState } from 'react';
import { AsilTag } from './AsilTag';

interface LinkedRequirementRowProps {
  name: string;
  identifier: string;
  source: string;
  namespace: string;
  description: string;
  asil: string;
  status?: string;
  typeName?: string;
  otherSafetyLevel?: string;
  role?: SafetyRequirementRole;
  unlinkPending: boolean;
  onUnlink: () => void;
  onNavigate?: () => void;
  onEdit?: () => void;
  onDelete?: () => void;
}

export function LinkedRequirementRow({
  name, identifier, source, namespace, description, asil, status, typeName, otherSafetyLevel,
  role, unlinkPending, onUnlink, onNavigate, onEdit, onDelete,
}: LinkedRequirementRowProps) {
  const [expanded, setExpanded] = useState(false);
  const detailsId = useId();
  const unlinkLabel = role === 'riskReduction' ? 'Unlink from risk reduction' : 'Unlink from potential violations';
  return (
    <>
      <div className="linked-requirement-row">
        <button type="button" className="linked-requirement-toggle" aria-expanded={expanded}
          aria-controls={detailsId} onClick={() => setExpanded(!expanded)}>
          <RightOutlined aria-hidden="true" className="linked-requirement-chevron" rotate={expanded ? 90 : 0} />
          <span className="linked-requirement-identity">
            <strong>{name}</strong>
            <span className="linked-requirement-meta">
              {identifier && <><code>{identifier}</code><span aria-hidden="true">·</span></>}
              {source}
            </span>
          </span>
          {asil && <AsilTag asil={asil} label={`ASIL ${asil}`} fontSize={11} />}
        </button>
        <Dropdown trigger={['click']} menu={{ items: [
          ...(onNavigate ? [{ key: 'navigate', label: 'Show in Tree', onClick: onNavigate }] : []),
          ...(onEdit ? [{ key: 'edit', label: 'Edit requirement', onClick: onEdit }] : []),
          { key: 'unlink', label: unlinkLabel, disabled: unlinkPending, onClick: onUnlink },
          ...(onDelete ? [{ key: 'delete', label: 'Delete requirement…', danger: true, onClick: onDelete }] : []),
        ] }}>
          <Button size="small" type="text" aria-label={`Actions for ${name}`} icon={<MoreOutlined />} />
        </Dropdown>
      </div>
      <div id={detailsId} hidden={!expanded} className="linked-requirement-details">
        {expanded && <>
          {description && <p>{description}</p>}
          <dl>
            {status && <div><dt>Status</dt><dd>{status}</dd></div>}
            {typeName && <div><dt>Type</dt><dd>{typeName}</dd></div>}
            {otherSafetyLevel && <div><dt>Safety level</dt><dd>{otherSafetyLevel}</dd></div>}
            <div><dt>Namespace</dt><dd>{namespace}</dd></div>
          </dl>
        </>}
      </div>
    </>
  );
}
