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
/** Core-owned UCM 0.x vocabulary. Importer rules may assign terms, never extend it. */
export const UCM_METAMODEL = 'RIA_UCM';
export const UCM_VERSION = '0.1.0';

export const UCM_ELEMENT_TERMS = Object.freeze([
  'ucm:Element', 'ucm:Container', 'ucm:Component', 'ucm:Function', 'ucm:State',
  'ucm:Interface', 'ucm:Port', 'ucm:Connection', 'ucm:DataType', 'ucm:DataItem',
  'ucm:Requirement', 'ucm:Specification', 'ucm:Artifact', 'ucm:Configuration',
  'ucm:Uncategorized',
] as const);
export const UCM_RELATIONSHIP_TERMS = Object.freeze([
  'ucm:rel.Contains', 'ucm:rel.Typing', 'ucm:rel.Call', 'ucm:rel.DataFlow',
  'ucm:rel.Connects', 'ucm:rel.Refines', 'ucm:rel.Satisfies', 'ucm:rel.Allocates',
  'ucm:rel.Traces', 'ucm:rel.DependsOn',
] as const);
export const UCM_NORMALIZED_ATTRIBUTES = Object.freeze([
  'name', 'qualified_name', 'description', 'kind', 'identifier', 'text', 'direction',
] as const);

export type UcmElementTerm = typeof UCM_ELEMENT_TERMS[number];
export type UcmRelationshipTerm = typeof UCM_RELATIONSHIP_TERMS[number];
export type UcmTerm = UcmElementTerm | UcmRelationshipTerm;
export type UcmNormalizedAttributes = Partial<Record<typeof UCM_NORMALIZED_ATTRIBUTES[number], string>>;

const elements = new Set<string>(UCM_ELEMENT_TERMS);
const relationships = new Set<string>(UCM_RELATIONSHIP_TERMS);
const normalizedNames = new Set<string>(UCM_NORMALIZED_ATTRIBUTES);
const disjoint = new Set<string>(['ucm:Requirement', 'ucm:Component', 'ucm:Function', 'ucm:DataType']);

export function isUcmElementTerm(value: unknown): value is UcmElementTerm {
  return typeof value === 'string' && elements.has(value);
}
export function isUcmRelationshipTerm(value: unknown): value is UcmRelationshipTerm {
  return typeof value === 'string' && relationships.has(value);
}
export function isUcmTerm(value: unknown): value is UcmTerm {
  return isUcmElementTerm(value) || isUcmRelationshipTerm(value);
}
/** Uncategorized is a separate root and must never satisfy an Element policy. */
export function ucmAncestors(term: UcmTerm): ReadonlySet<UcmTerm> {
  return new Set<UcmTerm>(isUcmElementTerm(term) && term !== 'ucm:Element' && term !== 'ucm:Uncategorized'
    ? [term, 'ucm:Element'] : [term]);
}
export function ucmDisjointConflicts(terms: Iterable<string>): Array<[UcmElementTerm, UcmElementTerm]> {
  const matched = [...new Set(terms)].filter(term => disjoint.has(term)).sort() as UcmElementTerm[];
  return matched.flatMap((term, index) => matched.slice(index + 1).map(other => [term, other] as [UcmElementTerm, UcmElementTerm]));
}

export function validateUcmNormalizedAttributes(value: unknown): UcmNormalizedAttributes {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('UCM normalized_attributes must be an object.');
  }
  const result: UcmNormalizedAttributes = {};
  for (const [name, attribute] of Object.entries(value)) {
    if (!normalizedNames.has(name) || typeof attribute !== 'string') {
      throw new Error(`Invalid UCM normalized attribute '${name}': only the fixed string attributes are supported.`);
    }
    Object.defineProperty(result, name, { value: attribute, enumerable: true });
  }
  return result;
}
