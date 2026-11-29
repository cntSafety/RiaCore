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
/** A run may use only the database lifetime in which it started. */
import type { DbExclusiveScope, IDbModule } from '../db/db-module.js';
import { dbModuleOwner, REVISION_OWNER } from '../db/exclusive-scope.js';
import { currentWorkspaceRevision } from '../workspace/workspace-revision.js';

export function bindImportRunDb(owner: IDbModule) {
  const captured = currentWorkspaceRevision(owner);
  const isCurrent = () => currentWorkspaceRevision(owner).epoch === captured.epoch;
  const assertCurrent = () => {
    if (!isCurrent()) throw new Error('the workspace was closed or reopened while the import was in progress');
  };
  const refuse = async (): Promise<never> => { throw new Error('An import run cannot open or close its database'); };
  const db: IDbModule = {
    ...owner,
    [REVISION_OWNER]: dbModuleOwner(owner),
    open: refuse,
    close: refuse,
    getConnection() { assertCurrent(); return owner.getConnection(); },
    async runQuery(statement, params) { assertCurrent(); return owner.runQuery(statement, params); },
    async checkpoint() { assertCurrent(); return owner.checkpoint(); },
    ...(owner.beginTransaction ? {
      async beginTransaction() {
        assertCurrent();
        const tx = await owner.beginTransaction!();
        return {
          async runQuery(statement: string, params?: Record<string, unknown>) { assertCurrent(); return tx.runQuery(statement, params); },
          async commit() {
            try { assertCurrent(); return await tx.commit(); }
            catch (error) { await tx.rollback().catch(() => undefined); throw error; }
          },
          // Cleanup must release the old transaction's lock even after its lifetime ends.
          async rollback() { return tx.rollback(); },
        };
      },
    } : {}),
    ...(owner.runExclusive ? {
      async runExclusive<T>(fn: (scope: DbExclusiveScope) => Promise<T>): Promise<T> {
        assertCurrent();
        return owner.runExclusive!(async (scope) => {
          assertCurrent();
          return fn(scope);
        });
      },
    } : {}),
  } as IDbModule;
  return { db, captured, isCurrent, assertCurrent, signal: owner.getReadOnlyLifecycle?.().signal };
}
