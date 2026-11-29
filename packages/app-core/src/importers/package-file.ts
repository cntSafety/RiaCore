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
/** Read the outer archive safely, before ZIP/signature parsing in the core. */
import * as fs from 'node:fs';
import { DEFAULT_ZIP_LIMITS, MAX_ENTRY_NAME_BYTES } from '@riacore/importer-sdk/dist/package/index.js';

// A maximal stored archive plus the local/central headers and names our packer writes.
export const MAX_IMPORTER_ARCHIVE_BYTES = DEFAULT_ZIP_LIMITS.maxTotalBytes
  + DEFAULT_ZIP_LIMITS.maxEntries * (76 + 2 * MAX_ENTRY_NAME_BYTES) + 22;

export function readPackageArchive(file: string, maxBytes = MAX_IMPORTER_ARCHIVE_BYTES): Buffer {
  const regular = (stat: fs.Stats) => {
    if (!stat.isFile() || stat.isSymbolicLink()) throw new Error('the package must be a regular file, not a symbolic link or special file');
  };
  const before = fs.lstatSync(file);
  regular(before);
  // NONBLOCK prevents a raced-in FIFO from blocking open; NOFOLLOW refuses a raced-in link.
  // Neither flag is available on every platform, so fstat/lstat remain mandatory.
  const fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NONBLOCK ?? 0) | (fs.constants.O_NOFOLLOW ?? 0));
  try {
    const stat = fs.fstatSync(fd);
    regular(stat);
    if (stat.dev !== before.dev || stat.ino !== before.ino) throw new Error('the package file changed while it was being opened');
    if (stat.size > maxBytes) throw new Error(`the package archive exceeds the ${maxBytes}-byte file limit`);
    const bytes = Buffer.alloc(stat.size);
    let offset = 0;
    while (offset < bytes.length) {
      const read = fs.readSync(fd, bytes, offset, bytes.length - offset, offset);
      if (read === 0) throw new Error('the package was truncated while it was being read');
      offset += read;
    }
    const after = fs.fstatSync(fd);
    const named = fs.lstatSync(file);
    regular(named);
    if (after.size !== stat.size || after.mtimeMs !== stat.mtimeMs
      || named.dev !== stat.dev || named.ino !== stat.ino
      || fs.readSync(fd, Buffer.alloc(1), 0, 1, stat.size) !== 0) {
      throw new Error('the package changed while it was being read');
    }
    return bytes;
  } finally {
    fs.closeSync(fd);
  }
}
