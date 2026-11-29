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
 * tool.ts — the `ria-importer` command (importer plug-in plan WP14,
 * proposal §12): `pack`, `validate`, `sign` and `keygen`.
 *
 *   ria-importer pack <package dir> [--out <file>]
 *   ria-importer sign <archive> --key <private key PEM> [--out <file>]
 *   ria-importer validate <archive> [--trusted-key <public key PEM>]... [--allow-unsigned]
 *   ria-importer keygen --private <file> --public <file>
 *
 * `pack` collects the manifest's entry file, every file under the top-level
 * directories of the other paths the manifest names (for the in-repository
 * packages `importer-data/`), a top-level `LICENSES/` directory and top-level
 * `LICENSE*`/`NOTICE*` files, and writes `<id>-<version>.riaimporter`.
 * `validate` runs the verification the catalog runs. `keygen` writes a new
 * Ed25519 key pair to the given files (the private key with mode 0600 where
 * the platform supports it); it never chooses a location itself, so test
 * keys stay in the test's temporary directory and no key reaches a release
 * pipeline by default. All paths are resolved with path APIs; arguments are
 * an array, never a shell string.
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import { generateKeyPairSync } from 'node:crypto';
import { MANIFEST_FILE_NAME, parseImporterManifest } from '../manifest.js';
import { CONTROL_ENTRIES, parseStrictJson } from './canonical.js';
import { keyFingerprint, packPackage, PackageVerificationError, signPackage, verifyPackage } from './package.js';

function walk(dir: string, prefix: string, out: Map<string, string>): void {
  for (const d of fs.readdirSync(dir, { withFileTypes: true })) {
    const rel = `${prefix}/${d.name}`;
    const full = path.join(dir, d.name);
    if (d.isSymbolicLink()) throw new Error(`${rel} is a symbolic link; packages contain regular files only`);
    if (d.isDirectory()) walk(full, rel, out);
    else if (d.isFile()) out.set(rel, full);
  }
}

/** The payload files of a package directory, by POSIX path. */
export function collectPackageFiles(packageDir: string): { manifest: Buffer; files: Array<{ path: string; data: Buffer }> } {
  const manifestBytes = fs.readFileSync(path.join(packageDir, MANIFEST_FILE_NAME));
  const parsed = parseImporterManifest(parseStrictJson(manifestBytes.toString('utf8')));
  if (!parsed.ok) throw new Error(`${MANIFEST_FILE_NAME}: ${parsed.errors.join('; ')}`);
  const m = parsed.manifest;
  const named = [...Object.values(m.metamodel.writes)];
  if (typeof m.properties === 'string') named.push(m.properties);
  if (m.configTemplate) named.push(m.configTemplate);
  if (typeof m.presentation.concepts === 'string') named.push(m.presentation.concepts);
  const roots = new Set<string>();
  for (const p of named) {
    const top = p.split('/')[0];
    if (p.includes('/') && top !== 'dist') roots.add(top);
  }
  const files = new Map<string, string>();
  files.set(m.entry, path.join(packageDir, ...m.entry.split('/')));
  for (const p of named) files.set(p, path.join(packageDir, ...p.split('/')));
  for (const top of roots) walk(path.join(packageDir, top), top, files);
  if (fs.existsSync(path.join(packageDir, 'LICENSES'))) walk(path.join(packageDir, 'LICENSES'), 'LICENSES', files);
  for (const d of fs.readdirSync(packageDir, { withFileTypes: true })) {
    if (d.isFile() && /^(LICENSE|NOTICE)/i.test(d.name)) files.set(d.name, path.join(packageDir, d.name));
  }
  for (const name of CONTROL_ENTRIES) files.delete(name);
  return {
    manifest: manifestBytes,
    files: [...files].map(([p, full]) => ({ path: p, data: fs.readFileSync(full) })),
  };
}

function option(args: string[], name: string): string | undefined {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
}

function options(args: string[], name: string): string[] {
  const out: string[] = [];
  args.forEach((a, i) => { if (a === name && args[i + 1]) out.push(args[i + 1]); });
  return out;
}

/** Run the tool; returns the exit code. Output goes to the given writers. */
export function runImporterTool(argv: string[], out: (s: string) => void = (s) => process.stdout.write(s), err: (s: string) => void = (s) => process.stderr.write(s)): number {
  const [command, ...args] = argv;
  try {
    switch (command) {
      case 'pack': {
        const dir = path.resolve(args[0] ?? '.');
        const input = collectPackageFiles(dir);
        const archive = packPackage(input);
        const m = verifyPackage(archive, { allowUnsigned: true }).manifest;
        const target = path.resolve(option(args, '--out') ?? path.join(process.cwd(), `${m.id}-${m.version}.riaimporter`));
        fs.writeFileSync(target, archive);
        out(`${JSON.stringify({ archive: target, files: input.files.length, signed: false })}\n`);
        return 0;
      }
      case 'sign': {
        const file = path.resolve(args[0]);
        const key = option(args, '--key');
        if (!key) throw new Error('sign needs --key <private key PEM>');
        const signed = signPackage(fs.readFileSync(file), fs.readFileSync(path.resolve(key)));
        const target = path.resolve(option(args, '--out') ?? file);
        fs.writeFileSync(target, signed);
        out(`${JSON.stringify({ archive: target, signed: true })}\n`);
        return 0;
      }
      case 'validate': {
        const file = path.resolve(args[0]);
        const verified = verifyPackage(fs.readFileSync(file), {
          trustedKeys: options(args, '--trusted-key').map((k) => fs.readFileSync(path.resolve(k))),
          allowUnsigned: args.includes('--allow-unsigned'),
        });
        out(`${JSON.stringify({
          ok: true,
          id: verified.manifest.id,
          version: verified.manifest.version,
          archiveSha256: verified.archiveSha256,
          files: verified.files.length,
          signer: verified.signer,
        })}\n`);
        return 0;
      }
      case 'keygen': {
        const priv = option(args, '--private');
        const pub = option(args, '--public');
        if (!priv || !pub) throw new Error('keygen needs --private <file> and --public <file>');
        const { privateKey, publicKey } = generateKeyPairSync('ed25519');
        fs.writeFileSync(path.resolve(priv), privateKey.export({ type: 'pkcs8', format: 'pem' }), { mode: 0o600, flag: 'wx' });
        fs.writeFileSync(path.resolve(pub), publicKey.export({ type: 'spki', format: 'pem' }), { flag: 'wx' });
        out(`${JSON.stringify({ keyFingerprint: keyFingerprint(publicKey) })}\n`);
        return 0;
      }
      default:
        err('usage: ria-importer pack|sign|validate|keygen …\n');
        return 2;
    }
  } catch (e) {
    if (e instanceof PackageVerificationError) {
      out(`${JSON.stringify({ ok: false, problems: e.problems })}\n`);
      return 1;
    }
    err(`ria-importer: ${e instanceof Error ? e.message : String(e)}\n`);
    return 1;
  }
}
