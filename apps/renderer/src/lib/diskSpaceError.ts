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
 * Disk-space failures of imports (and other backend writes) must not disappear
 * in a toast: the user has to free up space before trying again. The backend
 * refuses an import below the free-space reserve, stops a running one when free
 * space falls below it, and reports a full disk (packages/app-core
 * infra/disk-space.ts); this module recognises those messages and shows them
 * in a modal that stays until the user closes it.
 */
import type { App } from 'antd';

type ModalApi = Pick<ReturnType<typeof App.useApp>['modal'], 'error'>;

const DISK_SPACE_PATTERNS = [
  /not enough free disk space/i,
  /free disk space fell below the reserve/i,
  /the disk is full/i,
  /no space left on device/i,
  /out of disk ?space/i,
  /not enough space on the disk/i,
  /\bENOSPC\b/,
];

/** Whether `raw` (an error or its message) reports missing disk space. */
export function isDiskSpaceError(raw: unknown): boolean {
  const message = raw instanceof Error ? raw.message : String(raw ?? '');
  return DISK_SPACE_PATTERNS.some((pattern) => pattern.test(message));
}

/** The backend message without the IPC and "Import failed:" wrappers. */
export function diskSpaceErrorText(raw: unknown): string {
  const message = raw instanceof Error ? raw.message : String(raw ?? '');
  return message
    .replace(/^Error invoking remote method '[^']+': (Error: )?/i, '')
    .replace(/^Error:\s*/i, '')
    .replace(/^Import failed:\s*/i, '')
    .trim();
}

/**
 * Show a disk-space failure in a modal and return true; return false for any
 * other error so the caller reports it as before.
 */
export function reportDiskSpaceError(modal: ModalApi, raw: unknown, title = 'Import stopped: not enough disk space'): boolean {
  if (!isDiskSpaceError(raw)) return false;
  modal.error({
    title,
    content: diskSpaceErrorText(raw),
    okText: 'OK',
  });
  return true;
}
