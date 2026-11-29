#!/usr/bin/env node
/**
 * ria-importer-bundle — build an importer package's single entry (importer
 * plug-in plan WP7, proposal §1 "Self-contained bundle").
 *
 * Run it in the importer package directory, as package scripts are. It bundles
 * `src/importer-main.ts`, which calls `serveImporterProcess(definition)`, with
 * every dependency (the SDK harness, shared libraries such as
 * `@riacore/sysml-language`, and third-party code) into the manifest's
 * `entry`, `dist/importer.mjs`. The bundle may import Node built-in modules
 * only: the importer host process starts with `cwd` set to the package, no
 * `NODE_PATH`, and read access limited to the package and its inputs, so it
 * must resolve nothing outside the package directory.
 *
 * Beside the bundle it writes `dist/importer.bundle.json`: the bundle's
 * SHA-256 and every package whose files esbuild bundled (name, version,
 * directory relative to the package). The distribution build (plan WP18,
 * apps/desktop-host/scripts/importer-packages.cjs) writes the package's
 * third-party notices from it. The record is not part of a `.riaimporter`.
 *
 * Usage: ria-importer-bundle [--package <dir>]
 */

import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import { builtinModules } from 'node:module';
import * as path from 'node:path';
import { build } from 'esbuild';

const IMPORTER_ENTRY = 'dist/importer.mjs';
const IMPORTER_SOURCE = 'src/importer-main.ts';

/**
 * CommonJS dependencies inside an ES module bundle still call `require` for
 * built-in modules and read `__dirname`; define both from the bundle's own URL,
 * so asset paths resolve beside `dist/` as they do for `tsc` output.
 */
const BANNER = [
  "import { createRequire as __riaCreateRequire } from 'node:module';",
  "import { fileURLToPath as __riaFileURLToPath } from 'node:url';",
  "import { dirname as __riaDirname } from 'node:path';",
  'const require = __riaCreateRequire(import.meta.url);',
  'const __filename = __riaFileURLToPath(import.meta.url);',
  'const __dirname = __riaDirname(__filename);',
].join(' ');

const BUILTINS = new Set(builtinModules);

/** True for `node:fs`, `fs`, `fs/promises` and other built-in module specifiers. */
function isBuiltinSpecifier(specifier) {
  if (specifier.startsWith('node:')) return true;
  return BUILTINS.has(specifier) || BUILTINS.has(specifier.split('/')[0]);
}

async function bundleImporter(packageDir) {
  const manifestPath = path.join(packageDir, 'riaimporter.json');
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf-8'));
  if (manifest.entry !== IMPORTER_ENTRY) {
    throw new Error(`${manifestPath}: entry must be "${IMPORTER_ENTRY}", found ${JSON.stringify(manifest.entry)}`);
  }
  const source = path.join(packageDir, ...IMPORTER_SOURCE.split('/'));
  if (!fs.existsSync(source)) throw new Error(`missing bundle source ${source}`);
  const outfile = path.join(packageDir, ...IMPORTER_ENTRY.split('/'));

  const result = await build({
    absWorkingDir: packageDir,
    entryPoints: [source],
    outfile,
    bundle: true,
    platform: 'node',
    format: 'esm',
    target: 'node24',
    banner: { js: BANNER },
    keepNames: true,
    legalComments: 'eof',
    metafile: true,
    logLevel: 'silent',
  });
  // Dynamic resolution must be reviewed, never hidden by bundling.
  if (result.warnings.length > 0) {
    throw new Error(`bundling ${manifest.id} produced warnings:\n${result.warnings.map((w) => w.text).join('\n')}`);
  }
  const output = Object.values(result.metafile.outputs)[0];
  const external = [...new Set(output.imports.filter((i) => i.external).map((i) => i.path))];
  const foreign = external.filter((spec) => !isBuiltinSpecifier(spec));
  if (foreign.length > 0) {
    throw new Error(`${manifest.id}: the bundle imports modules outside the package: ${foreign.join(', ')}`);
  }
  const bytes = fs.readFileSync(outfile);
  const digest = crypto.createHash('sha256').update(bytes).digest('hex');
  writeBundledPackages(packageDir, result.metafile, digest);
  return {
    id: manifest.id,
    outfile,
    inputs: Object.keys(result.metafile.inputs).length,
    bytes: bytes.length,
    sha256: digest,
    builtins: external.sort(),
  };
}

/** The nearest directory at or above `file` whose package.json names a package. */
function owningPackage(file) {
  for (let dir = path.dirname(file); dir !== path.dirname(dir); dir = path.dirname(dir)) {
    const manifest = path.join(dir, 'package.json');
    if (!fs.existsSync(manifest)) continue;
    const pkg = JSON.parse(fs.readFileSync(manifest, 'utf-8'));
    if (typeof pkg.name === 'string' && typeof pkg.version === 'string') return { dir, name: pkg.name, version: pkg.version };
  }
  return null;
}

/**
 * Record which packages the bundle contains, from esbuild's inputs
 * (`dist/importer.bundle.json`, beside the bundle; plan WP18). The
 * distribution build reads it to write the package's third-party notices,
 * and refuses it when the recorded digest is not the bundle's.
 */
function writeBundledPackages(packageDir, metafile, digest) {
  const own = fs.realpathSync(packageDir);
  const found = new Map();
  for (const input of Object.keys(metafile.inputs)) {
    let file = path.resolve(packageDir, input);
    try { file = fs.realpathSync(file); } catch { continue; }
    const owner = owningPackage(file);
    if (!owner || fs.realpathSync(owner.dir) === own) continue;
    found.set(fs.realpathSync(owner.dir), owner);
  }
  const packages = [...found.entries()]
    .map(([dir, p]) => ({ name: p.name, version: p.version, dir: path.relative(own, dir).split(path.sep).join('/') }))
    .sort((a, b) => a.name.localeCompare(b.name, 'en') || a.version.localeCompare(b.version, 'en') || a.dir.localeCompare(b.dir, 'en'));
  const record = { encoding: 'ria-importer-bundle/1', entry: IMPORTER_ENTRY, sha256: digest, packages };
  fs.writeFileSync(path.join(packageDir, 'dist', 'importer.bundle.json'), `${JSON.stringify(record, null, 2)}\n`);
}

function packageDirFromArgs(argv) {
  const i = argv.indexOf('--package');
  return path.resolve(i >= 0 && argv[i + 1] ? argv[i + 1] : process.cwd());
}

bundleImporter(packageDirFromArgs(process.argv.slice(2))).then(
  (r) => console.log(`[ria-importer-bundle] ${r.id}: ${r.inputs} inputs, ${r.bytes} bytes, sha256 ${r.sha256}`),
  (err) => {
    console.error(`[ria-importer-bundle] ${err instanceof Error ? err.message : String(err)}`);
    process.exitCode = 1;
  },
);
