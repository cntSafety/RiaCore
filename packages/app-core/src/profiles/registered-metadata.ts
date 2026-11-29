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
import type { MetamodelProfileMetadata } from '@riacore/app-contracts';
import type { IDbModule } from '../db/db-module.js';

export async function readRegisteredProfileMetadata(db: IDbModule, metamodel: string): Promise<MetamodelProfileMetadata> {
  const rows = await db.runQuery(
    `MATCH (m:RIA_META_Metamodel)
     WHERE m.name = $metamodel
     RETURN m.profile_metadata AS metadata`,
    { metamodel },
  );
  if (rows.length === 0) {
    throw new Error(`Metamodel "${metamodel}" is not registered`);
  }

  const raw = rows[0]?.metadata;
  if (typeof raw !== 'string' || raw.length === 0) {
    throw new Error(`Metamodel "${metamodel}" has no profile metadata snapshot`);
  }

  const parsed = JSON.parse(raw) as Partial<MetamodelProfileMetadata>;
  if (!parsed.schema || !Array.isArray(parsed.classes) ||
      !Array.isArray(parsed.slots) || !Array.isArray(parsed.enums)) {
    throw new Error(`Metamodel "${metamodel}" has an invalid profile metadata snapshot`);
  }
  return parsed as MetamodelProfileMetadata;
}
