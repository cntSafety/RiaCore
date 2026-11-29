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
 * Decision D5 of the importer plug-in plan (WP13): an import whose importer
 * was disabled while it ran finishes staging and then waits. The run returns
 * a summary with status `awaiting-confirmation`; the user decides whether it
 * is published. Declining discards the staged result and keeps the previous
 * import.
 */

import type { ImportRunSummary, PendingImportPublication } from '@riacore/app-contracts';
import { api } from '../api/riacore';

/** Thrown when the user declined: nothing changed, so post-import work must not run. */
export class PublicationDeclinedError extends Error {
  constructor(namespace: string) {
    super(`Import of '${namespace}' discarded: its importer was disabled while it ran. The previous import is unchanged.`);
    this.name = 'PublicationDeclinedError';
  }
}

/** Ask the user whether a pending publication goes ahead. */
export type AskPublication = (pending: PendingImportPublication) => Promise<boolean>;

/**
 * Settle a run summary: a completed or failed summary passes through; an
 * awaiting one is decided with `ask` and then published or discarded through
 * `imports.confirmPublication`. Resolves with the published summary, or
 * rejects with {@link PublicationDeclinedError}.
 */
export async function settlePendingPublication(summary: ImportRunSummary, ask: AskPublication): Promise<ImportRunSummary> {
  if (summary.status !== 'awaiting-confirmation') return summary;
  const pending: PendingImportPublication = summary.pendingPublication ?? {
    runId: summary.runId,
    sourceId: summary.sourceId,
    namespace: summary.namespace,
    importerId: '',
    version: '',
    message: `The importer of '${summary.namespace}' was disabled while the import was running. Publish its result anyway?`,
    stagedAt: summary.completedAt,
  };
  const publish = await ask(pending);
  const decided = await api.imports.confirmPublication(summary.runId, publish);
  if (!publish || decided.status !== 'completed') throw new PublicationDeclinedError(summary.namespace);
  return decided;
}

/** Minimal shape of antd's `modal` (App.useApp) used to ask. */
interface ModalLike {
  confirm?: (config: {
    title: string;
    content: string;
    okText: string;
    cancelText: string;
    onOk: () => void;
    onCancel: () => void;
  }) => unknown;
}

/** An {@link AskPublication} over antd's modal; without one it declines, the safe default. */
export function askWithModal(modal: ModalLike | undefined): AskPublication {
  return (pending) => new Promise<boolean>((resolve) => {
    if (!modal?.confirm) { resolve(false); return; }
    modal.confirm({
      title: 'Publish this import?',
      content: pending.message,
      okText: 'Publish',
      cancelText: 'Discard',
      onOk: () => resolve(true),
      onCancel: () => resolve(false),
    });
  });
}
