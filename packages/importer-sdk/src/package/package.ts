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
 * package.ts — pack, sign and verify `.riaimporter` packages (importer
 * plug-in plan WP14, proposal §1 "Layout", §11 and §12).
 *
 * A package is a zip archive (`zip.ts`) with three control entries:
 * `riaimporter.json` (the manifest), `FILES.sha256` (every other entry's
 * digest) and `SIGNATURE` (an Ed25519 signature over the canonical manifest
 * and the file list, `canonical.ts`). Verification is all-or-nothing and
 * runs before anything is extracted:
 *
 * 1. the archive container and every entry name (`archive-rules.ts`);
 * 2. the manifest: strict JSON, then the SDK's manifest schema; its `entry`,
 *    `properties`, presentation and metamodel descriptor paths must be
 *    payload files;
 * 3. `FILES.sha256`: canonical, listing exactly the payload entries, every
 *    digest matching;
 * 4. the signature, against the caller's trusted keys, unless the caller
 *    explicitly allows unsigned packages (developer mode, WP16).
 *
 * Keys are raw Ed25519 public keys identified by the SHA-256 fingerprint of
 * their DER (SPKI) encoding. This module never generates or stores keys; the
 * `ria-importer keygen` command writes a key pair to files the caller names,
 * for tests and for organizations' own keys.
 */

import { createPrivateKey, createPublicKey, sign as edSign, verify as edVerify, type KeyObject } from 'node:crypto';
import { parseImporterManifest, type ImporterManifest } from '../manifest.js';
import { entryNamesProblems } from './archive-rules.js';
import {
  CONTROL_ENTRIES,
  FILES_ENTRY,
  MANIFEST_ENTRY,
  SIGNATURE_ENTRY,
  canonicalJson,
  formatFilesList,
  parseFilesList,
  parseStrictJson,
  sha256Hex,
  signedPayload,
  type FileDigest,
} from './canonical.js';
import { DEFAULT_ZIP_LIMITS, readZip, writeZip, type ZipEntry, type ZipLimits } from './zip.js';

export const SIGNATURE_ENCODING = 'ria-importer-signature/1';

export class PackageVerificationError extends Error {
  constructor(readonly problems: string[]) {
    super(`package refused: ${problems.join('; ')}`);
    this.name = 'PackageVerificationError';
  }
}

/** The fingerprint of an Ed25519 public key: SHA-256 of its SPKI DER. */
export function keyFingerprint(key: KeyObject): string {
  return sha256Hex(key.export({ type: 'spki', format: 'der' }) as Buffer);
}

export interface SignatureDocument {
  encoding: typeof SIGNATURE_ENCODING;
  algorithm: 'ed25519';
  /** Fingerprint of the signing public key. */
  keyFingerprint: string;
  /** Base64 Ed25519 signature over `signedPayload`. */
  signature: string;
}

export interface PackInput {
  /** The manifest file's bytes, stored as is (the signature covers its canonical form). */
  manifest: Buffer;
  /** Payload files by POSIX path. */
  files: ReadonlyArray<{ path: string; data: Buffer }>;
}

/** Build an unsigned package. */
export function packPackage(input: PackInput): Buffer {
  const names = input.files.map((f) => f.path);
  const problems = entryNamesProblems([MANIFEST_ENTRY, ...names]);
  for (const name of names) if (CONTROL_ENTRIES.includes(name)) problems.push(`${JSON.stringify(name)}: is a control file name`);
  if (problems.length > 0) throw new PackageVerificationError(problems);
  const digests: FileDigest[] = input.files.map((f) => ({ path: f.path, sha256: sha256Hex(f.data) }));
  const filesList = formatFilesList(digests);
  const sorted = [...input.files].sort((a, b) => Buffer.compare(Buffer.from(a.path, 'utf8'), Buffer.from(b.path, 'utf8')));
  return writeZip([
    { name: MANIFEST_ENTRY, data: input.manifest },
    { name: FILES_ENTRY, data: filesList },
    ...sorted.map((f) => ({ name: f.path, data: f.data })),
  ]);
}

/** Add or replace the signature of a package, after verifying everything else. */
export function signPackage(archive: Buffer, privateKeyPem: string | Buffer): Buffer {
  const privateKey = createPrivateKey(privateKeyPem);
  if (privateKey.asymmetricKeyType !== 'ed25519') throw new Error('the signing key is not an Ed25519 private key');
  const checked = verifyPackage(archive, { allowUnsigned: true, ignoreSignature: true });
  const payload = signedPayload(checked.canonicalManifest, checked.filesList);
  const doc: SignatureDocument = {
    encoding: SIGNATURE_ENCODING,
    algorithm: 'ed25519',
    keyFingerprint: keyFingerprint(createPublicKey(privateKey)),
    signature: edSign(null, payload, privateKey).toString('base64'),
  };
  const payloads = readZip(archive).filter((e) => !CONTROL_ENTRIES.includes(e.name));
  return writeZip([
    { name: MANIFEST_ENTRY, data: checked.control.get(MANIFEST_ENTRY)! },
    { name: FILES_ENTRY, data: checked.filesList },
    { name: SIGNATURE_ENTRY, data: Buffer.from(`${JSON.stringify(doc, null, 2)}\n`, 'utf8') },
    ...payloads.map((e) => ({ name: e.name, data: e.data })),
  ]);
}

export interface VerifyOptions {
  /** Trusted Ed25519 public keys (PEM or KeyObject). */
  trustedKeys?: ReadonlyArray<string | Buffer | KeyObject>;
  /** Accept a package without a signature (developer mode). A present signature must still verify. */
  allowUnsigned?: boolean;
  /** Internal: skip the signature entirely (used by `signPackage`). */
  ignoreSignature?: boolean;
  limits?: ZipLimits;
}

export interface VerifiedPackage {
  manifest: ImporterManifest;
  /** SHA-256 of the archive bytes: the identity of exactly what was distributed. */
  archiveSha256: string;
  canonicalManifest: Buffer;
  filesList: Buffer;
  files: FileDigest[];
  /** Payload entries by path (directories excluded). */
  payload: Map<string, Buffer>;
  /** The control entries present (`riaimporter.json`, `FILES.sha256`, `SIGNATURE`), as stored. */
  control: Map<string, Buffer>;
  /** The trusted key that signed it, or null for an accepted unsigned package. */
  signer: { keyFingerprint: string } | null;
}

/** Verify a package completely; throws `PackageVerificationError` with every problem found. */
export function verifyPackage(archive: Buffer, options: VerifyOptions = {}): VerifiedPackage {
  let entries: ZipEntry[];
  try {
    entries = readZip(archive, options.limits ?? DEFAULT_ZIP_LIMITS);
  } catch (err) {
    throw new PackageVerificationError([err instanceof Error ? err.message : String(err)]);
  }
  const problems = entryNamesProblems(entries.map((e) => e.name));
  if (problems.length > 0) throw new PackageVerificationError(problems);

  const byName = new Map(entries.filter((e) => !e.isDirectory).map((e) => [e.name, e.data]));
  const manifestBytes = byName.get(MANIFEST_ENTRY);
  const filesBytes = byName.get(FILES_ENTRY);
  const signatureBytes = byName.get(SIGNATURE_ENTRY);
  if (!manifestBytes) problems.push(`no ${MANIFEST_ENTRY}`);
  if (!filesBytes) problems.push(`no ${FILES_ENTRY}`);
  if (problems.length > 0) throw new PackageVerificationError(problems);

  // Manifest: strict JSON, then the manifest schema.
  let canonicalManifest: Buffer;
  let manifest: ImporterManifest | null = null;
  try {
    const parsed = parseStrictJson(manifestBytes!.toString('utf8'));
    canonicalManifest = canonicalJson(parsed);
    const result = parseImporterManifest(parsed);
    if (result.ok) manifest = result.manifest;
    else problems.push(...result.errors.map((e) => `${MANIFEST_ENTRY}: ${e}`));
  } catch (err) {
    throw new PackageVerificationError([`${MANIFEST_ENTRY}: ${err instanceof Error ? err.message : String(err)}`]);
  }

  // FILES.sha256 lists exactly the payload, with matching digests.
  let files: FileDigest[] = [];
  try {
    files = parseFilesList(filesBytes!);
  } catch (err) {
    problems.push(err instanceof Error ? err.message : String(err));
  }
  const payload = new Map<string, Buffer>();
  for (const [name, data] of byName) if (!CONTROL_ENTRIES.includes(name)) payload.set(name, data);
  const listed = new Set(files.map((f) => f.path));
  for (const f of files) {
    const data = payload.get(f.path);
    if (!data) problems.push(`${JSON.stringify(f.path)} is listed in ${FILES_ENTRY} but missing`);
    else if (sha256Hex(data) !== f.sha256) problems.push(`${JSON.stringify(f.path)} does not match its digest`);
  }
  for (const name of payload.keys()) if (!listed.has(name)) problems.push(`${JSON.stringify(name)} is not listed in ${FILES_ENTRY}`);

  // Paths the manifest names must be payload files.
  if (manifest) {
    const named = [manifest.entry, ...Object.values(manifest.metamodel.writes)];
    if (typeof manifest.properties === 'string') named.push(manifest.properties);
    if (manifest.configTemplate) named.push(manifest.configTemplate);
    if (typeof manifest.presentation.concepts === 'string') named.push(manifest.presentation.concepts);
    for (const p of named) if (!payload.has(p)) problems.push(`the manifest names ${JSON.stringify(p)}, which is not in the package`);
  }

  let signer: VerifiedPackage['signer'] = null;
  if (!options.ignoreSignature) {
    if (!signatureBytes) {
      if (!options.allowUnsigned) problems.push('the package is not signed');
    } else {
      const outcome = checkSignature(signatureBytes, signedPayload(canonicalManifest, filesBytes!), options.trustedKeys ?? []);
      if (typeof outcome === 'string') problems.push(outcome);
      else signer = outcome;
    }
  }
  if (problems.length > 0) throw new PackageVerificationError(problems);
  return {
    manifest: manifest!,
    archiveSha256: sha256Hex(archive),
    canonicalManifest,
    filesList: filesBytes!,
    files,
    payload,
    control: new Map(CONTROL_ENTRIES.filter((n) => byName.has(n)).map((n) => [n, byName.get(n)!])),
    signer,
  };
}

function checkSignature(
  bytes: Buffer,
  payload: Buffer,
  trustedKeys: ReadonlyArray<string | Buffer | KeyObject>,
): { keyFingerprint: string } | string {
  let doc: Partial<SignatureDocument>;
  try {
    doc = parseStrictJson(bytes.toString('utf8')) as Partial<SignatureDocument>;
  } catch (err) {
    return `${SIGNATURE_ENTRY}: ${err instanceof Error ? err.message : String(err)}`;
  }
  if (doc?.encoding !== SIGNATURE_ENCODING || doc.algorithm !== 'ed25519'
    || typeof doc.keyFingerprint !== 'string' || typeof doc.signature !== 'string') {
    return `${SIGNATURE_ENTRY} is not a ${SIGNATURE_ENCODING} document`;
  }
  const keys = trustedKeys.map((k) => (typeof k === 'string' || Buffer.isBuffer(k) ? createPublicKey(k) : k));
  const key = keys.find((k) => k.asymmetricKeyType === 'ed25519' && keyFingerprint(k) === doc.keyFingerprint);
  if (!key) return `signed by an untrusted key (${doc.keyFingerprint.slice(0, 16)}…)`;
  const signature = Buffer.from(doc.signature, 'base64');
  if (signature.length !== 64 || !edVerify(null, payload, key, signature)) return 'the signature does not verify';
  return { keyFingerprint: doc.keyFingerprint };
}
