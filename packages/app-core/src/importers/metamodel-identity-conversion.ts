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
 * metamodel-identity-conversion.ts — the load-time conversion of bare
 * metamodel names to schema identities (importer plug-in plan WP9).
 *
 * Snapshots before schema 1.7.0 bind namespaces and instances to a bare
 * registered name (`<family>` or the per-namespace name of a generated
 * schema) and store no descriptor. The metamodels shipped then are version 1
 * of their families (proposal §5), so each importer-owned row is converted to
 * version 1 of the family its name belongs to:
 *
 *   - when the stored rows are exactly what registering the package's version 1
 *     descriptor writes (same registered-rows digest), the row binds that
 *     descriptor's real `schemaId` and the record keeps the descriptor;
 *   - otherwise (an older descriptor, or any generated schema, whose extension
 *     is not stored) the row binds a *legacy* identity computed from its
 *     stored rows. The rows themselves are the durable form of that schema.
 *     The next run that keeps version 1 adopts the package's descriptor in
 *     place, as a changed LinkML version did before WP9.
 *
 * Rows no installed importer owns are left without identity: built-in and
 * profile metamodels, which are not importer metamodels, and the rows of an
 * importer that is not installed, which cannot be told apart from them. They
 * are converted at the first open where their importer is installed.
 * Like the configuration conversion of WP3 this runs at every workspace open,
 * in the database only; the identities reach `ria-data/` with the next store.
 * Idempotent: a row with an identity is never touched again.
 */

import type { IDbModule } from '../db/db-module.js';
import type { IImporterCatalog, ImporterCatalogEntry } from './importer-catalog.js';
import { createImporterCatalog } from './importer-catalog.js';
import {
  collectUnreferencedSchemas,
  ensureSchemaRecord,
  registeredRowsOf,
  schemaRecordFor,
  type SchemaRecord,
} from './import-write-service.js';
import { parseLinkMLSchema } from './linkml-parser.js';
import { computeLegacySchemaId, registeredRowsDigest, type RegisteredMetamodelRows } from './schema-identity.js';

export interface MetamodelIdentityConversion {
  converted: Array<{ name: string; schemaId: string; kind: SchemaRecord['kind'] }>;
  /** Importer-like rows that could not be converted, with the reason. */
  skipped: Array<{ name: string; reason: string }>;
  /** Schema records released because nothing refers to them any more. */
  collected: string[];
}

type Db = Pick<IDbModule, 'runQuery'>;

/** The catalog entry whose metamodel family a registered name belongs to. */
export function ownerOfRegisteredName(catalog: IImporterCatalog, name: string): ImporterCatalogEntry | null {
  for (const entry of catalog.list()) {
    const mm = entry.manifest.metamodel;
    if (name === mm.name || mm.aliases?.includes(name)) return entry;
    if (mm.registeredName === 'per-namespace' && name.startsWith(`${mm.name}_`) && name.length > mm.name.length + 1) return entry;
  }
  return null;
}

/** The semantic columns of the meta rows stored for `name`. */
export async function storedRegisteredRows(db: Db, name: string): Promise<RegisteredMetamodelRows> {
  const concepts = await db.runQuery(
    `MATCH (c:RIA_META_Concept) WHERE c.metamodel = $name RETURN c.name AS name, c.is_abstract AS isAbstract`,
    { name },
  );
  const subtypes = await db.runQuery(
    `MATCH (c:RIA_META_Concept)-[:RIA_META_CONCEPT_SUBTYPEOF]->(p:RIA_META_Concept)
     WHERE c.metamodel = $name RETURN c.name AS child, p.name AS parent`,
    { name },
  );
  const attributes = await db.runQuery(
    `MATCH (a:RIA_META_NodeAttribute) WHERE a.metamodel = $name
     RETURN a.concept AS concept, a.name AS name, a.required AS required, a.attribute_type AS type,
            a.multiplicity AS multiplicity, a.is_identity AS isIdentity`,
    { name },
  );
  const relationships = await db.runQuery(
    `MATCH (r:RIA_META_Relationship) WHERE r.metamodel = $name
     RETURN r.name AS name, r.source_concept AS src, r.target_concept AS tgt, r.is_containment AS containment`,
    { name },
  );
  const str = (v: unknown): string => (v === null || v === undefined ? '' : String(v));
  return {
    concepts: concepts.map((r) => ({ name: str(r.name), is_abstract: r.isAbstract === true })),
    subtypes: subtypes.map((r) => ({ child: str(r.child), parent: str(r.parent) })),
    attributes: attributes.map((r) => ({
      concept: str(r.concept), name: str(r.name), required: r.required === true,
      attribute_type: str(r.type), multiplicity: str(r.multiplicity), is_identity: r.isIdentity === true,
    })),
    relationships: relationships.map((r) => ({
      name: str(r.name), source_concept: str(r.src), target_concept: str(r.tgt), is_containment: r.containment === true,
    })),
  };
}

export async function convertLegacyMetamodelBindings(
  db: Db,
  catalog: IImporterCatalog = createImporterCatalog(),
): Promise<MetamodelIdentityConversion> {
  const result: MetamodelIdentityConversion = { converted: [], skipped: [], collected: [] };
  const rows = await db.runQuery(`MATCH (m:RIA_META_Metamodel) RETURN m.name AS name, m.schema_id AS schemaId`);
  for (const row of rows) {
    const name = String(row.name ?? '');
    if (!name || (row.schemaId !== null && row.schemaId !== undefined && row.schemaId !== '')) continue;
    const entry = ownerOfRegisteredName(catalog, name);
    if (!entry) continue; // a built-in or profile metamodel: no importer owns it
    const manifest = entry.manifest;
    const family = manifest.metamodel.name;
    const descriptorPath = entry.metamodelPaths[1];
    const storedDigest = registeredRowsDigest(await storedRegisteredRows(db, name));

    let record: SchemaRecord | null = null;
    if (manifest.metamodel.kind === 'static' && descriptorPath) {
      try {
        const schema = parseLinkMLSchema(descriptorPath);
        if (registeredRowsDigest(registeredRowsOf(schema, name)) === storedDigest) {
          record = schemaRecordFor(schema, name, {
            ownerImporterId: manifest.id, family, familyVersion: 1, kind: 'static',
          });
        }
      } catch (err) {
        result.skipped.push({ name, reason: `version 1 descriptor unreadable: ${err instanceof Error ? err.message : String(err)}` });
        continue;
      }
    }
    if (!record) {
      record = {
        schema_id: computeLegacySchemaId({
          ownerImporterId: manifest.id, family, familyVersion: 1, registeredName: name, rowsDigest: storedDigest,
        }),
        encoding: 'ria-schema-id/1+legacy',
        kind: 'legacy',
        owner_importer: manifest.id,
        family,
        family_version: 1,
        source_id: null,
        base_digest: null,
        extension_digest: null,
        descriptor_digest: null,
        rows_digest: storedDigest,
        descriptor: null,
      };
    }
    await ensureSchemaRecord(db, record);
    await db.runQuery(
      `MATCH (m:RIA_META_Metamodel) WHERE m.name = $name
       SET m.schema_id = $schemaId, m.family = $family, m.family_version = $version, m.owner_importer = $owner`,
      { name, schemaId: record.schema_id, family, version: 1, owner: manifest.id },
    );
    result.converted.push({ name, schemaId: record.schema_id, kind: record.kind });
  }
  result.collected = await collectUnreferencedSchemas(db);
  return result;
}
