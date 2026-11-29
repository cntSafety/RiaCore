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
 * Import Write Service — owns all database mutations during import.
 *
 * Provides bulk write operations for importers: metamodel registration,
 * namespace replacement, concept/relationship creation, and SourceMaster
 * provenance recording. All writes flow through IDbModule.
 */

import type {
  ActionPriorityMetadata,
  ImportSession,
  BeginSessionParams,
  ConceptBatch,
  RelationshipBatch,
  NodeIdMap,
  ImportStats,
  ImporterConfigEnvelope,
  ImportedEndpointPolicy,
  MetamodelProfileMetadata,
  ProfileReviewMetadata,
} from '@riacore/app-contracts';
import type { IDbModule } from '../db/db-module.js';
import type { GraphConnection as Connection } from '../db/graph-engine.js';
import { createInstanceRelEdges } from '../persistor/persistor-helpers.js';
import { deleteNamespaceCategorization } from '../persistor/category-links.js';
import {
  createNamespaceRecord,
  dropEngineNamespaceIfExists,
  findEngineNamespace,
  inNamespace,
  requireEngineNamespace,
} from '../namespaces/engine-namespaces.js';
import { buildMetamodelProfileMetadata } from './profile-metadata.js';
import type { BatchValidator } from './batch-validation.js';
import {
  DESCRIPTOR_ENCODING,
  SCHEMA_ID_ENCODING,
  canonicalJson,
  canonicalMetamodelDescriptor,
  computeSchemaId,
  descriptorDigest,
  registeredRowsDigest,
  type RegisteredMetamodelRows,
} from './schema-identity.js';
import { isReservedNamespaceName, isReservedNamespaceRole, reservedNamespaceMessage } from '@riacore/app-contracts';

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** Escape single quotes for inline Cypher string literals. */
function e(s: string): string {
  return s.replace(/\\/g, '\\\\').replace(/'/g, "\\'");
}

/**
 * Bulk-write progress for a human watching a long import.
 *
 * Deliberately stderr, not stdout: the CLI reserves stdout for a command's
 * JSON result, and a large import emits one of these per chunk — enough to
 * corrupt `riacore import` output. Same reasoning as the CLI's stderr-bound
 * import logger factory. This is progress chatter, not diagnostics; anything
 * worth reading after the run belongs in the import log.
 */
function writeProgress(line: string): void {
  process.stderr.write(line);
}

interface SourceConfigMeta {
  /** Workspace-relative whenever the config lives inside the workspace. */
  configPath?: string;
  configDigest?: string;
  /**
   * Content digest of the metamodel. There is deliberately no `metamodelPath`
   * companion: that path points into the installed application, so storing it
   * wrote an absolute, machine-specific path into committed `ria-data/`.
   * Nothing ever read it back. `upsertSource` strips the legacy key.
   */
  metamodelDigest?: string;
  configDirty?: boolean;
  lastAppliedAt?: string;
  /** Property-schema snapshot the configuration was saved against (plan WP3). */
  propertySchema?: unknown;
  /** The last published run's provenance (plan WP17). */
  lastPublished?: unknown;
}

function parseSourceConfigMeta(raw: unknown): SourceConfigMeta {
  try {
    const parsed = JSON.parse(String(raw ?? '{}')) as SourceConfigMeta;
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

/**
 * Keys earlier versions wrote into the config meta blob and that must now be
 * removed on sight.
 *
 * Dropping the write is not enough on its own: the merge below preserves keys it
 * does not recognise, so a value already stored in a workspace would survive
 * every future store. `metamodelPath` held an absolute path into the installed
 * application — machine-specific data in a committed file, which nothing ever
 * read back.
 */
const RETIRED_CONFIG_META_KEYS = ['metamodelPath'] as const;

/**
 * Merges `patch` into the source's existing config meta so unrelated keys
 * survive.
 *
 * `undefined` means "leave untouched"; `null` means "remove the key". Same
 * semantics as `serializeSourceConfigMeta` in
 * `dispatch/handlers/import-channels.ts` — they must agree, because both write
 * the same blob.
 */
function mergeSourceConfigMeta(
  raw: unknown,
  patch: { [K in keyof SourceConfigMeta]?: SourceConfigMeta[K] | null },
): string {
  const merged: Record<string, unknown> = { ...parseSourceConfigMeta(raw) };
  for (const [key, value] of Object.entries(patch)) {
    if (value === undefined) continue;
    if (value === null) delete merged[key];
    else merged[key] = value;
  }
  for (const key of RETIRED_CONFIG_META_KEYS) delete merged[key];
  return JSON.stringify(merged);
}

export async function updateSourceConfigMeta(
  db: IDbModule,
  sourceId: string,
  patch: { [K in keyof SourceConfigMeta]?: SourceConfigMeta[K] | null },
): Promise<void> {
  const rows = await db.runQuery(
    `MATCH (s:RIA_SRC_Source) WHERE s.source_id = $sourceId RETURN s.config AS config`,
    { sourceId },
  );
  if (!rows.length) return;

  const merged = mergeSourceConfigMeta(rows[0].config, patch);
  await db.runQuery(
    `MATCH (s:RIA_SRC_Source) WHERE s.source_id = '${e(sourceId)}'
     SET s.config = '${e(merged)}'`,
  );
}

/** Run a query on an existing connection and return all rows. */
async function qry(conn: Connection, cypher: string): Promise<Record<string, unknown>[]> {
  const raw = await conn.query(cypher);
  const result = Array.isArray(raw) ? raw[0] : raw;
  try {
    return await result.getAll();
  } finally {
    result.close();
  }
}

/** Run a statement on an existing connection, discarding results. */
async function stmt(conn: Connection, cypher: string): Promise<void> {
  const raw = await conn.query(cypher);
  if (Array.isArray(raw)) {
    raw.forEach(r => r.close());
  } else {
    raw.close();
  }
}

/** Concept id in the metamodel: "{metamodel}__{name}" */
function conceptId(metamodel: string, name: string): string {
  return `${metamodel}__${name}`;
}

/** Relationship id in the metamodel: "{metamodel}__{name}" */
function relId(metamodel: string, name: string): string {
  return `${metamodel}__${name}`;
}

const CHUNK_SIZE = 500;

// ---------------------------------------------------------------------------
// Parsed LinkML schema shape (produced by linkml-parser, Task 5.2)
// ---------------------------------------------------------------------------

/**
 * Per-concept tree rendering configuration declared in the LinkML metamodel.
 * All fields are optional; an omitted field is left absent rather than defaulted.
 */
export interface RenderingConfig {
  icon?: string; // ant-design icon component name, e.g. "BlockOutlined"
  color?: string; // any CSS color string, e.g. "#1677ff"
  hidden?: boolean;
}

export interface LinkMLClass {
  name: string;
  is_a?: string;
  is_abstract?: boolean;
  description?: string;
  identity_attribute?: string;
  attributes?: Record<string, LinkMLAttribute>;
  rendering?: RenderingConfig; // absent when the YAML omits the block
}

export interface LinkMLAttribute {
  name: string;
  required?: boolean;
  range?: string;
  multivalued?: boolean;
  description?: string;
  identifier?: boolean;
  default_value?: string;
}

export interface LinkMLSlot {
  name: string;
  domain?: string;
  range?: string;
  description?: string;
  required?: boolean;
  multivalued?: boolean;
  identifier?: boolean;
  is_containment?: boolean;
  default_value?: string;
  /** Category link policy from the `ria_imported_endpoint` annotation (profiles). */
  imported_endpoint?: ImportedEndpointPolicy;
}

export interface LinkMLPermissibleValue {
  value: string;
  description?: string;
}

export interface LinkMLEnum {
  name: string;
  description?: string;
  permissible_values: LinkMLPermissibleValue[];
}

export interface LinkMLSchema {
  name: string;
  version?: string;
  description?: string;
  classes: Record<string, LinkMLClass>;
  slots: Record<string, LinkMLSlot>;
  enums?: Record<string, LinkMLEnum>;
  review?: ProfileReviewMetadata;
  /** Action Priority lookup table, parsed from `annotations.action_priority`. See docs/particular/SafetyImprove.md §2. */
  actionPriority?: ActionPriorityMetadata;
  profile_metadata?: MetamodelProfileMetadata;
  /** Ordered list of attribute names to try when producing a human-readable label for a node from this metamodel. */
  display_identifier_attrs?: string[];
}


// ---------------------------------------------------------------------------
// Metamodel Registration
// ---------------------------------------------------------------------------

/** Rows per UNWIND statement — bounded so one batch never builds an oversized plan. */
const META_BATCH_SIZE = 500;

/**
 * Run `query` once per {@link META_BATCH_SIZE} slice of `rows`, binding the
 * slice as `$rows` alongside any `extraParams`. A zero-row input runs nothing.
 */
async function batchWrite(
  db: IDbModule,
  query: string,
  rows: Record<string, unknown>[],
  extraParams: Record<string, unknown> = {},
): Promise<void> {
  for (let i = 0; i < rows.length; i += META_BATCH_SIZE) {
    await db.runQuery(query, { ...extraParams, rows: rows.slice(i, i + META_BATCH_SIZE) });
  }
}

/** The meta rows one registration writes, assembled in memory. */
export interface MetamodelRowSet {
  conceptRows: Record<string, unknown>[];
  definesConceptRows: Record<string, unknown>[];
  subtypeOfRows: Record<string, unknown>[];
  attrRows: Record<string, unknown>[];
  conceptAttrRows: Record<string, unknown>[];
  relationshipRows: Record<string, unknown>[];
  definesRelationshipRows: Record<string, unknown>[];
  relSourceRows: Record<string, unknown>[];
  relTargetRows: Record<string, unknown>[];
}

/**
 * Assemble the meta rows of `schema` registered as `metamodelName`, without
 * writing them. Shared by registration and by the recognition of stored
 * registrations (plan WP9), so both see exactly the same rows.
 */
export function buildMetamodelRows(schema: LinkMLSchema, metamodelName: string): MetamodelRowSet {
  // Sort classes: abstract first, then concrete (preserves is_a ordering)
  const allClasses = Object.values(schema.classes);
  const abstractClasses = allClasses.filter((c) => c.is_abstract);
  const concreteClasses = allClasses.filter((c) => !c.is_abstract);
  const sortedClasses = [...abstractClasses, ...concreteClasses];

  // Everything below is assembled in memory first and written with batched
  // UNWIND statements. A statement-per-row loop is O(rows) round trips, and
  // rows here is dominated by class attributes: the SysML v2 schema declares
  // 3852 of them across 107 concrete classes, which cost ~8000 sequential
  // queries (~28s) against ARXML's 71 attributes (~2.3s). Registration runs on
  // every import into a fresh workspace and on every workspace open that
  // re-seeds a built-in metamodel, so that difference was reaching users as a
  // half-minute stall and reaching CI as a test timeout.
  const conceptRows: Record<string, unknown>[] = [];
  const definesConceptRows: Record<string, unknown>[] = [];
  const subtypeOfRows: Record<string, unknown>[] = [];
  const attrRows: Record<string, unknown>[] = [];
  const conceptAttrRows: Record<string, unknown>[] = [];

  for (const cls of sortedClasses) {
    const id = conceptId(metamodelName, cls.name);
    const isAbstract = cls.is_abstract ?? false;

    conceptRows.push({
      id,
      name: cls.name,
      metamodel: metamodelName,
      is_abstract: isAbstract,
      description: cls.description ?? '',
      long_name: cls.name,
      render_icon: cls.rendering?.icon ?? '',
      render_color: cls.rendering?.color ?? '',
      render_hidden: cls.rendering?.hidden ?? false,
    });
    definesConceptRows.push({ id });

    // Create is_a (SUBTYPEOF) edge if parent exists
    if (cls.is_a) {
      subtypeOfRows.push({ child: id, parent: conceptId(metamodelName, cls.is_a) });
    }

    // Register all class attributes as RIA_META_NodeAttribute entries.
    // Only for concrete classes — abstract classes don't have instances.
    if (!isAbstract && cls.attributes && Object.keys(cls.attributes).length > 0) {
      for (const [attrName, attr] of Object.entries(cls.attributes)) {
        const attrId = `${metamodelName}__${cls.name}__${attrName}`;
        attrRows.push({
          id: attrId,
          name: attrName,
          concept: cls.name,
          metamodel: metamodelName,
          required: attr.required ?? false,
          attribute_type: attr.range ?? 'string',
          multiplicity: attr.multivalued ? '*' : '',
          is_key: false,
          is_identity: cls.identity_attribute === attrName,
        });
        conceptAttrRows.push({ concept_id: id, attr_id: attrId });
      }
    } else if (!isAbstract && cls.identity_attribute) {
      // Fallback: register only the identity attribute if no attributes map
      const attrId = `${metamodelName}__${cls.name}__${cls.identity_attribute}`;
      attrRows.push({
        id: attrId,
        name: cls.identity_attribute,
        concept: cls.name,
        metamodel: metamodelName,
        required: true,
        attribute_type: 'string',
        multiplicity: '',
        is_key: false,
        is_identity: true,
      });
      conceptAttrRows.push({ concept_id: id, attr_id: attrId });
    }
  }

  // Relationships (slots)
  const relationshipRows: Record<string, unknown>[] = [];
  const definesRelationshipRows: Record<string, unknown>[] = [];
  const relSourceRows: Record<string, unknown>[] = [];
  const relTargetRows: Record<string, unknown>[] = [];

  for (const slot of Object.values(schema.slots)) {
    const id = relId(metamodelName, slot.name);
    const sourceConcept = slot.domain ?? '';
    const targetConcept = slot.range ?? '';

    relationshipRows.push({
      id,
      name: slot.name,
      metamodel: metamodelName,
      source_concept: sourceConcept,
      target_concept: targetConcept,
      is_abstract: false,
      is_containment: slot.is_containment ?? false,
      description: slot.description ?? '',
      long_name: slot.name,
    });
    definesRelationshipRows.push({ id });
    if (sourceConcept) relSourceRows.push({ rel_id: id, concept_id: conceptId(metamodelName, sourceConcept) });
    if (targetConcept) relTargetRows.push({ rel_id: id, concept_id: conceptId(metamodelName, targetConcept) });
  }

  return {
    conceptRows, definesConceptRows, subtypeOfRows, attrRows, conceptAttrRows,
    relationshipRows, definesRelationshipRows, relSourceRows, relTargetRows,
  };
}

/** The semantic columns of {@link buildMetamodelRows}, for `registeredRowsDigest`. */
export function registeredRowsOf(schema: LinkMLSchema, metamodelName = '_'): RegisteredMetamodelRows {
  const rows = buildMetamodelRows(schema, metamodelName);
  const nameOf = new Map(rows.conceptRows.map((r) => [String(r.id), String(r.name)]));
  const prefix = `${metamodelName}__`;
  const strip = (id: string): string => nameOf.get(id) ?? (id.startsWith(prefix) ? id.slice(prefix.length) : id);
  return {
    concepts: rows.conceptRows.map((r) => ({ name: String(r.name), is_abstract: r.is_abstract === true })),
    // Registration links SUBTYPEOF only between rows that exist, so a parent
    // outside the schema leaves no edge; the stored rows show the same.
    subtypes: rows.subtypeOfRows
      .filter((r) => nameOf.has(String(r.child)) && nameOf.has(String(r.parent)))
      .map((r) => ({ child: strip(String(r.child)), parent: strip(String(r.parent)) })),
    attributes: rows.attrRows.map((r) => ({
      concept: String(r.concept), name: String(r.name), required: r.required === true,
      attribute_type: String(r.attribute_type), multiplicity: String(r.multiplicity), is_identity: r.is_identity === true,
    })),
    relationships: rows.relationshipRows.map((r) => ({
      name: String(r.name), source_concept: String(r.source_concept), target_concept: String(r.target_concept),
      is_containment: r.is_containment === true,
    })),
  };
}

/** The identity columns a registration writes on its metamodel row (WP9). */
interface MetamodelRowIdentity {
  schemaId: string;
  family: string;
  familyVersion: number;
  ownerImporterId: string;
}

async function registerMetamodel(
  db: IDbModule,
  schema: LinkMLSchema,
  metamodelName: string,
  identity?: MetamodelRowIdentity,
): Promise<void> {
  const version = schema.version ?? '1.0.0';
  const description = schema.description ?? '';
  const profileMetadata = JSON.stringify(
    schema.profile_metadata ?? buildMetamodelProfileMetadata(schema),
  );

  // Create metamodel node, including the normalized profile snapshot used by
  // renderer and CLI consumers. Keeping one JSON value preserves source order.
  // Importer-owned registrations also carry their schema identity (WP9).
  const identityColumns = identity
    ? `, schema_id: $schemaId, family: $family, family_version: $familyVersion, owner_importer: $owner`
    : '';
  await db.runQuery(
    `CREATE (m:RIA_META_Metamodel {
      name: '${e(metamodelName)}',
      version: '${e(version)}',
      description: '${e(description)}',
      long_name: '${e(metamodelName)}',
      profile_metadata: $profileMetadata${identityColumns}
    })`,
    {
      profileMetadata,
      ...(identity ? {
        schemaId: identity.schemaId,
        family: identity.family,
        familyVersion: identity.familyVersion,
        owner: identity.ownerImporterId,
      } : {}),
    },
  );

  const {
    conceptRows, definesConceptRows, subtypeOfRows, attrRows, conceptAttrRows,
    relationshipRows, definesRelationshipRows, relSourceRows, relTargetRows,
  } = buildMetamodelRows(schema, metamodelName);

  // Node tables first, then the edges between them: an UNWIND ... MATCH ...
  // CREATE only links rows that already exist. Within the concept batch the
  // abstract-first ordering above is preserved, which SUBTYPEOF relies on only
  // in the sense that both endpoints exist by the time the edge batch runs.
  await batchWrite(db, `UNWIND $rows AS row CREATE (:RIA_META_Concept {
      id: row.id, name: row.name, metamodel: row.metamodel, is_abstract: row.is_abstract,
      description: row.description, long_name: row.long_name,
      render_icon: row.render_icon, render_color: row.render_color, render_hidden: row.render_hidden
    })`, conceptRows);

  await batchWrite(db, `UNWIND $rows AS row CREATE (:RIA_META_NodeAttribute {
      id: row.id, name: row.name, concept: row.concept, metamodel: row.metamodel,
      required: row.required, attribute_type: row.attribute_type, multiplicity: row.multiplicity,
      is_key: row.is_key, is_identity: row.is_identity
    })`, attrRows);

  await batchWrite(db, `UNWIND $rows AS row CREATE (:RIA_META_Relationship {
      id: row.id, name: row.name, metamodel: row.metamodel,
      source_concept: row.source_concept, target_concept: row.target_concept,
      is_abstract: row.is_abstract, is_containment: row.is_containment,
      description: row.description, long_name: row.long_name
    })`, relationshipRows);

  await batchWrite(db,
    `UNWIND $rows AS row MATCH (mm:RIA_META_Metamodel), (c:RIA_META_Concept)
     WHERE mm.name = $mm AND c.id = row.id CREATE (mm)-[:RIA_META_DEFINES_CONCEPT]->(c)`,
    definesConceptRows, { mm: metamodelName });

  await batchWrite(db,
    `UNWIND $rows AS row MATCH (child:RIA_META_Concept), (parent:RIA_META_Concept)
     WHERE child.id = row.child AND parent.id = row.parent
     CREATE (child)-[:RIA_META_CONCEPT_SUBTYPEOF]->(parent)`,
    subtypeOfRows);

  await batchWrite(db,
    `UNWIND $rows AS row MATCH (c:RIA_META_Concept), (a:RIA_META_NodeAttribute)
     WHERE c.id = row.concept_id AND a.id = row.attr_id
     CREATE (c)-[:RIA_META_CONCEPT_ATTRIBUTE]->(a)`,
    conceptAttrRows);

  await batchWrite(db,
    `UNWIND $rows AS row MATCH (mm:RIA_META_Metamodel), (r:RIA_META_Relationship)
     WHERE mm.name = $mm AND r.id = row.id CREATE (mm)-[:RIA_META_DEFINES_RELATIONSHIP]->(r)`,
    definesRelationshipRows, { mm: metamodelName });

  await batchWrite(db,
    `UNWIND $rows AS row MATCH (r:RIA_META_Relationship), (c:RIA_META_Concept)
     WHERE r.id = row.rel_id AND c.id = row.concept_id
     CREATE (r)-[:RIA_META_REL_SOURCE]->(c)`,
    relSourceRows);

  await batchWrite(db,
    `UNWIND $rows AS row MATCH (r:RIA_META_Relationship), (c:RIA_META_Concept)
     WHERE r.id = row.rel_id AND c.id = row.concept_id
     CREATE (r)-[:RIA_META_REL_TARGET]->(c)`,
    relTargetRows);
}

/**
 * Remove a registered metamodel's definition so it can be written again.
 *
 * Needed because registration is CREATE-only: it has no upsert, so a schema
 * that gained a concept, an attribute or a slot cannot reach an existing
 * workspace while the old definition is still there. Nothing about this touches
 * instance data — `RIA_UNIV_ConceptInstance` records its concept and metamodel
 * as plain strings and has no edge into the meta layer — so the definition is
 * rebuilt underneath unchanged content.
 *
 * The two namespace→metamodel bindings are the exception, and the reason this
 * is not a bare DETACH DELETE: `RIA_META_DEFINEDBY` (authored namespace) and
 * `RIA_META_CATEGORIZEDBY` (imported namespace, derived from per-pair
 * connections) attach to the metamodel node, so deleting it drops them. They
 * are snapshotted and re-created, the same way `replaceNamespace` restores the
 * edges its own DETACH DELETE removes.
 */
async function unregisterMetamodel(
  db: IDbModule,
  metamodelName: string,
): Promise<MetamodelBinding[]> {
  const bindings: MetamodelBinding[] = [];
  for (const edge of ['RIA_META_DEFINEDBY', 'RIA_META_CATEGORIZEDBY'] as const) {
    const rows = await db.runQuery(
      `MATCH (ns:RIA_UNIV_Namespace)-[:${edge}]->(mm:RIA_META_Metamodel)
       WHERE mm.name = $name RETURN DISTINCT ns.name AS namespace`,
      { name: metamodelName },
    );
    for (const row of rows) {
      const namespace = String(row.namespace ?? '');
      if (namespace) bindings.push({ namespace, edge });
    }
  }

  // Attribute rows carry the metamodel name, so they are reachable without
  // walking CONCEPT_ATTRIBUTE / REL_ATTRIBUTE. DETACH DELETE on each node
  // takes the DEFINES_*, SUBTYPEOF, REL_SOURCE/TARGET and ATTRIBUTE edges with
  // it, which is every meta edge the registration created.
  for (const label of [
    'RIA_META_NodeAttribute',
    'RIA_META_EdgeAttribute',
    'RIA_META_Relationship',
    'RIA_META_Concept',
  ]) {
    await db.runQuery(
      `MATCH (n:${label}) WHERE n.metamodel = $name DETACH DELETE n`,
      { name: metamodelName },
    );
  }
  await db.runQuery(
    `MATCH (mm:RIA_META_Metamodel) WHERE mm.name = $name DETACH DELETE mm`,
    { name: metamodelName },
  );

  return bindings;
}

// ---------------------------------------------------------------------------
// Schema identities (plan WP9)
// ---------------------------------------------------------------------------

/** Identity inputs of an importer-owned registration (proposal §5). */
export interface MetamodelIdentityInput {
  ownerImporterId: string;
  family: string;
  /** Linear metamodel version, one of the manifest's `metamodel.writes`. */
  familyVersion: number;
  kind: 'static' | 'generated';
  /** Generated schemas: the stable source ID. */
  sourceId?: string;
  /** Generated schemas: descriptor digest of the package's base descriptor for this version. */
  baseDigest?: string;
  /**
   * Static schemas: descriptor digests this version had before the owner
   * amended it in place while unreleased (manifest `metamodel.supersedes`).
   * A workspace registered with one of them is rebound, not refused.
   */
  supersededDigests?: readonly string[];
}

/** One `RIA_META_Schema` record, as written. */
export interface SchemaRecord {
  schema_id: string;
  encoding: string;
  kind: 'static' | 'generated' | 'legacy';
  owner_importer: string;
  family: string;
  family_version: number;
  source_id: string | null;
  base_digest: string | null;
  extension_digest: string | null;
  descriptor_digest: string | null;
  rows_digest: string;
  /** Canonical descriptor JSON; `null` for a legacy record. */
  descriptor: string | null;
}

/** What {@link IImportWriteServiceExt.registerMetamodelFromSchema} did. */
export interface MetamodelRegistration {
  name: string;
  /** The bound schema identity; `null` for a registration without identity (built-in, profile). */
  schemaId: string | null;
  /**
   * `registered`: a new row. `unchanged`: already bound. `refreshed`: same
   * identity, presentation rewritten. `rebound`: the row now binds a
   * different identity (a legacy binding adopted, or a changed generated
   * extension).
   */
  action: 'registered' | 'unchanged' | 'refreshed' | 'rebound';
  /**
   * True when `deferRewrite` held back a `refreshed` or `rebound` rewrite of
   * the live definition: the caller applies it later by registering again
   * (publication, plan WP12).
   */
  deferred?: boolean;
}

export interface MetamodelRegistrationOptions {
  /**
   * Do not rewrite a live definition (`refreshed`, `rebound`); report it as
   * deferred instead. A staging run registers this way, so a run that fails
   * leaves the published namespace's definition as it was (plan WP12).
   */
  deferRewrite?: boolean;
}

/**
 * A registration that would silently change the content behind a known
 * metamodel version (proposal §5: `conflicted` for this workspace).
 */
export class MetamodelConflictError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'MetamodelConflictError';
  }
}

/** The stable source ID the write service gives a source (`upsertSource`). */
export function sourceIdFor(sourceType: string, namespace: string): string {
  return `${sourceType}::${namespace}`;
}

/** The `RIA_META_Schema` record of an importer-owned registration of `schema` as `metamodelName`. */
export function schemaRecordFor(schema: LinkMLSchema, metamodelName: string, identity: MetamodelIdentityInput): SchemaRecord {
  const descriptor = canonicalMetamodelDescriptor(schema);
  const digest = descriptorDigest(descriptor);
  const generated = identity.kind === 'generated';
  if (generated && !identity.sourceId) throw new Error('a generated schema identity needs the source ID');
  return {
    schema_id: computeSchemaId({
      ownerImporterId: identity.ownerImporterId,
      family: identity.family,
      familyVersion: identity.familyVersion,
      descriptorDigest: digest,
      // The generated schema arrives complete, so its extension digest is the
      // digest of the accepted effective descriptor.
      ...(generated ? { sourceId: identity.sourceId, extensionDigest: digest } : {}),
    }),
    encoding: `${SCHEMA_ID_ENCODING}+${DESCRIPTOR_ENCODING}`,
    kind: identity.kind,
    owner_importer: identity.ownerImporterId,
    family: identity.family,
    family_version: identity.familyVersion,
    source_id: generated ? identity.sourceId! : null,
    base_digest: generated ? identity.baseDigest ?? null : null,
    extension_digest: generated ? digest : null,
    descriptor_digest: digest,
    rows_digest: registeredRowsDigest(registeredRowsOf(schema, metamodelName)),
    descriptor: canonicalJson(descriptor),
  };
}

/** Write `record` unless a record with its schema ID exists; identities are immutable. */
export async function ensureSchemaRecord(db: Pick<IDbModule, 'runQuery'>, record: SchemaRecord): Promise<void> {
  const rows = await db.runQuery(
    `MATCH (s:RIA_META_Schema) WHERE s.schema_id = $id RETURN s.schema_id AS id`,
    { id: record.schema_id },
  );
  if (rows.length > 0) return;
  await db.runQuery(
    `CREATE (:RIA_META_Schema {
      schema_id: $schema_id, encoding: $encoding, kind: $kind, owner_importer: $owner_importer,
      family: $family, family_version: $family_version, source_id: $source_id,
      base_digest: $base_digest, extension_digest: $extension_digest,
      descriptor_digest: $descriptor_digest, rows_digest: $rows_digest, descriptor: $descriptor
    })`,
    { ...record },
  );
}

/**
 * Queries returning every schema ID something still needs (proposal §5,
 * retention follows references): a metamodel row binding it and a retained
 * import run that wrote it. Staged and recovery generations (WP10/WP12) and
 * saved artifacts that pin a schema (WP30) add their queries here.
 */
export const SCHEMA_REFERENCE_QUERIES: readonly string[] = [
  `MATCH (m:RIA_META_Metamodel) WHERE m.schema_id IS NOT NULL RETURN DISTINCT m.schema_id AS id`,
  `MATCH (r:RIA_SRC_ImportRun) WHERE r.schema_id IS NOT NULL RETURN DISTINCT r.schema_id AS id`,
];

/**
 * Delete the schema records nothing refers to any more. An absent namespace
 * binding alone does not release a record: the import runs that wrote it keep
 * it. Returns the deleted IDs.
 */
export async function collectUnreferencedSchemas(db: Pick<IDbModule, 'runQuery'>): Promise<string[]> {
  const all = await db.runQuery(`MATCH (s:RIA_META_Schema) RETURN s.schema_id AS id`);
  if (all.length === 0) return [];
  const referenced = new Set<string>();
  for (const query of SCHEMA_REFERENCE_QUERIES) {
    for (const row of await db.runQuery(query)) {
      if (row.id !== null && row.id !== undefined && row.id !== '') referenced.add(String(row.id));
    }
  }
  const unreferenced = all.map((row) => String(row.id ?? '')).filter((id) => id && !referenced.has(id));
  if (unreferenced.length > 0) {
    await db.runQuery(`MATCH (s:RIA_META_Schema) WHERE s.schema_id IN $ids DELETE s`, { ids: unreferenced });
  }
  return unreferenced;
}

function rowString(value: unknown): string {
  return value === null || value === undefined ? '' : String(value);
}

/**
 * Why rebinding the stored row to `record` would be wrong, or `null` when
 * it may be rebound. A row without an identity or with a legacy one is
 * adopted (the metamodels shipped before WP9 are version 1 of their
 * families); a generated schema may change its extension within a version;
 * anything else under a known family version is a conflict.
 */
async function identityConflict(
  db: IDbModule,
  name: string,
  stored: Record<string, unknown>,
  identity: MetamodelIdentityInput,
  record: SchemaRecord,
): Promise<string | null> {
  const storedOwner = rowString(stored.owner);
  const storedFamily = rowString(stored.family);
  const storedVersion = stored.familyVersion === null || stored.familyVersion === undefined ? null : Number(stored.familyVersion);
  if (storedOwner && storedOwner !== identity.ownerImporterId) {
    return `registered metamodel '${name}' belongs to importer ${storedOwner}, not ${identity.ownerImporterId}`;
  }
  if (storedFamily && storedFamily !== identity.family) {
    return `registered metamodel '${name}' is family ${storedFamily}, not ${identity.family}`;
  }
  if (storedVersion !== null && storedVersion !== identity.familyVersion) {
    return `registered metamodel '${name}' is version ${storedVersion} of ${identity.family}, not version ${identity.familyVersion}`;
  }
  const storedId = rowString(stored.schemaId);
  if (!storedId) return null;
  const records = await db.runQuery(
    `MATCH (s:RIA_META_Schema) WHERE s.schema_id = $id
     RETURN s.kind AS kind, s.base_digest AS base, s.descriptor_digest AS digest`,
    { id: storedId },
  );
  const storedRecord = records[0];
  const kind = rowString(storedRecord?.kind);
  if (!storedRecord || kind === 'legacy') return null;
  if (identity.kind === 'generated') {
    const storedBase = rowString(storedRecord.base);
    if (storedBase && identity.baseDigest && storedBase !== identity.baseDigest) {
      return `metamodel ${identity.family} version ${identity.familyVersion} in this workspace has a different base descriptor ` +
        `(${storedBase.slice(0, 12)}) than importer ${identity.ownerImporterId} ships (${identity.baseDigest.slice(0, 12)}); ` +
        'a changed descriptor needs a new metamodel version';
    }
    return null;
  }
  // A pre-release descriptor of this version that its owner amended in place
  // (manifest `metamodel.supersedes`) is rebound, not refused. Owner, family
  // and version already matched above, so only the owning importer can
  // declare it, and only for its own family.
  if (identity.supersededDigests?.includes(rowString(storedRecord.digest))) return null;
  return `metamodel ${identity.family} version ${identity.familyVersion} in this workspace has a different descriptor ` +
    `(${rowString(storedRecord.digest).slice(0, 12)}) than importer ${identity.ownerImporterId} writes ` +
    `(${rowString(record.descriptor_digest).slice(0, 12)}); the importer is conflicted for this workspace. ` +
    'A changed descriptor needs a new metamodel version';
}

/** A namespace→metamodel binding that outlives the definition it points at. */
interface MetamodelBinding {
  namespace: string;
  edge: 'RIA_META_DEFINEDBY' | 'RIA_META_CATEGORIZEDBY';
}

async function restoreMetamodelBindings(
  db: IDbModule,
  metamodelName: string,
  bindings: MetamodelBinding[],
): Promise<void> {
  for (const { namespace, edge } of bindings) {
    await db.runQuery(
      `MATCH (ns:RIA_UNIV_Namespace), (mm:RIA_META_Metamodel)
       WHERE ns.name = '${e(namespace)}' AND mm.name = '${e(metamodelName)}'
         AND NOT EXISTS { MATCH (ns)-[:${edge}]->(mm) }
       CREATE (ns)-[:${edge}]->(mm)`,
    );
  }
}


// ---------------------------------------------------------------------------
// Namespace Replacement / Creation helpers
// ---------------------------------------------------------------------------

export interface CreateNamespaceParams {
  namespace: string;
  metamodel: string;
  /** Role assigned to the namespace node in the graph.
   *  - 'imported': regular imported namespace (default for importers).
   *  - 'authored': user-created namespace.
   *  - 'supervised_update_temp': temporary namespace used during a supervised
   *    update review; excluded from normal user-facing views and cleaned up
   *    automatically.
   *  - the other reserved roles (`RESERVED_NAMESPACE_ROLES`, plan WP10):
   *    staging and retired generations of an import publication.
   * A reserved role requires a reserved name and vice versa.
   */
  namespaceRole: 'imported' | 'authored' | 'supervised_update_temp' | 'import_staging' | 'import_retired';
  namespaceOwningApplication: string;
  replaceExisting?: boolean;
}

export async function replaceNamespace(db: IDbModule, namespace: string): Promise<void> {
  await deleteNamespaceCategorization(db, namespace);
  // A namespace that does not exist has nothing to delete.
  const engineNamespace = await findEngineNamespace(db, namespace);
  const nsRows = await db.runQuery(
    `MATCH (ns:RIA_UNIV_Namespace) WHERE ns.name = $ns RETURN count(ns) AS cnt`,
    { ns: namespace },
  );
  if (Number(nsRows[0]?.cnt ?? 0) === 0) {
    return;
  }

  const t0 = Date.now();
  writeProgress(`  [delete] Replacing namespace '${namespace}'...\n`);

  // Dependency-ordered deletion. Content is selected by engine namespace
  // (docs/knowledge/persistence/native-namespaces.md); cross-namespace records
  // and namespace relations carry names and stay name-selected.
  const sel = engineNamespace === null ? null : inNamespace(engineNamespace);
  const steps: [string, string, Record<string, unknown>?][] = [
    ...(sel === null ? [] : [
      ['INSTANCE_REL edges', `MATCH (:RIA_UNIV_ConceptInstance)-[r:RIA_UNIV_INSTANCE_REL ${sel}]->(:RIA_UNIV_ConceptInstance) DELETE r`],
      ['RelationshipInstances', `MATCH (ri:RIA_UNIV_RelationshipInstance ${sel}) DELETE ri`],
      ['CROSSNS edges', `MATCH (a:RIA_UNIV_ConceptInstance)-[r:RIA_UNIV_CROSSNS_INSTANCE_REL]->(b:RIA_UNIV_ConceptInstance)
        WHERE namespace(a) = $engine OR namespace(b) = $engine DELETE r`, { engine: engineNamespace }],
    ] as [string, string, Record<string, unknown>?][]),
    ['CrossNSRelInstances', `MATCH (x:RIA_UNIV_CrossNSRelationshipInstance) WHERE x.source_namespace = $ns OR x.target_namespace = $ns DELETE x`, { ns: namespace }],
    ...(sel === null ? [] : [
      ['ConceptInstances', `MATCH (ci:RIA_UNIV_ConceptInstance ${sel}) DETACH DELETE ci`],
    ] as [string, string, Record<string, unknown>?][]),
    ['NSR_SOURCE edges', `MATCH (nr:RIA_UNIV_NamespaceRelation)-[r:RIA_UNIV_NSR_SOURCE]->() WHERE nr.source_namespace = $ns OR nr.target_namespace = $ns DELETE r`, { ns: namespace }],
    ['NSR_TARGET edges', `MATCH (nr:RIA_UNIV_NamespaceRelation)-[r:RIA_UNIV_NSR_TARGET]->() WHERE nr.source_namespace = $ns OR nr.target_namespace = $ns DELETE r`, { ns: namespace }],
    ['NamespaceRelation nodes', `MATCH (nr:RIA_UNIV_NamespaceRelation) WHERE nr.source_namespace = $ns OR nr.target_namespace = $ns DELETE nr`, { ns: namespace }],
    ['Namespace node', `MATCH (ns:RIA_UNIV_Namespace) WHERE ns.name = $ns DETACH DELETE ns`, { ns: namespace }],
  ];

  for (let i = 0; i < steps.length; i++) {
    const [label, cypher, params] = steps[i];
    const t1 = Date.now();
    await db.runQuery(cypher, params);
    writeProgress(`  [delete] ${label} (${Date.now() - t1}ms)\n`);
    if (label === 'RelationshipInstances' || label === 'ConceptInstances') {
      const tc = Date.now();
      await db.checkpoint();
      writeProgress(`  [delete] checkpoint (${Date.now() - tc}ms)\n`);
    }
  }
  // Every member row is gone (category links were deleted first), so the
  // restrictive drop succeeds; a leftover would make it fail rather than
  // silently delete content.
  if (engineNamespace !== null) {
    await dropEngineNamespaceIfExists(db, engineNamespace);
  }

  await db.checkpoint();
  writeProgress(`  [delete] done (${Date.now() - t0}ms total)\n`);
}

export async function createOrReplaceNamespace(
  db: IDbModule,
  params: CreateNamespaceParams,
): Promise<void> {
  if (!params.namespace || params.namespace.trim().length === 0) {
    throw new Error('createOrReplaceNamespace: namespace must be non-empty');
  }
  if (!params.metamodel || params.metamodel.trim().length === 0) {
    throw new Error('createOrReplaceNamespace: metamodel must be non-empty');
  }
  // Reserved names and roles go together (plan WP10): a reserved namespace is
  // never imported or authored, and no user namespace carries a reserved role,
  // so readers that select by role and readers that test the name agree.
  if (isReservedNamespaceName(params.namespace) !== isReservedNamespaceRole(params.namespaceRole)) {
    throw new Error(
      isReservedNamespaceName(params.namespace)
        ? reservedNamespaceMessage(params.namespace)
        : `Namespace role '${params.namespaceRole}' is reserved for RiaCore's internal namespaces`,
    );
  }

  const mmRows = await db.runQuery(
    `MATCH (m:RIA_META_Metamodel) WHERE m.name = $name RETURN count(m) AS cnt`,
    { name: params.metamodel },
  );
  if (Number(mmRows[0]?.cnt ?? 0) === 0) {
    throw new Error(
      `Metamodel '${params.metamodel}' not found. Register it before creating the namespace.`,
    );
  }

  const nsRows = await db.runQuery(
    `MATCH (ns:RIA_UNIV_Namespace) WHERE ns.name = $ns RETURN count(ns) AS cnt`,
    { ns: params.namespace },
  );
  const exists = Number(nsRows[0]?.cnt ?? 0) > 0;

  if (exists && !params.replaceExisting) {
    throw new Error(`Namespace '${params.namespace}' already exists. Use overwrite: true to replace it.`);
  }

  // Snapshot RIA_UNIV_NamespaceConnection edges before the wipe.
  // replaceNamespace ends with DETACH DELETE on the Namespace node, which
  // implicitly removes all edges attached to it — including NamespaceConnection
  // (imported → authored) and RIA_META_CATEGORIZEDBY (imported → metamodel).
  // We capture these connections so they can be restored after the namespace
  // node is recreated.
  let connectedAuthoredNamespaces: string[] = [];
  // Views sourcing this namespace (RIA_UNIV_VIEW_SOURCE, view → namespace) are
  // attached to the namespace node too, so the same DETACH DELETE silently drops
  // them. The View node itself survives — it is a separate node with its own
  // VIEW_DEFINEDBY/VIEW_CATEGORIZEDBY edges — which leaves a view with zero
  // sources: an invalid state per docs/coreSpecs/RiaViews.md, and one that makes
  // the next store write a RIA_UNIV_View.json listing a view whose
  // RIA_UNIV_VIEW_SOURCE.json row has vanished. Snapshot and restore, exactly as
  // for the connection edges.
  let sourcingViews: string[] = [];
  if (exists) {
    const connRows = await db.runQuery(
      `MATCH (i:RIA_UNIV_Namespace {name: $ns})-[:RIA_UNIV_NamespaceConnection]->(a:RIA_UNIV_Namespace)
       RETURN a.name AS authoredNamespace`,
      { ns: params.namespace },
    );
    connectedAuthoredNamespaces = connRows
      .map(r => String(r.authoredNamespace ?? ''))
      .filter(n => n.length > 0);

    const viewRows = await db.runQuery(
      `MATCH (v:RIA_UNIV_View)-[:RIA_UNIV_VIEW_SOURCE]->(i:RIA_UNIV_Namespace {name: $ns})
       RETURN DISTINCT v.name AS viewName`,
      { ns: params.namespace },
    );
    sourcingViews = viewRows
      .map(r => String(r.viewName ?? ''))
      .filter(n => n.length > 0);

    await replaceNamespace(db, params.namespace);
  }

  await createNamespaceRecord(db, {
    name: params.namespace,
    metamodel: params.metamodel,
    role: params.namespaceRole,
    owningApplication: params.namespaceOwningApplication,
  });

  await db.runQuery(
    `MATCH (n:RIA_UNIV_Namespace), (m:RIA_META_Metamodel)
     WHERE n.name = '${e(params.namespace)}' AND m.name = '${e(params.metamodel)}'
     CREATE (n)-[:RIA_META_DEFINEDBY]->(m)`,
  );

  // Restore RIA_UNIV_NamespaceConnection edges and derived RIA_META_CATEGORIZEDBY
  // edges that were deleted by the DETACH DELETE of the old namespace node.
  for (const authoredNs of connectedAuthoredNamespaces) {
    // Verify the authored namespace still exists (it should, but guard defensively).
    const authoredNsRows = await db.runQuery(
      `MATCH (a:RIA_UNIV_Namespace {name: $ns}) RETURN count(a) AS cnt`,
      { ns: authoredNs },
    );
    if (Number(authoredNsRows[0]?.cnt ?? 0) === 0) continue;

    // Re-create the NamespaceConnection edge (imported → authored).
    await db.runQuery(
      `MATCH (i:RIA_UNIV_Namespace), (a:RIA_UNIV_Namespace)
       WHERE i.name = '${e(params.namespace)}' AND a.name = '${e(authoredNs)}'
       CREATE (i)-[:RIA_UNIV_NamespaceConnection]->(a)`,
    );

    // Re-create the derived RIA_META_CATEGORIZEDBY edge (imported → authored metamodel).
    // Resolve the authored metamodel via RIA_META_DEFINEDBY, falling back to ns.metamodel.
    const mmRows = await db.runQuery(
      `MATCH (a:RIA_UNIV_Namespace {name: $ns})
       OPTIONAL MATCH (a)-[:RIA_META_DEFINEDBY]->(mm:RIA_META_Metamodel)
       RETURN coalesce(mm.name, a.metamodel) AS metamodelName`,
      { ns: authoredNs },
    );
    if (mmRows.length > 0 && mmRows[0].metamodelName) {
      const authoredMm = String(mmRows[0].metamodelName);
      // Idempotent: only create when absent (multiple authored NSes may share the same metamodel).
      const catRows = await db.runQuery(
        `MATCH (i:RIA_UNIV_Namespace {name: $ns})-[:RIA_META_CATEGORIZEDBY]->(mm:RIA_META_Metamodel {name: $mm})
         RETURN count(*) AS cnt`,
        { ns: params.namespace, mm: authoredMm },
      );
      if (Number(catRows[0]?.cnt ?? 0) === 0) {
        await db.runQuery(
          `MATCH (ns:RIA_UNIV_Namespace), (mm:RIA_META_Metamodel)
           WHERE ns.name = '${e(params.namespace)}' AND mm.name = '${e(authoredMm)}'
           CREATE (ns)-[:RIA_META_CATEGORIZEDBY]->(mm)`,
        );
      }
    }
  }

  // Restore RIA_UNIV_VIEW_SOURCE edges (view → this namespace) removed by the
  // DETACH DELETE. A view may source several namespaces, so re-create only the
  // edge to this one; the rest were never attached to the deleted node.
  for (const viewName of sourcingViews) {
    // The view may have been deleted in the meantime (e.g. a cascade from another
    // namespace deletion), so guard rather than assume it is still there.
    const viewRows = await db.runQuery(
      `MATCH (v:RIA_UNIV_View {name: $name}) RETURN count(v) AS cnt`,
      { name: viewName },
    );
    if (Number(viewRows[0]?.cnt ?? 0) === 0) continue;

    await db.runQuery(
      `MATCH (v:RIA_UNIV_View), (ns:RIA_UNIV_Namespace)
       WHERE v.name = '${e(viewName)}' AND ns.name = '${e(params.namespace)}'
       CREATE (v)-[:RIA_UNIV_VIEW_SOURCE]->(ns)`,
    );
  }
}


// ---------------------------------------------------------------------------
// SourceMaster Upsert
// ---------------------------------------------------------------------------

export async function upsertSource(
  db: IDbModule,
  params: BeginSessionParams,
  configData?: ImporterConfigEnvelope,
): Promise<string> {
  const sourceId = sourceIdFor(params.sourceType, params.namespace);
  const now = new Date().toISOString();
  const existing = await db.runQuery(
    `MATCH (s:RIA_SRC_Source) WHERE s.source_id = $sourceId RETURN s.config AS config`,
    { sourceId },
  );
  const configJson = mergeSourceConfigMeta(existing[0]?.config, {
    configPath: params.configPath,
    configDigest: params.configDigest,
    metamodelDigest: params.metamodelDigest,
    configDirty: true,
    // The schema snapshot belongs to the stored configuration, so it is only
    // replaced together with `config_data`.
    propertySchema: configData !== undefined && !(params.preserveStoredConfigData && existing.length > 0)
      ? params.propertySchema
      : undefined,
  });
  // When preserveStoredConfigData is set and the source already exists,
  // do NOT overwrite config_data — the canonical project_dir (pointing to
  // the real source location, not a temporary checkout) must be preserved.
  const shouldUpdateConfigData = configData !== undefined && !params.preserveStoredConfigData;
  const configDataJson = shouldUpdateConfigData ? JSON.stringify(configData) : undefined;

  if (existing.length > 0) {
    // Update existing source.  Config_data is only updated when not in
    // preserve mode (i.e. not a git-ref branch import with a temp checkout dir).
    const configDataSet = configDataJson ? `, s.config_data = '${e(configDataJson)}'` : '';
    await db.runQuery(
      `MATCH (s:RIA_SRC_Source) WHERE s.source_id = '${e(sourceId)}'
       SET s.importer_version = '${e(params.importerVersion)}',
           s.target_metamodel = '${e(params.metamodel)}',
           s.config = '${e(configJson)}',
           s.updated_at = '${e(now)}'${configDataSet}`,
    );
  } else {
    // Create new source — always write config_data here regardless of
    // preserveStoredConfigData because there is no existing record to preserve.
    const newConfigDataJson = configData ? JSON.stringify(configData) : undefined;
    const configDataProp = newConfigDataJson ? `config_data: '${e(newConfigDataJson)}',` : '';
    await db.runQuery(
      `CREATE (:RIA_SRC_Source {
        source_id: '${e(sourceId)}',
        name: '${e(params.sourceName)}',
        source_type: '${e(params.sourceType)}',
        target_namespace: '${e(params.namespace)}',
        target_metamodel: '${e(params.metamodel)}',
        importer_version: '${e(params.importerVersion)}',
        config: '${e(configJson)}',
        ${configDataProp}
        created_at: '${e(now)}',
        updated_at: '${e(now)}'
      })`,
    );
  }

  // Ensure TARGETS_NS edge exists (idempotent)
  const edgeRows = await db.runQuery(
    `MATCH (s:RIA_SRC_Source)-[:RIA_SRC_TARGETS_NS]->(ns:RIA_UNIV_Namespace)
     WHERE s.source_id = $sourceId RETURN count(*) AS cnt`,
    { sourceId },
  );
  if (Number(edgeRows[0]?.cnt ?? 0) === 0) {
    const nsRows = await db.runQuery(
      `MATCH (ns:RIA_UNIV_Namespace) WHERE ns.name = $ns RETURN count(ns) AS cnt`,
      { ns: params.namespace },
    );
    if (Number(nsRows[0]?.cnt ?? 0) > 0) {
      await db.runQuery(
        `MATCH (s:RIA_SRC_Source), (ns:RIA_UNIV_Namespace)
         WHERE s.source_id = '${e(sourceId)}' AND ns.name = '${e(params.namespace)}'
         CREATE (s)-[:RIA_SRC_TARGETS_NS]->(ns)`,
      );
    }
  }

  return sourceId;
}


// ---------------------------------------------------------------------------
// Factory
// ---------------------------------------------------------------------------

/**
 * The core's import write contract. Importers no longer receive it: since
 * plan WP6 they send batches over `ria-importer/1`, and the host session
 * feeds them to an `ImportBatchWriter`.
 */
export interface IImportWriteService {
  beginSession(params: BeginSessionParams): Promise<ImportSession>;
  bulkCreateConcepts(session: ImportSession, items: ConceptBatch[]): Promise<NodeIdMap>;
  bulkCreateRelationships(session: ImportSession, items: RelationshipBatch[]): Promise<number>;
  completeSession(session: ImportSession, stats: ImportStats): Promise<void>;
  abortSession(session: ImportSession, error: string): Promise<void>;
}

/** What one consumed batch wrote. */
export interface BatchWriteReceipt { written: number; dropped: number }

/**
 * Writes the batches of one session as they stream in, one protocol frame
 * at a time. With a validator (plan WP8), each frame is checked at the
 * boundary first and only accepted items are written; a validator that
 * throws (threshold exceeded) fails the frame and with it the run. The
 * stable-path lookup of relationship endpoints is the stable path → node ID
 * map the concept writes returned, so no frame re-reads the namespace. The
 * semantics match `bulkCreateConcepts` and `bulkCreateRelationships` called
 * once each.
 */
export interface ImportBatchWriter {
  writeConcepts(batch: ConceptBatch): Promise<BatchWriteReceipt>;
  writeRelationships(batch: RelationshipBatch): Promise<BatchWriteReceipt>;
  /** Distinct stable paths written, as `bulkCreateConcepts`'s map size reports. */
  readonly conceptsCreated: number;
  readonly relationshipsCreated: number;
}

/**
 * Extended write service interface that adds metamodel registration and the
 * streaming batch writer used by the orchestration layer.
 */
export interface IImportWriteServiceExt extends IImportWriteService {
  /**
   * A writer for the batches of `session`, fed by the importer host session.
   * Items are checked by `validator` before they are written.
   */
  openBatchWriter(session: ImportSession, validator?: BatchValidator): ImportBatchWriter;
  /**
   * Register a metamodel from a parsed LinkML schema.
   *
   * Idempotent for an unchanged schema, and version-aware for a changed one:
   * a metamodel already registered at a different version is re-registered.
   */
  registerMetamodelFromSchema(
    schema: LinkMLSchema,
    metamodelName: string,
    /**
     * Importer-owned registrations (plan WP9) bind an immutable schema
     * identity; a changed descriptor under a known static version throws
     * {@link MetamodelConflictError}. Without it (built-in and profile
     * metamodels) registration is keyed by the LinkML version string, as
     * before.
     */
    identity?: MetamodelIdentityInput,
    options?: MetamodelRegistrationOptions,
  ): Promise<MetamodelRegistration>;
}

export interface ImportWriteServiceOptions {
  /** Awaited before each concept or relationship chunk, including streamed batches. */
  beforeChunk?: (session: ImportSession) => Promise<void>;
}

export function createImportWriteService(dbModule: IDbModule, options: ImportWriteServiceOptions = {}): IImportWriteServiceExt {
  // The session namespace's engine namespace, which every row and intra edge
  // of the session is a member of (docs/knowledge/persistence/native-namespaces.md).
  // Resolved once per write call or batch writer, never per row: the session
  // namespace was (re)created when the session began and keeps its engine
  // namespace until it is replaced or deleted.
  function sessionEngineNamespace(session: ImportSession): Promise<string> {
    return requireEngineNamespace(dbModule, session.namespace);
  }

  // Concept rows, created in chunks in the session namespace. Returns the
  // stable-path map and the row count.
  async function insertConcepts(
    session: ImportSession,
    engineNamespace: string,
    batches: ConceptBatch[],
    finalNewline = true,
  ): Promise<{ nodeIdMap: Map<string, number>; rows: number }> {
    const sel = inNamespace(engineNamespace);
    const nodeIdMap: Map<string, number> = new Map();
    let rowCount = 0;
    let totalInserted = 0;
    const totalItems = batches.reduce((s, b) => s + b.items.length, 0);
    for (const batch of batches) {
      const items = batch.items;
      for (let offset = 0; offset < items.length; offset += CHUNK_SIZE) {
        await options.beforeChunk?.(session);
        const chunk = items.slice(offset, offset + CHUNK_SIZE);
        const t0 = Date.now();

        const listItems = chunk.map(item => {
          // The core copies the stable path into `attributes.stable_path`
          // itself (plan WP8): endpoint resolution keys on it, so a mapper that
          // left it out used to lose every edge of the node silently.
          const attrsJson = e(JSON.stringify({ ...item.attributes, stable_path: item.stablePath }));
          return `{concept: '${e(batch.concept)}', attributes: '${attrsJson}', stable_path: '${e(item.stablePath)}'}`;
        });

        const rows = await dbModule.runQuery(
          `UNWIND [${listItems.join(', ')}] AS item
           CREATE (ci:RIA_UNIV_ConceptInstance {
             concept: item.concept,
             metamodel: '${e(session.metamodel)}',
             attributes: item.attributes
           } ${sel})
           RETURN item.stable_path AS stable_path, ci.node_id AS node_id`,
        );

        rowCount += rows.length;
        for (const row of rows) {
          if (row.node_id != null && row.stable_path != null) {
            nodeIdMap.set(String(row.stable_path), Number(row.node_id));
          }
        }
        totalInserted += chunk.length;
        const elapsed = Date.now() - t0;
        writeProgress(`\r  [concepts] ${totalInserted}/${totalItems} (${batch.concept} +${chunk.length} in ${elapsed}ms)   `);
      }
    }
    if (finalNewline) writeProgress('\n');
    return { nodeIdMap, rows: rowCount };
  }

  // stablePath → node_id of every concept instance of the session namespace.
  async function loadStablePathMap(engineNamespace: string): Promise<Map<string, number>> {
    // Build stablePath → node_id map from all ConceptInstances in this namespace.
    const ciRows = await dbModule.runQuery(
      `MATCH (ci:RIA_UNIV_ConceptInstance ${inNamespace(engineNamespace)})
       RETURN ci.node_id AS node_id, ci.attributes AS attributes`,
    );

    const stablePathMap = new Map<string, number>();
    for (const row of ciRows) {
      try {
        const attrs = JSON.parse(String(row.attributes ?? '{}'));
        if (attrs.stable_path) stablePathMap.set(String(attrs.stable_path), Number(row.node_id));
      } catch { /* skip */ }
    }

    return stablePathMap;
  }

  // Relationship rows whose endpoints resolve through stablePathMap.
  async function insertRelationships(
    session: ImportSession,
    engineNamespace: string,
    batches: RelationshipBatch[],
    stablePathMap: Map<string, number>,
    finalNewline = true,
  ): Promise<{ created: number }> {
    const sel = inNamespace(engineNamespace);
    let totalCreated = 0;
    for (const batch of batches) {
      const resolved = batch.items.flatMap(item => {
        const src = stablePathMap.get(item.sourceStablePath);
        const tgt = stablePathMap.get(item.targetStablePath);
        if (src === undefined || tgt === undefined) return [];
        return [{ src, tgt, attributes: item.attributes ?? {} }];
      });

      if (resolved.length === 0) continue;

      let totalRelInserted = 0;
      for (let offset = 0; offset < resolved.length; offset += CHUNK_SIZE) {
        await options.beforeChunk?.(session);
        const chunk = resolved.slice(offset, offset + CHUNK_SIZE);
        const t0 = Date.now();

        // Step 1: bulk-create RelationshipInstance nodes.
        //
        // The rows travel as a `$rows` parameter rather than inlined into the
        // statement text. Inlining made every chunk a fresh multi-KB statement
        // to parse and plan, which dominated the write: measured at about
        // 4.6ms per relationship on a real CGraph import, against roughly
        // 95us per relationship for the parameterized path.
        //
        // Edge attributes travel through the same rows as concept attributes
        // do. They were previously hard-coded to '{}', which silently dropped
        // every value an importer put on a relationship — the SDK declares
        // RelationshipBatch.items[].attributes, so callers reasonably assumed
        // it was persisted.
        const createRows = await dbModule.runQuery(
          `UNWIND $rows AS item
           CREATE (ri:RIA_UNIV_RelationshipInstance {
             relationship: $relationship,
             metamodel: $metamodel,
             source_node_id: item.src,
             target_node_id: item.tgt,
             attributes: item.attributes
           } ${sel})
           RETURN ri.edge_id AS edge_id,
                  ri.source_node_id AS src,
                  ri.target_node_id AS tgt`,
          {
            rows: chunk.map(r => ({
              src: r.src,
              tgt: r.tgt,
              attributes: JSON.stringify(r.attributes),
            })),
            relationship: batch.relationship,
            metamodel: session.metamodel,
          },
        );

        // Step 2: create INSTANCE_REL graph edges through the shared helper,
        // which owns the statement shape and its batching; the edges are
        // members of the session namespace like their endpoints. See
        // createInstanceRelEdges for why each endpoint is resolved in its own
        // keyed MATCH and why that shape is RiaGraph-only.
        await createInstanceRelEdges(
          createRows.map(r => ({
            source_node_id: Number(r.src),
            target_node_id: Number(r.tgt),
            edge_id: Number(r.edge_id),
            relationship: batch.relationship,
            metamodel: session.metamodel,
          })),
          dbModule,
          engineNamespace,
        );

        totalCreated += createRows.length;
        totalRelInserted += createRows.length;
        writeProgress(`\r  [relationships] ${batch.relationship} +${totalRelInserted} (${Date.now() - t0}ms)   `);
      }
    }
    if (finalNewline) writeProgress('\n');
    return { created: totalCreated };
  }

  return {
    // -----------------------------------------------------------------
    // registerMetamodelFromSchema (extended, not part of SDK interface)
    // -----------------------------------------------------------------
    async registerMetamodelFromSchema(
      schema: LinkMLSchema,
      metamodelName: string,
      identity?: MetamodelIdentityInput,
      options?: MetamodelRegistrationOptions,
    ): Promise<MetamodelRegistration> {
      // Returns the rows rather than a count, so the stored version comes back
      // in the same round trip that answers whether it is registered at all.
      const mmRows = await dbModule.runQuery(
        `MATCH (m:RIA_META_Metamodel) WHERE m.name = $name
         RETURN m.version AS version, m.schema_id AS schemaId, m.family AS family,
                m.family_version AS familyVersion, m.owner_importer AS owner`,
        { name: metamodelName },
      );
      const schemaVersion = schema.version ?? '1.0.0';

      if (identity) {
        const record = schemaRecordFor(schema, metamodelName, identity);
        const rowIdentity: MetamodelRowIdentity = {
          schemaId: record.schema_id,
          family: identity.family,
          familyVersion: identity.familyVersion,
          ownerImporterId: identity.ownerImporterId,
        };
        let action: MetamodelRegistration['action'];
        if (mmRows.length === 0) {
          await registerMetamodel(dbModule, schema, metamodelName, rowIdentity);
          action = 'registered';
        } else if (rowString(mmRows[0].schemaId) === record.schema_id) {
          // Same identity. Presentation and prose (descriptions, rendering)
          // are not part of it; a changed LinkML version string still
          // rewrites them, as before WP9.
          action = rowString(mmRows[0].version) === schemaVersion ? 'unchanged' : 'refreshed';
        } else {
          const conflict = await identityConflict(dbModule, metamodelName, mmRows[0], identity, record);
          if (conflict) throw new MetamodelConflictError(conflict);
          action = 'rebound';
        }
        if ((action === 'refreshed' || action === 'rebound') && options?.deferRewrite) {
          return { name: metamodelName, schemaId: record.schema_id, action, deferred: true };
        }
        if (action === 'refreshed' || action === 'rebound') {
          writeProgress(
            `  [metamodel] ${action === 'rebound' ? 'Rebinding' : 'Refreshing'} '${metamodelName}' ` +
            `(${identity.family} version ${identity.familyVersion})\n`,
          );
          const bindings = await unregisterMetamodel(dbModule, metamodelName);
          await registerMetamodel(dbModule, schema, metamodelName, rowIdentity);
          await restoreMetamodelBindings(dbModule, metamodelName, bindings);
        }
        await ensureSchemaRecord(dbModule, record);
        if (action === 'rebound') await collectUnreferencedSchemas(dbModule);
        return { name: metamodelName, schemaId: record.schema_id, action };
      }

      if (mmRows.length > 0) {
        const storedVersion = String(mmRows[0]?.version ?? '');
        if (storedVersion === schemaVersion) {
          // Already registered at this version — idempotent (Req 1.2, 4.5)
          return { name: metamodelName, schemaId: rowString(mmRows[0]?.schemaId) || null, action: 'unchanged' };
        }
        // Registration is CREATE-only, so an existing definition is not
        // updated in place — it is removed and written again. Without this a
        // schema addition could never reach a workspace that had already
        // imported once: the metamodel would keep the shape it was first
        // registered with, and a slot added later would have no
        // RIA_META_Relationship row and therefore no is_containment, so the
        // edges would import and the tree would still show their targets as
        // roots. Instance data is unaffected; see unregisterMetamodel.
        writeProgress(
          `  [metamodel] Re-registering '${metamodelName}': ` +
          `${storedVersion || '(no version)'} → ${schemaVersion}\n`,
        );
        const bindings = await unregisterMetamodel(dbModule, metamodelName);
        await registerMetamodel(dbModule, schema, metamodelName);
        await restoreMetamodelBindings(dbModule, metamodelName, bindings);
        return { name: metamodelName, schemaId: null, action: 'refreshed' };
      }

      await registerMetamodel(dbModule, schema, metamodelName);
      return { name: metamodelName, schemaId: null, action: 'registered' };
    },

    // -----------------------------------------------------------------
    // beginSession
    // -----------------------------------------------------------------
    async beginSession(params: BeginSessionParams): Promise<ImportSession> {
      // Validate required fields (Req 1.7)
      if (!params.namespace || params.namespace.trim().length === 0) {
        throw new Error('beginSession: namespace must be non-empty');
      }
      if (!params.metamodel || params.metamodel.trim().length === 0) {
        throw new Error('beginSession: metamodel must be non-empty');
      }

      // Step 1: Verify metamodel exists (Req 1.2)
      // The orchestration layer must call registerMetamodelFromSchema() first.
      const mmRows = await dbModule.runQuery(
        `MATCH (m:RIA_META_Metamodel) WHERE m.name = $name RETURN count(m) AS cnt`,
        { name: params.metamodel },
      );
      if (Number(mmRows[0]?.cnt ?? 0) === 0) {
        throw new Error(
          `Metamodel '${params.metamodel}' not found. ` +
          `Register it via registerMetamodelFromSchema() before calling beginSession().`,
        );
      }

      // Step 2: Replace and recreate namespace with explicit lifecycle metadata
      await createOrReplaceNamespace(dbModule, {
        namespace: params.namespace,
        metamodel: params.metamodel,
        namespaceRole: params.namespaceRole,
        namespaceOwningApplication: params.namespaceOwningApplication,
        replaceExisting: true,
      });

      // Step 4: Upsert SourceMaster Source (Req 15.1)
      const sourceId = await upsertSource(dbModule, params, params.configData);

      // Step 5: Create ImportRun record (Req 15.2)
      const runId = crypto.randomUUID();
      const startedAt = new Date().toISOString();

      await dbModule.runQuery(
        `CREATE (:RIA_SRC_ImportRun {
          run_id: '${e(runId)}',
          source_id: '${e(sourceId)}',
          status: 'running',
          started_at: '${e(startedAt)}',
          completed_at: '',
          stats: '',
          triggered_by: '${e(params.triggeredBy)}'${params.schemaId ? `,
          schema_id: '${e(params.schemaId)}'` : ''}
        })`,
      );

      // Step 5b: Snapshot config_data onto the ImportRun node (Req 2.1)
      const srcRows = await dbModule.runQuery(
        `MATCH (s:RIA_SRC_Source) WHERE s.source_id = '${e(sourceId)}' RETURN s.config_data AS config_data`,
      );
      const configSnapshot = srcRows[0]?.config_data ? String(srcRows[0].config_data) : '';
      if (configSnapshot) {
        await dbModule.runQuery(
          `MATCH (r:RIA_SRC_ImportRun) WHERE r.run_id = '${e(runId)}'
           SET r.config_snapshot = '${e(configSnapshot)}'`,
        );
      }

      // Link ImportRun → Source
      await dbModule.runQuery(
        `MATCH (r:RIA_SRC_ImportRun), (s:RIA_SRC_Source)
         WHERE r.run_id = '${e(runId)}' AND s.source_id = '${e(sourceId)}'
         CREATE (r)-[:RIA_SRC_RUN_FOR]->(s)`,
      );

      return {
        sessionId: runId,
        runId,
        sourceId,
        namespace: params.namespace,
        metamodel: params.metamodel,
        startedAt,
        triggeredBy: params.triggeredBy,
      };
    },

    // -----------------------------------------------------------------
    // bulkCreateConcepts
    // -----------------------------------------------------------------
    async bulkCreateConcepts(
      session: ImportSession,
      batches: ConceptBatch[],
    ): Promise<NodeIdMap> {
      return (await insertConcepts(session, await sessionEngineNamespace(session), batches)).nodeIdMap;
    },

    // -----------------------------------------------------------------
    // bulkCreateRelationships
    // -----------------------------------------------------------------
    async bulkCreateRelationships(
      session: ImportSession,
      batches: RelationshipBatch[],
    ): Promise<number> {
      const engineNamespace = await sessionEngineNamespace(session);
      const stablePathMap = await loadStablePathMap(engineNamespace);
      return (await insertRelationships(session, engineNamespace, batches, stablePathMap)).created;
    },

    openBatchWriter(session: ImportSession, validator?: BatchValidator): ImportBatchWriter {
      let relationshipsCreated = 0;
      // stable path → node ID of every concept this session wrote. The
      // namespace was replaced when the session began, so this is the whole
      // namespace; a later duplicate wins, as a re-read of the namespace did.
      const stablePathMap = new Map<string, number>();
      // Resolved at the first write and reused by every later batch.
      let resolved: Promise<string> | null = null;
      const engine = (): Promise<string> => (resolved ??= sessionEngineNamespace(session));
      return {
        async writeConcepts(batch) {
          const items = validator ? validator.acceptConcepts(batch) : batch.items;
          const { nodeIdMap, rows } = items.length > 0
            ? await insertConcepts(session, await engine(), [{ concept: batch.concept, items }], false)
            : { nodeIdMap: new Map<string, number>(), rows: 0 };
          for (const [key, nodeId] of nodeIdMap) stablePathMap.set(key, nodeId);
          return { written: rows, dropped: batch.items.length - rows };
        },
        async writeRelationships(batch) {
          const items = validator ? validator.acceptRelationships(batch) : batch.items;
          const { created } = items.length > 0
            ? await insertRelationships(session, await engine(), [{ relationship: batch.relationship, items }], stablePathMap, false)
            : { created: 0 };
          relationshipsCreated += created;
          return { written: created, dropped: batch.items.length - created };
        },
        get conceptsCreated() { return stablePathMap.size; },
        get relationshipsCreated() { return relationshipsCreated; },
      };
    },

    // -----------------------------------------------------------------
    // completeSession
    // -----------------------------------------------------------------
    async completeSession(
      session: ImportSession,
      stats: ImportStats,
    ): Promise<void> {
      const completedAt = new Date().toISOString();
      const statsJson = JSON.stringify(stats);

      await dbModule.runQuery(
        `MATCH (r:RIA_SRC_ImportRun) WHERE r.run_id = '${e(session.runId)}'
         SET r.status = 'completed',
             r.completed_at = '${e(completedAt)}',
             r.stats = '${e(statsJson)}'`,
      );

      await updateSourceConfigMeta(dbModule, session.sourceId, {
        configDirty: false,
        lastAppliedAt: completedAt,
      });

      // Checkpoint DB (Req 1.5)
      await dbModule.checkpoint();
    },

    // -----------------------------------------------------------------
    // abortSession
    // -----------------------------------------------------------------
    async abortSession(
      session: ImportSession,
      error: string,
    ): Promise<void> {
      const completedAt = new Date().toISOString();

      await dbModule.runQuery(
        `MATCH (r:RIA_SRC_ImportRun) WHERE r.run_id = '${e(session.runId)}'
         SET r.status = 'failed',
             r.completed_at = '${e(completedAt)}',
             r.stats = '${e(JSON.stringify({ error: error }))}'`,
      );

      await updateSourceConfigMeta(dbModule, session.sourceId, {
        configDirty: true,
      });

      // Checkpoint to ensure the failed-run record is durably written and
      // the DB is in a consistent state for subsequent queries.
      try {
        await dbModule.checkpoint();
      } catch {
        // Best-effort — a checkpoint failure here is non-fatal; the run
        // is already marked failed in the write-ahead log.
      }
    },
  };
}
