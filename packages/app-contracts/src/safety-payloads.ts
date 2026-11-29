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
import { z } from 'zod';

const nodeId = z.number().int().nonnegative();
const text = z.string();
const role = z.enum(['violation', 'riskReduction']);
const attributes = z.record(text, z.unknown().refine((value): boolean => value !== undefined, 'Provide a value'));
const object = z.strictObject;

const byNode = object({ nodeId });
const byNamespace = object({ namespace: text });
const update = object({ nodeId, updates: attributes });
const byMalfunction = object({ failureModeNodeId: nodeId });
const requirementLink = object({ failureModeNodeId: nodeId, requirementNodeId: nodeId, role: role.optional() });

const ratingFields = {
  severity: text.optional(), occurrence: text.optional(), detection: text.optional(), note: text.optional(),
};
const copyContents = object({
  rating: object(ratingFields).optional(),
  taskNodeIds: z.array(nodeId),
  requirements: z.array(object({ nodeId, external: z.boolean(), role })),
});

export const safetyNeedsExportChannel = 'safety.exportSphinxNeeds';

const safetyPayloadSchemas = {
  'safety.getMalfunctions': byNamespace,
  'safety.getMalfunction': byNode,
  'safety.createMalfunction': object({ namespace: text, name: text, description: text.optional(), occursAtNodeId: nodeId.optional(), asil: text.optional(), copyContents: copyContents.optional() }),
  'safety.updateMalfunction': update,
  'safety.deleteMalfunction': byNode,
  'safety.attachOccursAt': object({ failureModeNodeId: nodeId, targetNodeId: nodeId }),
  'safety.detachOccursAt': object({ failureModeNodeId: nodeId, targetNodeId: nodeId }),
  'safety.moveOccursAt': object({ failureModeNodeId: nodeId, oldTargetNodeId: nodeId, newTargetNodeId: nodeId }),
  'safety.addPropagation': object({ sourceFailureModeNodeId: nodeId, targetFailureModeNodeId: nodeId }),
  'safety.removePropagation': object({ sourceFailureModeNodeId: nodeId, targetFailureModeNodeId: nodeId }),
  'safety.getPropagations': byMalfunction,
  'safety.getPropagationsForComponent': object({ structuralNodeId: nodeId, safetyNamespace: text.optional() }),
  'safety.createRiskRating': object({ failureModeNodeId: nodeId, namespace: text.optional(), ...ratingFields }),
  'safety.getRiskRating': byMalfunction,
  'safety.updateRiskRating': update.extend({ resetAxes: z.literal(true).optional() }),
  'safety.deleteRiskRating': byNode,
  'safety.createSafetyTask': object({ namespace: text, name: text, description: text, status: text, type: text, responsible: text.optional(), reference: text.optional() }),
  'safety.linkSafetyTaskToFm': object({ failureModeNodeId: nodeId, safetyTaskNodeId: nodeId }),
  'safety.unlinkSafetyTaskFromFm': object({ failureModeNodeId: nodeId, safetyTaskNodeId: nodeId }),
  'safety.getSafetyTasks': byMalfunction,
  'safety.getMalfunctionForTask': object({ safetyTaskNodeId: nodeId }),
  'safety.getMalfunctionForRiskRating': object({ riskRatingNodeId: nodeId }),
  'safety.getMalfunctionForReviewItem': object({ reviewItemNodeId: nodeId }),
  'safety.getAllSafetyTasks': byNamespace,
  'safety.updateSafetyTask': update,
  'safety.deleteSafetyTask': byNode,
  'safety.createFunctionalInsufficiency': object({ namespace: text, name: text, description: text.optional(), source: text.optional() }),
  'safety.linkFunctionalInsufficiencyToFm': object({ failureModeNodeId: nodeId, functionalInsufficiencyNodeId: nodeId }),
  'safety.unlinkFunctionalInsufficiencyFromFm': object({ failureModeNodeId: nodeId, functionalInsufficiencyNodeId: nodeId }),
  'safety.getFunctionalInsufficiencies': byMalfunction,
  'safety.getAllFunctionalInsufficiencies': byNamespace,
  'safety.getMalfunctionsForFunctionalInsufficiency': object({ functionalInsufficiencyNodeId: nodeId }),
  'safety.updateFunctionalInsufficiency': update,
  'safety.deleteFunctionalInsufficiency': byNode,
  'safety.createTriggeringCondition': object({ namespace: text, name: text, description: text.optional(), source: text.optional() }),
  'safety.linkTriggeringConditionToFm': object({ failureModeNodeId: nodeId, triggeringConditionNodeId: nodeId }),
  'safety.unlinkTriggeringConditionFromFm': object({ failureModeNodeId: nodeId, triggeringConditionNodeId: nodeId }),
  'safety.getTriggeringConditions': byMalfunction,
  'safety.getAllTriggeringConditions': byNamespace,
  'safety.getMalfunctionsForTriggeringCondition': object({ triggeringConditionNodeId: nodeId }),
  'safety.updateTriggeringCondition': update,
  'safety.deleteTriggeringCondition': byNode,
  'safety.createRequirement': object({ namespace: text, name: text, reqId: text, reqText: text, asil: text.optional(), linkedToUrl: text.optional(), failureModeNodeId: nodeId.optional(), role: role.optional() }),
  'safety.getRequirement': byNode,
  'safety.getRequirements': byNamespace,
  'safety.unlinkRequirementFromFm': requirementLink,
  'safety.updateRequirement': update,
  'safety.deleteRequirement': byNode,
  'safety.createSafetyNote': object({ namespace: text, noteText: text, targetNodeId: nodeId }),
  'safety.getSafetyNote': byNode,
  'safety.getSafetyNotes': byNamespace,
  'safety.updateSafetyNote': update,
  'safety.deleteSafetyNote': byNode,
  'safety.getNoteParent': object({ noteNodeId: nodeId }),
  'safety.createReviewItem': object({ namespace: text, reviewerComment: text, reviewedElementId: nodeId, name: text.optional() }),
  'safety.getReviewItem': byNode,
  'safety.getReviewItems': object({ reviewedElementNodeId: nodeId }),
  'safety.getAllReviewItems': byNamespace,
  'safety.updateReviewItem': update,
  'safety.deleteReviewItem': byNode,
  'safety.getMalfunctionsForElement': object({ targetNodeId: nodeId }),
  'safety.getMalfunctionsForElements': object({ targetNodeIds: z.array(nodeId), safetyNamespace: text.optional() }),
  'safety.getMalfunctionsForRequirement': object({ requirementNodeId: nodeId, role: role.optional() }),
  'safety.getRequirementsForFm': object({ failureModeNodeId: nodeId, role: role.optional() }),
  'safety.linkRequirementToFm': requirementLink,
  'safety.getNotesForFm': byMalfunction,
  'safety.createNoteForFm': object({ failureModeNodeId: nodeId, namespace: text, noteText: text }),
  'safety.getNotesForElement': object({ elementNodeId: nodeId }),
  'safety.createNoteForElement': object({ elementNodeId: nodeId, namespace: text, noteText: text }),
  'safety.previewDeleteImpact': byNode,
  'safety.getInstance': byNode,
  'safety.getRelationships': byNode,
  'safety.getAggregatedRelationships': object({ nodeId, depth: nodeId.optional() }),
  'safety.getInstanceByUuid': object({ uuid: text }),
  'safety.createTag': object({ targetNodeId: nodeId.optional(), namespace: text, name: text, description: text.optional(), color: text.optional() }),
  'safety.getTag': byNode,
  'safety.getAllTags': byNamespace,
  'safety.updateTag': update,
  'safety.deleteTag': byNode,
  'safety.linkTag': object({ elementNodeId: nodeId, tagNodeId: nodeId }),
  'safety.unlinkTag': object({ elementNodeId: nodeId, tagNodeId: nodeId }),
  'safety.getTagsForElement': object({ elementNodeId: nodeId }),
  'safety.getElementsForTag': object({ tagNodeId: nodeId }),
  'safety.linkTagCrossNs': object({ tagNodeId: nodeId, importedElementNodeId: nodeId }),
  'safety.unlinkTagCrossNs': object({ tagNodeId: nodeId, importedElementNodeId: nodeId }),
  'safety.getTagsForImportedElement': object({ importedElementNodeId: nodeId }),
  'safety.linkDirectRequirementToFm': requirementLink,
  'safety.unlinkDirectRequirementFromFm': requirementLink,
  'safety.getDirectRequirementsForFm': object({ failureModeNodeId: nodeId, role: role.optional() }),
  'safety.listImportedRequirementSources': byNamespace,
  'safety.searchRequirementsAcrossNamespaces': object({ query: text, namespace: text.optional(), role: role.optional(), scope: z.enum(['connectedRequirements', 'sphinxElements']).optional() }),
  [safetyNeedsExportChannel]: object({ namespace: text, outputDir: text, includeRiskRatings: z.boolean().optional() }),
  'safety.exportOkf': object({ namespace: text, outputDir: text, includeRiskRatings: z.boolean().optional() }),
  'safety.exportXlsx': object({ namespace: text, outputPath: text }),
  'safety.getSafetyData': byNamespace,
} as const;

export type SafetyChannel = keyof typeof safetyPayloadSchemas;
export type SafetyPayload<C extends SafetyChannel> = z.infer<typeof safetyPayloadSchemas[C]>;

export function isSafetyChannel(channel: string): channel is SafetyChannel {
  return Object.hasOwn(safetyPayloadSchemas, channel);
}

function pathContainsReference(value: unknown, path: PropertyKey[]): boolean {
  for (let index = 0; value && typeof value === 'object'; index++) {
    if (Object.hasOwn(value, '$ref')) return true;
    if (index === path.length) break;
    value = Reflect.get(value, path[index]);
  }
  return false;
}

/** In preflight, defer only the value supplied by a reference. Validate it after resolution. */
export function validateSafetyPayload(channel: SafetyChannel, payload: unknown, allowRefs = false): void {
  const result = safetyPayloadSchemas[channel].safeParse(payload);
  if (result.success) return;
  for (const issue of result.error.issues) {
    if (allowRefs && pathContainsReference(payload, issue.path)) continue;
    const path = [channel, ...issue.path].map(String).join('.');
    throw new Error(`${path}: ${issue.message}`);
  }
}
