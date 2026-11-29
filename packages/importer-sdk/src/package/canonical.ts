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
 * canonical.ts — the byte encodings a `.riaimporter` signature covers
 * (importer plug-in plan WP14, proposal §11 "Signatures").
 *
 * - **Manifest.** `riaimporter.json` is parsed strictly (duplicate keys,
 *   a byte-order mark other than a leading one, trailing content and
 *   non-finite numbers are refused) and re-encoded canonically: object keys
 *   sorted by UTF-16 code units, no insignificant whitespace, strings and
 *   numbers as `JSON.stringify` writes them. The signature covers this
 *   encoding, so reformatting the file does not break it and two parsers
 *   cannot see different manifests behind one signature.
 * - **`FILES.sha256`.** One line per payload file, `<sha256 hex>  <path>\n`
 *   (two spaces, LF), sorted by path in UTF-8 byte order, no duplicates.
 *   It lists every archive entry except the three control files.
 * - **Signed payload.** `ria-importer-signature/1\n`, then the canonical
 *   manifest and the `FILES.sha256` bytes, each preceded by its length as an
 *   unsigned 64-bit big-endian integer (domain-tagged and length-delimited,
 *   so no concatenation is ambiguous).
 */

import { createHash } from 'node:crypto';

export const MANIFEST_ENTRY = 'riaimporter.json';
export const FILES_ENTRY = 'FILES.sha256';
export const SIGNATURE_ENTRY = 'SIGNATURE';
export const CONTROL_ENTRIES: readonly string[] = [MANIFEST_ENTRY, FILES_ENTRY, SIGNATURE_ENTRY];
export const SIGNATURE_DOMAIN = 'ria-importer-signature/1';

export class CanonicalFormatError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'CanonicalFormatError';
  }
}

/** Parse JSON, refusing duplicate object keys and anything JSON.parse would accept loosely. */
export function parseStrictJson(text: string): unknown {
  let i = text.charCodeAt(0) === 0xfeff ? 1 : 0;
  const err = (message: string): never => { throw new CanonicalFormatError(`${message} at offset ${i}`); };
  const ws = () => { while (i < text.length && ' \t\n\r'.includes(text[i])) i++; };
  const value = (depth: number): unknown => {
    if (depth > 64) err('nesting too deep');
    ws();
    const c = text[i];
    if (c === '{') {
      i++;
      const obj: Record<string, unknown> = Object.create(null);
      const keys = new Set<string>();
      ws();
      if (text[i] === '}') { i++; return { ...obj }; }
      for (;;) {
        ws();
        if (text[i] !== '"') err('expected a string key');
        const key = string();
        if (keys.has(key)) err(`duplicate key ${JSON.stringify(key)}`);
        keys.add(key);
        ws();
        if (text[i] !== ':') err('expected ":"');
        i++;
        obj[key] = value(depth + 1);
        ws();
        if (text[i] === ',') { i++; continue; }
        if (text[i] === '}') { i++; return { ...obj }; }
        err('expected "," or "}"');
      }
    }
    if (c === '[') {
      i++;
      const arr: unknown[] = [];
      ws();
      if (text[i] === ']') { i++; return arr; }
      for (;;) {
        arr.push(value(depth + 1));
        ws();
        if (text[i] === ',') { i++; continue; }
        if (text[i] === ']') { i++; return arr; }
        err('expected "," or "]"');
      }
    }
    if (c === '"') return string();
    if (text.startsWith('true', i)) { i += 4; return true; }
    if (text.startsWith('false', i)) { i += 5; return false; }
    if (text.startsWith('null', i)) { i += 4; return null; }
    const m = /^-?(0|[1-9]\d*)(\.\d+)?([eE][+-]?\d+)?/.exec(text.slice(i, i + 400));
    if (!m) err('unexpected character');
    i += m![0].length;
    const n = Number(m![0]);
    if (!Number.isFinite(n)) err('number out of range');
    return n;
  };
  const string = (): string => {
    const start = i;
    i++;
    for (;;) {
      if (i >= text.length) err('unterminated string');
      const ch = text.charCodeAt(i);
      if (ch === 0x22) { i++; break; }
      if (ch < 0x20) err('control character in a string');
      if (ch === 0x5c) i += 2; else i++;
    }
    try {
      return JSON.parse(text.slice(start, i)) as string;
    } catch {
      return err('invalid string escape');
    }
  };
  const result = value(0);
  ws();
  if (i !== text.length) err('trailing content');
  return result;
}

/** Canonical JSON bytes of a parsed value. */
export function canonicalJson(value: unknown): Buffer {
  const enc = (v: unknown): string => {
    if (v === null || typeof v === 'boolean') return JSON.stringify(v);
    if (typeof v === 'number') {
      if (!Number.isFinite(v)) throw new CanonicalFormatError('non-finite number');
      return JSON.stringify(v);
    }
    if (typeof v === 'string') return JSON.stringify(v);
    if (Array.isArray(v)) return `[${v.map(enc).join(',')}]`;
    if (typeof v === 'object') {
      const o = v as Record<string, unknown>;
      return `{${Object.keys(o).sort().map((k) => `${JSON.stringify(k)}:${enc(o[k])}`).join(',')}}`;
    }
    throw new CanonicalFormatError(`cannot encode ${typeof v}`);
  };
  return Buffer.from(enc(value), 'utf8');
}

export function sha256Hex(data: Buffer): string {
  return createHash('sha256').update(data).digest('hex');
}

export interface FileDigest {
  path: string;
  sha256: string;
}

function byteOrder(a: string, b: string): number {
  return Buffer.compare(Buffer.from(a, 'utf8'), Buffer.from(b, 'utf8'));
}

/** The `FILES.sha256` bytes for a set of payload files. */
export function formatFilesList(files: readonly FileDigest[]): Buffer {
  const sorted = [...files].sort((a, b) => byteOrder(a.path, b.path));
  for (let k = 1; k < sorted.length; k++) {
    if (sorted[k].path === sorted[k - 1].path) throw new CanonicalFormatError(`duplicate path ${JSON.stringify(sorted[k].path)}`);
  }
  return Buffer.from(sorted.map((f) => `${f.sha256}  ${f.path}\n`).join(''), 'utf8');
}

/** Parse `FILES.sha256`; it must be exactly in canonical form. */
export function parseFilesList(bytes: Buffer): FileDigest[] {
  const text = bytes.toString('utf8');
  if (Buffer.from(text, 'utf8').compare(bytes) !== 0) throw new CanonicalFormatError('FILES.sha256 is not valid UTF-8');
  if (text.length > 0 && !text.endsWith('\n')) throw new CanonicalFormatError('FILES.sha256 does not end with a newline');
  const files: FileDigest[] = [];
  for (const line of text.split('\n').slice(0, -1)) {
    const m = /^([0-9a-f]{64}) {2}(.+)$/.exec(line);
    if (!m) throw new CanonicalFormatError(`FILES.sha256 line ${JSON.stringify(line)} is malformed`);
    files.push({ sha256: m[1], path: m[2] });
  }
  if (formatFilesList(files).compare(bytes) !== 0) throw new CanonicalFormatError('FILES.sha256 is not sorted canonically');
  return files;
}

function lengthPrefixed(data: Buffer): Buffer {
  const len = Buffer.alloc(8);
  len.writeBigUInt64BE(BigInt(data.length));
  return Buffer.concat([len, data]);
}

/** The bytes an Ed25519 signature covers. */
export function signedPayload(canonicalManifest: Buffer, filesList: Buffer): Buffer {
  return Buffer.concat([Buffer.from(`${SIGNATURE_DOMAIN}\n`, 'utf8'), lengthPrefixed(canonicalManifest), lengthPrefixed(filesList)]);
}
