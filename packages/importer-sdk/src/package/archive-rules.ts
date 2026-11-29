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
 * archive-rules.ts — which entry names a `.riaimporter` package may contain
 * (importer plug-in plan WP14, proposal §11 "Archive safety").
 *
 * An entry name must be a relative POSIX path that extracts to the same file
 * on Windows, macOS and Linux. Rejected:
 *
 * - absolute names, drive letters (`C:`), UNC prefixes and backslashes, which
 *   are not an alternate separator here but a traversal attempt on Windows;
 * - empty, `.` and `..` segments;
 * - Windows device names (`CON`, `nul.txt`, `COM1`, … also with an extension
 *   or trailing dots/spaces), alternate-data-stream syntax (`:`), trailing
 *   dots and spaces, control characters and the characters Windows forbids
 *   in a name (`<>:"|?*`);
 * - two names that are equal after Unicode normalization (NFC) and case
 *   folding, which a case-insensitive or normalizing filesystem would merge,
 *   and a file that is also a directory prefix of another entry;
 * - a name that is not in NFC, because macOS file APIs may hand it back
 *   normalized and the digests would no longer match its name.
 */

export const MAX_ENTRY_NAME_BYTES = 512;
export const MAX_PATH_SEGMENTS = 32;

const WINDOWS_DEVICE = /^(con|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³]|conin\$|conout\$)$/i;
// eslint-disable-next-line no-control-regex
const FORBIDDEN_CHARS = /[\u0000-\u001f\u007f<>:"|?*\\]/;

/** Why an entry name is refused, or null when it is acceptable. */
export function entryNameProblem(name: string): string | null {
  if (name.length === 0) return 'empty name';
  if (Buffer.byteLength(name, 'utf8') > MAX_ENTRY_NAME_BYTES) return `name longer than ${MAX_ENTRY_NAME_BYTES} bytes`;
  if (name.includes('\\')) return 'backslash in the name (Windows separator)';
  if (name.startsWith('/')) return 'absolute name';
  if (/^[A-Za-z]:/.test(name)) return 'drive-letter prefix';
  if (name !== name.normalize('NFC')) return 'name not in Unicode NFC form';
  const body = name.endsWith('/') ? name.slice(0, -1) : name;
  const segments = body.split('/');
  if (segments.length > MAX_PATH_SEGMENTS) return `more than ${MAX_PATH_SEGMENTS} path segments`;
  for (const segment of segments) {
    if (segment === '') return 'empty path segment';
    if (segment === '.' || segment === '..') return `'${segment}' segment`;
    if (FORBIDDEN_CHARS.test(segment)) {
      return segment.includes(':') ? `alternate data stream or drive syntax in '${segment}'` : `forbidden character in '${segment}'`;
    }
    if (/[. ]$/.test(segment)) return `segment '${segment}' ends with a dot or space`;
    const stem = segment.split('.')[0].replace(/[ .]+$/, '');
    if (WINDOWS_DEVICE.test(stem)) return `Windows device name '${segment}'`;
  }
  return null;
}

/** The key under which two names collide on a case-insensitive, normalizing filesystem. */
export function collisionKey(name: string): string {
  return name.normalize('NFC').toLowerCase().normalize('NFC');
}

/**
 * Problems of a set of entry names: each name's own problem, then collisions
 * and file/directory conflicts. Directory entries (`a/`) are allowed and
 * implied directories need no entry.
 */
export function entryNamesProblems(names: readonly string[]): string[] {
  const problems: string[] = [];
  const seen = new Map<string, string>();
  const files = new Set<string>();
  const dirs = new Set<string>();
  for (const name of names) {
    const problem = entryNameProblem(name);
    if (problem) { problems.push(`${JSON.stringify(name)}: ${problem}`); continue; }
    const key = collisionKey(name.endsWith('/') ? name.slice(0, -1) : name);
    const earlier = seen.get(key);
    if (earlier !== undefined) {
      problems.push(`${JSON.stringify(name)}: collides with ${JSON.stringify(earlier)} on a case-insensitive or normalizing filesystem`);
      continue;
    }
    seen.set(key, name);
    if (name.endsWith('/')) dirs.add(key); else files.add(key);
    const parts = key.split('/');
    for (let i = 1; i < parts.length; i++) dirs.add(parts.slice(0, i).join('/'));
  }
  for (const f of files) if (dirs.has(f)) problems.push(`${JSON.stringify(seen.get(f))}: is a file and also a directory of other entries`);
  return problems;
}
