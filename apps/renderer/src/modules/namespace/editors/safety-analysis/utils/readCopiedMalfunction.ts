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
import { api } from '../../../../../api/riacore';
import type { CopiedMalfunctionData } from '../../../../../store/workspaceStore';

export async function readCopiedMalfunction(
  source: Pick<CopiedMalfunctionData, 'sourceNodeId' | 'sourceNamespace' | 'name' | 'description' | 'asil'>,
): Promise<CopiedMalfunctionData> {
  const [rr, tasks, requirements, imported, mitigations, importedMitigations] = await Promise.all([
    api.safety.getRiskRating(source.sourceNodeId),
    api.safety.getSafetyTasks(source.sourceNodeId),
    api.safety.getRequirementsForFm(source.sourceNodeId),
    api.safety.getDirectRequirementsForFm(source.sourceNodeId),
    api.safety.getRequirementsForFm(source.sourceNodeId, 'riskReduction'),
    api.safety.getDirectRequirementsForFm(source.sourceNodeId, 'riskReduction'),
  ]);
  function ratingText(key: string): string | undefined {
    const value = rr?.attributes[key];
    if (value === undefined || typeof value === 'string') return value;
    throw new Error(`Cannot copy risk_rating.${key}: expected text. Correct the source rating first.`);
  }
  return {
    ...source,
    riskRating: rr
      ? {
          severity: ratingText('has_severity'),
          occurrence: ratingText('has_occurrence_level'),
          detection: ratingText('has_detection_level'),
          note: ratingText('risk_rating_note'),
        }
      : null,
    safetyTaskNodeIds: tasks.map(task => task.node_id),
    requirementNodeIds: requirements.map(req => req.node_id),
    directRequirementNodeIds: imported.map(req => req.node_id),
    riskReductionRequirementNodeIds: mitigations.map(req => req.node_id),
    externalRiskReductionRequirementNodeIds: importedMitigations.map(req => req.node_id),
  };
}
