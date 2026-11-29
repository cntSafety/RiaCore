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
 * The publication journal (importer plug-in plan WP12, proposal §3).
 *
 * A publication swaps an import's staging generation for the published one in
 * six phases under the DB module's exclusive scope. The engine offers no
 * transaction of that size, so the journal records the old and new generation
 * and each completed phase durably before the next phase starts; recovery at
 * workspace open reads it and either rolls the swap back (before the commit
 * decision) or completes it (after).
 *
 * The journal is one JSON file per workspace, next to the database
 * (`<workspace>/db.publication.json`), Git-ignored with the database files and
 * never part of the snapshot. Each write goes to a temporary file in the same
 * directory, is flushed with `fsync`, and replaces the journal by rename, so a
 * crash leaves either the previous or the new record, never a torn one. The
 * directory itself is flushed where the platform allows it (not on Windows,
 * where a directory cannot be opened for `fsync`; NTFS journals the rename).
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import type { BeginSessionParams, ImportStats } from '@riacore/app-contracts';
import type { LinkMLSchema, MetamodelIdentityInput } from './import-write-service.js';

/** The journal file name beside the workspace's logical database path. */
export const PUBLICATION_JOURNAL_FILE = 'db.publication.json';

export const PUBLICATION_JOURNAL_ENCODING = 'ria-publication-journal/1';

/**
 * Phases, recorded as the last one that completed:
 *   0 prepared (nothing renamed yet), 1 published → retired, 2 staging →
 *   target, 3 boundary repairs, connections and view sources applied,
 *   4 commit decision (the source record, run and metamodel definition are
 *   written right after it, from `metadata`), 5 snapshot persisted,
 *   6 retired generation deleted (the entry is then removed).
 */
export type PublicationPhase = 0 | 1 | 2 | 3 | 4 | 5 | 6;

export interface PublicationJournalEntry {
  encoding: typeof PUBLICATION_JOURNAL_ENCODING;
  /** The import operation's identity; a retry uses the same one. */
  operationId: string;
  runId: string;
  /** The user namespace being replaced. */
  target: string;
  /** The staging generation (`~ria.staging.<id>`). */
  staging: string;
  /** The retired name of the published generation (`~ria.retired.<id>`). */
  retired: string;
  /** Whether a published generation existed when the publication started. */
  hadPublished: boolean;
  /** Role and owner of the published namespace, restored by a rollback. */
  publishedRole: string;
  publishedOwningApplication: string;
  /** Role and owner the new generation is published with. */
  targetRole: string;
  targetOwningApplication: string;
  /**
   * What is written after the commit decision, and again by a recovery that
   * finds the decision recorded: the source record and the run's completion,
   * and a deferred rewrite of the live metamodel definition.
   */
  metadata: {
    session: BeginSessionParams;
    stats: ImportStats;
    registration?: { schema: LinkMLSchema; name: string; identity: MetamodelIdentityInput };
    /** Rule-only publication preserves source configuration, updating generation provenance only. */
    categorizationOnly?: { sourceId: string };
  };
  /** Last completed phase. */
  phase: PublicationPhase;
  startedAt: string;
  updatedAt: string;
}

export function publicationJournalPath(workingDir: string): string {
  return path.join(workingDir, PUBLICATION_JOURNAL_FILE);
}

function fsyncDirectory(dir: string): void {
  if (process.platform === 'win32') return;
  let fd: number | null = null;
  try {
    fd = fs.openSync(dir, 'r');
    fs.fsyncSync(fd);
  } catch {
    // Some file systems refuse directory fsync; the rename is still atomic.
  } finally {
    if (fd !== null) fs.closeSync(fd);
  }
}

/** Write `entry` durably; returns once it is on disk. */
export function writePublicationJournal(workingDir: string, entry: PublicationJournalEntry): void {
  const file = publicationJournalPath(workingDir);
  const dir = path.dirname(file);
  fs.mkdirSync(dir, { recursive: true });
  const temp = path.join(dir, `${PUBLICATION_JOURNAL_FILE}.${process.pid}.tmp`);
  const fd = fs.openSync(temp, 'w');
  try {
    fs.writeSync(fd, `${JSON.stringify(entry, null, 2)}\n`);
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  fs.renameSync(temp, file);
  fsyncDirectory(dir);
}

/** The journal entry, or null when no publication is open. Throws on a damaged file. */
export function readPublicationJournal(workingDir: string): PublicationJournalEntry | null {
  const file = publicationJournalPath(workingDir);
  if (!fs.existsSync(file)) return null;
  const parsed = JSON.parse(fs.readFileSync(file, 'utf-8')) as Partial<PublicationJournalEntry>;
  if (
    parsed.encoding !== PUBLICATION_JOURNAL_ENCODING
    || typeof parsed.operationId !== 'string'
    || typeof parsed.target !== 'string'
    || typeof parsed.staging !== 'string'
    || typeof parsed.retired !== 'string'
    || typeof parsed.phase !== 'number'
    || parsed.phase < 0 || parsed.phase > 6
  ) {
    throw new Error(`Publication journal '${file}' is not a ${PUBLICATION_JOURNAL_ENCODING} record`);
  }
  return parsed as PublicationJournalEntry;
}

/** Close the journal: the publication is complete or rolled back. */
export function clearPublicationJournal(workingDir: string): void {
  const file = publicationJournalPath(workingDir);
  fs.rmSync(file, { force: true });
  fsyncDirectory(path.dirname(file));
}
