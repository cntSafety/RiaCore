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
import type { SafetyRequirementRole } from '@riacore/app-contracts';
import { composeProfileSchema } from '../importers/linkml-parser.js';
import { createProfileRegistry } from '../profiles/profile-registry.js';

export const requirementRelationships = {
  violation: { internal: 'has_safety_requirements', external: 'has_direct_requirements' },
  riskReduction: {
    internal: 'has_risk_reduction_requirement_internal',
    external: 'has_risk_reduction_requirement_external',
  },
} as const;

export function requirementsForRole(role: SafetyRequirementRole = 'violation') {
  if (role !== 'violation' && role !== 'riskReduction') {
    throw new Error("Requirement role must be 'violation' or 'riskReduction'");
  }
  return requirementRelationships[role];
}

export function composeRiskReductionProfile(metamodel: string) {
  const profile = createProfileRegistry().listAvailable().find(entry => entry.metamodelName === metamodel);
  const schema = profile?.layers?.length ? composeProfileSchema(profile.layers) : undefined;
  if (!schema?.slots[requirementRelationships.riskReduction.external]) {
    throw new Error(`Metamodel '${metamodel}' does not support risk reduction requirements`);
  }
  return schema;
}
