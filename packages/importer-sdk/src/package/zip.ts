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
 * zip.ts — the minimal zip container of a `.riaimporter` package (importer
 * plug-in plan WP14, proposal §1 "Layout" and §11 "Archive safety").
 *
 * Writing: stored or deflated entries, UTF-8 names (general-purpose flag bit
 * 11), no extra fields, no data descriptors, fixed timestamps, so packing the
 * same files gives the same bytes.
 *
 * Reading is deliberately narrow. The central directory is authoritative and
 * every local header must agree with it. Rejected before anything is
 * extracted: ZIP64, encryption, multi-disk archives, data descriptors,
 * methods other than stored and deflate, entries whose external attributes
 * mark a symbolic link or anything but a regular file or directory,
 * overlapping or out-of-range entries, a size or CRC that does not match, and
 * more entries or bytes than the limits. Entry names are not checked here;
 * `archive-rules.ts` does that.
 */

import { deflateRawSync, inflateRawSync } from 'node:zlib';

export interface ZipEntryInput {
  /** POSIX path inside the archive. */
  name: string;
  data: Buffer;
}

export interface ZipEntry {
  name: string;
  /** Raw name bytes as stored, for diagnostics. */
  rawName: Buffer;
  isDirectory: boolean;
  data: Buffer;
}

export interface ZipLimits {
  maxEntries: number;
  /** Largest uncompressed entry. */
  maxEntryBytes: number;
  /** Sum of uncompressed sizes. */
  maxTotalBytes: number;
  /** Largest uncompressed:compressed ratio of a deflated entry (zip bomb guard). */
  maxCompressionRatio: number;
}

export const DEFAULT_ZIP_LIMITS: ZipLimits = {
  maxEntries: 10_000,
  maxEntryBytes: 256 * 1024 * 1024,
  maxTotalBytes: 1024 * 1024 * 1024,
  maxCompressionRatio: 200,
};

export class ZipFormatError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ZipFormatError';
  }
}

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();

export function crc32(data: Buffer): number {
  let c = 0xffffffff;
  for (let i = 0; i < data.length; i++) c = CRC_TABLE[(c ^ data[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

/** DOS date/time of 1980-01-01 00:00, so packing is reproducible. */
const DOS_TIME = 0;
const DOS_DATE = (0 << 9) | (1 << 5) | 1;
const UTF8_FLAG = 0x0800;
const VERSION = 20;
/** "Made by" Unix (3), so external attributes carry a POSIX mode. */
const MADE_BY_UNIX = (3 << 8) | VERSION;
const S_IFREG = 0o100000;
const S_IFDIR = 0o040000;
const S_IFLNK = 0o120000;
const S_IFMT = 0o170000;

/** Write an archive; entries keep their order. */
export function writeZip(entries: readonly ZipEntryInput[], options: { deflate?: boolean } = {}): Buffer {
  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;
  for (const entry of entries) {
    const name = Buffer.from(entry.name, 'utf8');
    const isDir = entry.name.endsWith('/');
    const crc = crc32(entry.data);
    const deflated = options.deflate !== false && !isDir && entry.data.length > 0 ? deflateRawSync(entry.data) : null;
    // Deflate only where it saves bytes and stays within the reader's bomb
    // guard: a highly compressible entry is stored, so every archive this
    // writes can be read back with the default limits.
    const useDeflate = deflated !== null && deflated.length < entry.data.length
      && entry.data.length / deflated.length <= DEFAULT_ZIP_LIMITS.maxCompressionRatio;
    const payload = useDeflate ? deflated! : entry.data;
    const method = useDeflate ? 8 : 0;

    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(VERSION, 4);
    local.writeUInt16LE(UTF8_FLAG, 6);
    local.writeUInt16LE(method, 8);
    local.writeUInt16LE(DOS_TIME, 10);
    local.writeUInt16LE(DOS_DATE, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(payload.length, 18);
    local.writeUInt32LE(entry.data.length, 22);
    local.writeUInt16LE(name.length, 26);
    local.writeUInt16LE(0, 28);
    locals.push(local, name, payload);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(MADE_BY_UNIX, 4);
    central.writeUInt16LE(VERSION, 6);
    central.writeUInt16LE(UTF8_FLAG, 8);
    central.writeUInt16LE(method, 10);
    central.writeUInt16LE(DOS_TIME, 12);
    central.writeUInt16LE(DOS_DATE, 14);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(payload.length, 20);
    central.writeUInt32LE(entry.data.length, 24);
    central.writeUInt16LE(name.length, 28);
    central.writeUInt16LE(0, 30);
    central.writeUInt16LE(0, 32);
    central.writeUInt16LE(0, 34);
    central.writeUInt16LE(0, 36);
    central.writeUInt32LE((((isDir ? S_IFDIR | 0o755 : S_IFREG | 0o644) << 16) | (isDir ? 0x10 : 0)) >>> 0, 38);
    central.writeUInt32LE(offset, 42);
    centrals.push(central, name);
    offset += local.length + name.length + payload.length;
  }
  const cd = Buffer.concat(centrals);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(0, 4);
  end.writeUInt16LE(0, 6);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(cd.length, 12);
  end.writeUInt32LE(offset, 16);
  end.writeUInt16LE(0, 20);
  return Buffer.concat([...locals, cd, end]);
}

function fail(message: string): never {
  throw new ZipFormatError(message);
}

/** Read and check every entry of an archive. */
export function readZip(bytes: Buffer, limits: ZipLimits = DEFAULT_ZIP_LIMITS): ZipEntry[] {
  if (bytes.length < 22) fail('not a zip archive (too short)');
  // The end record has no comment: a comment could hide a second directory.
  const eocd = bytes.length - 22;
  if (bytes.readUInt32LE(eocd) !== 0x06054b50) fail('not a zip archive, or it has an archive comment (no end record at the end)');
  if (bytes.readUInt16LE(eocd + 4) !== 0 || bytes.readUInt16LE(eocd + 6) !== 0) fail('multi-disk archives are not supported');
  const count = bytes.readUInt16LE(eocd + 10);
  if (count !== bytes.readUInt16LE(eocd + 8)) fail('inconsistent entry counts');
  const cdSize = bytes.readUInt32LE(eocd + 12);
  const cdOffset = bytes.readUInt32LE(eocd + 16);
  if (count === 0xffff || cdSize === 0xffffffff || cdOffset === 0xffffffff) fail('ZIP64 archives are not supported');
  if (count > limits.maxEntries) fail(`too many entries (${count}, limit ${limits.maxEntries})`);
  if (cdOffset + cdSize !== eocd) fail('the central directory does not end at the end record');

  const entries: ZipEntry[] = [];
  const ranges: Array<[number, number]> = [];
  let total = 0;
  let p = cdOffset;
  for (let i = 0; i < count; i++) {
    if (p + 46 > eocd || bytes.readUInt32LE(p) !== 0x02014b50) fail(`central directory entry ${i} is malformed`);
    const madeBy = bytes.readUInt16LE(p + 4);
    const flags = bytes.readUInt16LE(p + 8);
    const method = bytes.readUInt16LE(p + 10);
    const crc = bytes.readUInt32LE(p + 16);
    const csize = bytes.readUInt32LE(p + 20);
    const usize = bytes.readUInt32LE(p + 24);
    const nameLen = bytes.readUInt16LE(p + 28);
    const extraLen = bytes.readUInt16LE(p + 30);
    const commentLen = bytes.readUInt16LE(p + 32);
    const disk = bytes.readUInt16LE(p + 34);
    const external = bytes.readUInt32LE(p + 38);
    const localOffset = bytes.readUInt32LE(p + 42);
    const rawName = bytes.subarray(p + 46, p + 46 + nameLen);
    p += 46 + nameLen + extraLen + commentLen;
    if (p > eocd) fail(`central directory entry ${i} overruns the directory`);
    const label = JSON.stringify(rawName.toString('utf8'));
    if (disk !== 0) fail(`entry ${label} is on another disk`);
    if (flags & 0x0001 || flags & 0x0040 || flags & 0x2000) fail(`entry ${label} is encrypted`);
    if (flags & 0x0008) fail(`entry ${label} uses a data descriptor`);
    if (!(flags & UTF8_FLAG) && /[^\x20-\x7e]/.test(rawName.toString('latin1'))) fail(`entry ${label} has a non-ASCII name without the UTF-8 flag`);
    if (method !== 0 && method !== 8) fail(`entry ${label} uses compression method ${method}`);
    if (csize === 0xffffffff || usize === 0xffffffff || localOffset === 0xffffffff) fail(`entry ${label} needs ZIP64`);
    const name = rawName.toString('utf8');
    if (Buffer.from(name, 'utf8').compare(rawName) !== 0) fail(`entry ${label} has a name that is not valid UTF-8`);
    // A POSIX mode in the high half when the entry was made on Unix.
    const mode = (madeBy >> 8) === 3 ? external >>> 16 : 0;
    const type = mode & S_IFMT;
    if (type === S_IFLNK) fail(`entry ${label} is a symbolic link`);
    const isDirectory = name.endsWith('/');
    if (type !== 0 && type !== (isDirectory ? S_IFDIR : S_IFREG)) fail(`entry ${label} is not a regular file or directory`);
    if (isDirectory && (usize !== 0 || csize !== 0)) fail(`directory entry ${label} has content`);
    if (usize > limits.maxEntryBytes) fail(`entry ${label} is too large (${usize} bytes, limit ${limits.maxEntryBytes})`);
    total += usize;
    if (total > limits.maxTotalBytes) fail(`the archive is too large when extracted (limit ${limits.maxTotalBytes} bytes)`);
    if (method === 8 && csize > 0 && usize / csize > limits.maxCompressionRatio) fail(`entry ${label} has a compression ratio over ${limits.maxCompressionRatio}`);

    // The local header must agree with the central directory.
    const lh = localOffset;
    if (lh + 30 > cdOffset || bytes.readUInt32LE(lh) !== 0x04034b50) fail(`entry ${label} has no local header`);
    const lNameLen = bytes.readUInt16LE(lh + 26);
    const lExtraLen = bytes.readUInt16LE(lh + 28);
    if (bytes.readUInt16LE(lh + 6) !== flags || bytes.readUInt16LE(lh + 8) !== method
      || bytes.readUInt32LE(lh + 14) !== crc || bytes.readUInt32LE(lh + 18) !== csize || bytes.readUInt32LE(lh + 22) !== usize
      || bytes.subarray(lh + 30, lh + 30 + lNameLen).compare(rawName) !== 0) {
      fail(`entry ${label}: the local header does not match the central directory`);
    }
    const start = lh + 30 + lNameLen + lExtraLen;
    const end = start + csize;
    if (end > cdOffset) fail(`entry ${label} overruns the archive`);
    for (const [s, e] of ranges) if (lh < e && end > s) fail(`entry ${label} overlaps another entry`);
    ranges.push([lh, end]);

    const stored = bytes.subarray(start, end);
    let data: Buffer;
    try {
      data = method === 8 ? inflateRawSync(stored, { maxOutputLength: Math.max(usize, 1) }) : Buffer.from(stored);
    } catch (err) {
      fail(`entry ${label} cannot be inflated: ${err instanceof Error ? err.message : String(err)}`);
    }
    if (data.length !== usize) fail(`entry ${label} has ${data.length} bytes, the directory says ${usize}`);
    if (crc32(data) !== crc) fail(`entry ${label} fails its CRC check`);
    entries.push({ name, rawName: Buffer.from(rawName), isDirectory, data });
  }
  if (p !== eocd) fail('the central directory has trailing bytes');
  return entries;
}
