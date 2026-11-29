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
 * A DB module view onto an exclusive scope (importer plug-in plan WP12).
 *
 * Publication runs ordinary services (the write service, the boundary impact
 * service, the persistor) inside the DB module's exclusive scope. Those
 * services take an `IDbModule`; this facade routes their statements and
 * checkpoints through the scope, so they neither deadlock on the
 * non-re-entrant lock nor escape it. Opening, closing and raw connections are
 * refused inside a scope. The facade offers no nested transactions.
 */

import type { DbExclusiveScope, IDbModule } from './db-module.js';

/** The DB module a facade stands for; the workspace revision is kept on it. */
export const REVISION_OWNER: unique symbol = Symbol.for('riacore.db.revisionOwner') as never;

/**
 * The DB module a facade stands for: the module itself, or the module behind
 * an exclusive-scope or transaction facade. State keyed by the DB handle (the
 * workspace revision, the workspace bound for the category link policy) is
 * looked up under it, so a facade does not silently miss it.
 */
export function dbModuleOwner<T extends object>(db: T): T {
  return ((db as { [REVISION_OWNER]?: T })[REVISION_OWNER]) ?? db;
}

export function scopedDbModule(db: IDbModule, scope: DbExclusiveScope): IDbModule {
  const refuse = (what: string) => (): never => {
    throw new Error(`${what} is not available inside an exclusive DB scope`);
  };
  const facade: IDbModule & { [REVISION_OWNER]: IDbModule } = {
    [REVISION_OWNER]: dbModuleOwner(db),
    open: refuse('open') as IDbModule['open'],
    close: refuse('close') as IDbModule['close'],
    getStatus: () => db.getStatus(),
    getConnection: refuse('getConnection') as IDbModule['getConnection'],
    runQuery: (statement, params) => scope.runQuery(statement, params),
    checkpoint: () => scope.checkpoint(),
    ...(db.getGeneration ? { getGeneration: () => db.getGeneration!() } : {}),
  };
  return facade;
}
