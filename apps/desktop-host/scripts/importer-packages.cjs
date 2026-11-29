/**
 * importer-packages.cjs — the distribution's importer plug-ins (importer
 * plug-in plan WP18, proposal §2 "Plug-in folders", §11, §12).
 *
 * Every in-repository importer package (a directory under packages/importers/
 * with a riaimporter.json) is packed with the SDK's packaging code into
 * `<id>-<version>.riaimporter`, together with its notices (LICENSE and a
 * LICENSES/ inventory of the third-party code its bundle contains), signed,
 * and written to `<plugins>/importers/`. Beside them go `<plugins>/policy.json`
 * (from importer-distribution.json, with the signing key as the only trusted
 * publisher key), `<plugins>/keys/<name>.pem` and `<plugins>/importer-packages.json`
 * (what was built and with which key). The packaged app ships `<plugins>` as
 * `resources/plugins`, where the catalog reads it like any installation
 * plug-in folder; no importer package is staged under app/node_modules.
 *
 * Keys (plan stop condition 4). This script never creates, stores or reads a
 * production key by itself:
 *
 * - A **release build** (`RIACORE_RELEASE_BUILD=1`) needs the production key
 *   slot of importer-distribution.json (`releaseKey.name`, `releaseKey.publicKeyPem`)
 *   and the matching private key in the file `RIACORE_IMPORTER_SIGNING_KEY`.
 *   The slot is empty until the requester provides keys, so a release build
 *   fails here, loudly, before anything is staged. A development key is never
 *   accepted. Private RCs use the separately pinned privatePrereleaseKey
 *   when RIACORE_PRIVATE_PRERELEASE=1.
 * - Any other build signs with a **development key**: the key in
 *   `RIACORE_IMPORTER_SIGNING_KEY` (named by `RIACORE_IMPORTER_SIGNING_KEY_NAME`,
 *   which must contain "development"), or else a key pair generated in memory
 *   for this build only and discarded afterwards; its public key is shipped as
 *   `riacore-development`. importer-packages.json records `development: true`,
 *   and validate-package.cjs refuses such a package in a release build.
 *
 * Usage:
 *   node importer-packages.cjs --out <plugins dir>       build and validate
 *   node importer-packages.cjs --check <plugins dir>     validate a staged directory
 * `RIACORE_RELEASE_BUILD=1` applies the release rules to both.
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { createInventory, publicLicenseSource } = require('./license-bundle.cjs');

const desktopHostDir = path.resolve(__dirname, '..');
const repoRoot = path.resolve(desktopHostDir, '..', '..');
const DISTRIBUTION_FILE = path.join(desktopHostDir, 'importer-distribution.json');
const IMPORTERS_ROOT = path.join(repoRoot, 'packages', 'importers');
const MANIFEST = 'riaimporter.json';
const EXTENSION = '.riaimporter';
const INFO_FILE = 'importer-packages.json';
const INFO_ENCODING = 'ria-importer-distribution/1';
const DEVELOPMENT_KEY_NAME = 'riacore-development';
const KEY_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const POLICY_FIELDS = ['workspaceImporters', 'allowUserKeys', 'allowDeveloperMode', 'allowApproveOnRun', 'blockedImporters'];

/** The SDK packaging entry (built by `pnpm build:core`). */
function packageSdk() {
  try {
    return require('@riacore/importer-sdk/dist/package/index.js');
  } catch (error) {
    throw new Error(`The importer SDK packaging code is not built (${error.message}). Run pnpm build:core first.`);
  }
}

const readJson = (file) => JSON.parse(fs.readFileSync(file, 'utf8'));
const sha256 = (data) => crypto.createHash('sha256').update(data).digest('hex');
const isRelease = (env = process.env) => env.RIACORE_RELEASE_BUILD === '1';

/** In-repository importer packages: directories under packages/importers with a manifest. */
function builtinImporterPackageDirs(root = IMPORTERS_ROOT) {
  if (!fs.existsSync(root)) return [];
  return fs.readdirSync(root, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && fs.existsSync(path.join(root, entry.name, MANIFEST)))
    .map((entry) => path.join(root, entry.name))
    .sort();
}

/** importer-distribution.json: the shipped policy and the production key slot. */
function readDistribution(file = DISTRIBUTION_FILE, env = process.env) {
  const doc = readJson(file);
  const problems = [];
  const policy = doc.policy ?? {};
  for (const key of Object.keys(policy)) {
    if (!POLICY_FIELDS.includes(key)) problems.push(`policy.${key} is not a distribution policy field (trustedPublisherKeys is written from the signing key)`);
  }
  const slot = isRelease(env) && env.RIACORE_PRIVATE_PRERELEASE === '1' ? 'privatePrereleaseKey' : 'releaseKey';
  const releaseKey = doc[slot] ?? {};
  if (releaseKey.name !== null && releaseKey.name !== undefined && (!KEY_NAME.test(releaseKey.name) || /development/i.test(releaseKey.name))) {
    problems.push(`${slot}.name ${JSON.stringify(releaseKey.name)} must be a file name without "development"`);
  }
  if (releaseKey.publicKeyPem !== null && releaseKey.publicKeyPem !== undefined && typeof releaseKey.publicKeyPem !== 'string') {
    problems.push(`${slot}.publicKeyPem must be an Ed25519 public key in PEM form, or null`);
  }
  if (problems.length) throw new Error(`${file}: ${problems.join('; ')}`);
  return { policy, releaseKey: { name: releaseKey.name ?? null, publicKeyPem: releaseKey.publicKeyPem ?? null } };
}

function ed25519Public(pem, what) {
  const key = crypto.createPublicKey(pem);
  if (key.asymmetricKeyType !== 'ed25519') throw new Error(`${what} is not an Ed25519 key`);
  return key;
}

/** The release key slot's fingerprint, or null when the slot is empty. */
function releaseKeyFingerprint(distribution) {
  const { name, publicKeyPem } = distribution.releaseKey;
  if (!name || !publicKeyPem) return null;
  return packageSdk().keyFingerprint(ed25519Public(publicKeyPem, 'releaseKey.publicKeyPem'));
}

class ReleaseSigningError extends Error {
  constructor(message) {
    super(`RELEASE BLOCKED: ${message}`);
    this.name = 'ReleaseSigningError';
  }
}

/**
 * The key this build signs with. Returns `{ name, privateKeyPem, publicKeyPem,
 * fingerprint, development }`; the private key exists only in memory.
 */
function resolveSigning({ release = isRelease(), env = process.env, distribution = readDistribution(DISTRIBUTION_FILE, env) } = {}) {
  const sdk = packageSdk();
  const slotFingerprint = releaseKeyFingerprint(distribution);
  const fromFile = (file) => {
    const privateKey = crypto.createPrivateKey(fs.readFileSync(path.resolve(file)));
    if (privateKey.asymmetricKeyType !== 'ed25519') throw new Error(`${file} is not an Ed25519 private key`);
    const publicKey = crypto.createPublicKey(privateKey);
    return {
      privateKeyPem: privateKey.export({ type: 'pkcs8', format: 'pem' }),
      publicKeyPem: publicKey.export({ type: 'spki', format: 'pem' }),
      fingerprint: sdk.keyFingerprint(publicKey),
    };
  };
  if (release) {
    if (!slotFingerprint) {
      throw new ReleaseSigningError(
        `the production importer signing key slot in ${path.relative(repoRoot, DISTRIBUTION_FILE)} (releaseKey) is empty. ` +
        'Built-in importers must be signed with the RiaCore distribution key; no production key has been provided yet. ' +
        'Development keys are refused for releases.',
      );
    }
    if (!env.RIACORE_IMPORTER_SIGNING_KEY) {
      throw new ReleaseSigningError('RIACORE_IMPORTER_SIGNING_KEY (the file with the production importer signing key) is not set.');
    }
    const key = fromFile(env.RIACORE_IMPORTER_SIGNING_KEY);
    if (key.fingerprint !== slotFingerprint) {
      throw new ReleaseSigningError(`the key in RIACORE_IMPORTER_SIGNING_KEY (${key.fingerprint}) is not the production key of the slot (${slotFingerprint}).`);
    }
    return { name: distribution.releaseKey.name, ...key, development: false };
  }
  if (env.RIACORE_IMPORTER_SIGNING_KEY) {
    const key = fromFile(env.RIACORE_IMPORTER_SIGNING_KEY);
    if (key.fingerprint === slotFingerprint) return { name: distribution.releaseKey.name, ...key, development: false };
    const name = env.RIACORE_IMPORTER_SIGNING_KEY_NAME;
    if (!name || !KEY_NAME.test(name) || !/development/i.test(name)) {
      throw new Error('RIACORE_IMPORTER_SIGNING_KEY_NAME must name a development key: a file name containing "development".');
    }
    return { name, ...key, development: true };
  }
  const { privateKey, publicKey } = crypto.generateKeyPairSync('ed25519');
  return {
    name: DEVELOPMENT_KEY_NAME,
    privateKeyPem: privateKey.export({ type: 'pkcs8', format: 'pem' }),
    publicKeyPem: publicKey.export({ type: 'spki', format: 'pem' }),
    fingerprint: sdk.keyFingerprint(publicKey),
    development: true,
  };
}

/** Make the files of a tree writable, then remove it (extracted caches are read-only). */
function removeTree(dir) {
  if (!fs.existsSync(dir)) return;
  const walk = (d) => {
    for (const entry of fs.readdirSync(d, { withFileTypes: true })) {
      const full = path.join(d, entry.name);
      if (entry.isDirectory()) walk(full);
      else { try { fs.chmodSync(full, 0o644); } catch { /* best effort */ } }
    }
  };
  walk(dir);
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
}

function filesUnder(dir, prefix) {
  const out = [];
  const walk = (d, rel) => {
    for (const entry of fs.readdirSync(d, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const full = path.join(d, entry.name);
      const r = `${rel}/${entry.name}`;
      if (entry.isDirectory()) walk(full, r);
      else out.push({ path: r, data: fs.readFileSync(full) });
    }
  };
  walk(dir, prefix);
  return out;
}

/**
 * The package directories bundled into an importer's entry, from the record
 * `ria-importer-bundle` writes beside it (`dist/importer.bundle.json`). The
 * record must describe the current bundle.
 */
function bundledPackageDirs(packageDir) {
  const manifest = readJson(path.join(packageDir, MANIFEST));
  const entry = path.join(packageDir, ...String(manifest.entry).split('/'));
  const recordFile = path.join(packageDir, 'dist', 'importer.bundle.json');
  if (!fs.existsSync(entry) || !fs.existsSync(recordFile)) {
    throw new Error(`${manifest.id}: ${manifest.entry} or its bundle record dist/importer.bundle.json is missing in ${packageDir}. Run pnpm build:core first.`);
  }
  const record = readJson(recordFile);
  if (record.encoding !== 'ria-importer-bundle/1' || record.sha256 !== sha256(fs.readFileSync(entry))) {
    throw new Error(`${manifest.id}: dist/importer.bundle.json does not describe the current ${manifest.entry}. Rebuild the package.`);
  }
  return record.packages.map((p) => {
    const dir = path.resolve(packageDir, ...p.dir.split('/'));
    const pkg = readJson(path.join(dir, 'package.json'));
    if (pkg.name !== p.name || pkg.version !== p.version) throw new Error(`${manifest.id}: bundled package ${p.name}@${p.version} is no longer at ${dir}. Rebuild the package.`);
    return dir;
  });
}

/**
 * The package's third-party notices as `LICENSES/…` payload files: a license
 * inventory of exactly the packages its bundle contains (esbuild's inputs),
 * written like the release notices.
 */
function importerNotices(packageDir, manifest) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'riacore-importer-notices-'));
  try {
    const inventory = createInventory(tmp, {
      fields: { importer: { id: manifest.id, version: manifest.version } },
      title: `${manifest.displayName} ${manifest.version} (${manifest.id}): third-party license inventory`,
      preamble: [
        `This importer is published by ${manifest.publisher} under GPL-3.0-or-later (see LICENSE).`,
        'Its bundle (dist/importer.mjs) contains the third-party packages listed here, which',
        'retain their own licenses. Original texts and publisher attribution are supplied in',
        'the referenced files.',
      ],
    });
    for (const dir of bundledPackageDirs(packageDir)) inventory.addPackage(dir, 'importer');
    const saved = inventory.save();
    return { files: filesUnder(tmp, 'LICENSES'), components: saved.components.map((c) => c.id) };
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

/** Pack, add notices, sign and verify one importer package. */
function buildImporterArchive(packageDir, signing) {
  const sdk = packageSdk();
  const manifest = readJson(path.join(packageDir, MANIFEST));
  const entry = path.join(packageDir, ...String(manifest.entry).split('/'));
  if (!fs.existsSync(entry)) throw new Error(`${manifest.id}: ${manifest.entry} is not built in ${packageDir}. Run pnpm build:core first.`);
  if (fs.existsSync(path.join(packageDir, 'LICENSES'))) {
    throw new Error(`${packageDir} has its own LICENSES/ directory; the distribution build writes LICENSES/ from the package's dependencies.`);
  }
  const input = sdk.collectPackageFiles(packageDir);
  const notices = importerNotices(packageDir, manifest);
  const files = [...input.files, ...notices.files];
  if (!files.some((f) => !f.path.includes('/') && /^(LICENSE|COPYING)/i.test(f.path))) {
    files.push({ path: 'LICENSE', data: fs.readFileSync(publicLicenseSource()) });
  }
  const archive = sdk.signPackage(sdk.packPackage({ manifest: input.manifest, files }), signing.privateKeyPem);
  const verified = sdk.verifyPackage(archive, { trustedKeys: [signing.publicKeyPem] });
  return {
    importerId: verified.manifest.id,
    version: verified.manifest.version,
    file: `${verified.manifest.id}-${verified.manifest.version}${EXTENSION}`,
    archive,
    sha256: verified.archiveSha256,
    payloadFiles: verified.files.length,
    thirdPartyComponents: notices.components,
  };
}

/** The policy the distribution ships, with `keyName` as its only trusted publisher key. */
function distributionPolicy(distribution, keyName) {
  const p = distribution.policy;
  return {
    workspaceImporters: p.workspaceImporters ?? 'signed',
    trustedPublisherKeys: [keyName],
    allowUserKeys: p.allowUserKeys ?? false,
    allowDeveloperMode: p.allowDeveloperMode ?? false,
    allowApproveOnRun: p.allowApproveOnRun ?? true,
    blockedImporters: p.blockedImporters ?? [],
  };
}

/** Build the plug-in directory: signed packages, policy, key and build record. */
function stageImporterPackages({
  pluginsDir,
  packageDirs = builtinImporterPackageDirs(),
  env = process.env,
  release = isRelease(env),
  distribution = readDistribution(DISTRIBUTION_FILE, env),
  appCatalogCheck = true,
  signing = null,
} = {}) {
  if (!pluginsDir) throw new Error('stageImporterPackages needs pluginsDir');
  // Resolve the key first (or take the one the caller resolved before it
  // cleaned anything): a release build without a production key fails before
  // anything is written.
  signing = signing ?? resolveSigning({ release, env, distribution });
  if (packageDirs.length === 0) throw new Error(`no importer packages found under ${IMPORTERS_ROOT}`);
  removeTree(pluginsDir);
  fs.mkdirSync(path.join(pluginsDir, 'importers'), { recursive: true });
  fs.mkdirSync(path.join(pluginsDir, 'keys'), { recursive: true });
  const packages = [];
  for (const dir of packageDirs) {
    const built = buildImporterArchive(dir, signing);
    if (packages.some((p) => p.file === built.file)) throw new Error(`two packages build ${built.file}`);
    fs.writeFileSync(path.join(pluginsDir, 'importers', built.file), built.archive);
    const { archive, ...record } = built;
    packages.push(record);
    console.log(`[RiaCore]   + ${built.file} (${built.payloadFiles} files, ${built.thirdPartyComponents.length} third-party components, sha256 ${built.sha256.slice(0, 12)})`);
  }
  fs.writeFileSync(path.join(pluginsDir, 'keys', `${signing.name}.pem`), signing.publicKeyPem);
  fs.writeFileSync(path.join(pluginsDir, 'policy.json'), `${JSON.stringify(distributionPolicy(distribution, signing.name), null, 2)}\n`);
  const info = {
    encoding: INFO_ENCODING,
    signingKey: { name: signing.name, fingerprint: signing.fingerprint, development: signing.development },
    packages,
  };
  fs.writeFileSync(path.join(pluginsDir, INFO_FILE), `${JSON.stringify(info, null, 2)}\n`);
  if (signing.development) {
    console.warn(`[RiaCore] Importer packages are signed with the DEVELOPMENT key ${signing.name} (${signing.fingerprint.slice(0, 16)}); release builds refuse it.`);
  }
  validateStagedImporterPackages(pluginsDir, { release, distribution, appCatalogCheck });
  return info;
}

/**
 * Check a staged or packaged plug-in directory: every package verifies against
 * the shipped policy key, matches the build record and carries its notices;
 * in a release build the key must be the production key. With
 * `appCatalogCheck`, app-core's own plug-in scan must accept every package as
 * a usable installation package. Returns the packages and their components.
 */
function validateStagedImporterPackages(pluginsDir, { release = isRelease(), distribution = readDistribution(), appCatalogCheck = false } = {}) {
  const sdk = packageSdk();
  const problems = [];
  const infoFile = path.join(pluginsDir, INFO_FILE);
  if (!fs.existsSync(infoFile)) throw new Error(`${infoFile} is missing: the importer plug-ins were not staged`);
  const info = readJson(infoFile);
  if (info.encoding !== INFO_ENCODING) problems.push(`${INFO_FILE} is not a ${INFO_ENCODING} document`);
  const policy = readJson(path.join(pluginsDir, 'policy.json'));
  const keyName = info.signingKey?.name;
  if (!Array.isArray(policy.trustedPublisherKeys) || policy.trustedPublisherKeys.length !== 1 || policy.trustedPublisherKeys[0] !== keyName) {
    problems.push(`policy.json must trust exactly the signing key ${JSON.stringify(keyName)}`);
  }
  const keyFile = path.join(pluginsDir, 'keys', `${keyName}.pem`);
  let publicKeyPem = null;
  try {
    publicKeyPem = fs.readFileSync(keyFile, 'utf8');
    const fingerprint = sdk.keyFingerprint(ed25519Public(publicKeyPem, keyFile));
    if (fingerprint !== info.signingKey.fingerprint) problems.push(`${keyFile} is not the key the packages were signed with`);
  } catch (error) {
    problems.push(`cannot read the signing key ${keyFile}: ${error.message}`);
  }
  if (release) {
    const slot = releaseKeyFingerprint(distribution);
    if (info.signingKey?.development || /development/i.test(String(keyName))) {
      problems.push(`RELEASE BLOCKED: the importer packages are signed with the development key ${keyName}`);
    } else if (!slot || info.signingKey.fingerprint !== slot) {
      problems.push('RELEASE BLOCKED: the importer packages are not signed with the production key of importer-distribution.json');
    }
  }
  const listed = new Map((info.packages ?? []).map((p) => [p.file, p]));
  const dir = path.join(pluginsDir, 'importers');
  const files = fs.existsSync(dir) ? fs.readdirSync(dir).filter((f) => f.toLowerCase().endsWith(EXTENSION)).sort() : [];
  const packages = [];
  for (const file of files) {
    const record = listed.get(file);
    listed.delete(file);
    if (!record) { problems.push(`${file} is not in ${INFO_FILE}`); continue; }
    let verified;
    try {
      verified = sdk.verifyPackage(fs.readFileSync(path.join(dir, file)), { trustedKeys: publicKeyPem ? [publicKeyPem] : [] });
    } catch (error) {
      problems.push(`${file}: ${(error.problems ?? [error.message]).join('; ')}`);
      continue;
    }
    if (file !== `${verified.manifest.id}-${verified.manifest.version}${EXTENSION}`) problems.push(`${file} must be named ${verified.manifest.id}-${verified.manifest.version}${EXTENSION}`);
    if (verified.archiveSha256 !== record.sha256) problems.push(`${file} differs from the build record`);
    for (const required of ['LICENSE', 'LICENSES/inventory.json', 'LICENSES/THIRD-PARTY-LICENSES.txt']) {
      if (!verified.payload.has(required)) problems.push(`${file} has no ${required}`);
    }
    const inventory = verified.payload.has('LICENSES/inventory.json') ? JSON.parse(verified.payload.get('LICENSES/inventory.json').toString('utf8')) : { components: [] };
    for (const component of inventory.components) {
      for (const f of component.files) {
        const data = verified.payload.get(`LICENSES/${f.path}`);
        if (!data || sha256(data) !== f.sha256) problems.push(`${file}: the notice ${f.path} of ${component.id} is missing or modified`);
      }
    }
    packages.push({ file, importerId: verified.manifest.id, version: verified.manifest.version, sha256: verified.archiveSha256, components: inventory.components.map((c) => c.id) });
  }
  for (const file of listed.keys()) problems.push(`${file} is in ${INFO_FILE} but missing`);
  if (packages.length === 0) problems.push(`no importer packages in ${dir}`);
  if (appCatalogCheck && problems.length === 0) problems.push(...appCatalogProblems(pluginsDir, packages));
  if (problems.length) throw new Error(`Importer plug-ins in ${pluginsDir} are not valid:\n  ${problems.join('\n  ')}`);
  return { signingKey: info.signingKey, packages };
}

/** app-core's plug-in scan over the directory, without built-in packages, user keys or a workspace. */
function appCatalogProblems(pluginsDir, packages) {
  let plugins, policy;
  try {
    plugins = require('@riacore/app-core/dist/importers/importer-plugins.js');
    policy = require('@riacore/app-core/dist/importers/importer-policy.js');
  } catch (error) {
    return [`app-core is not built (${error.message}); run pnpm build:core first`];
  }
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'riacore-plugin-check-'));
  try {
    const scan = plugins.scanImporterPlugins({
      pluginsDir,
      workspaceRoot: null,
      cacheDir: path.join(tmp, 'cache'),
      builtinDirs: [],
      trustStore: new policy.ImporterTrustStore(() => path.join(tmp, 'state')),
    });
    const problems = scan.policy.problems.map((p) => `policy: ${p}`);
    for (const record of scan.records) {
      if (record.status !== 'usable' || record.signature.state !== 'trusted' || record.builtIn || record.folder !== 'installation') {
        problems.push(`${record.key}: the app would not use it (${record.status}, signature ${record.signature.state}${record.problems.length ? `: ${record.problems.join('; ')}` : ''})`);
      }
    }
    if (scan.records.length !== packages.length) problems.push(`the app sees ${scan.records.length} packages, ${packages.length} were staged`);
    return problems;
  } finally {
    removeTree(tmp);
  }
}

/**
 * The staged worker bundle must contain no importer code: no esbuild input
 * may lie inside an importer package directory.
 */
function assertWorkerHasNoImporterCode(metafile, packageDirs = builtinImporterPackageDirs(), workingDir = repoRoot) {
  const offenders = [];
  for (const input of Object.keys(metafile.inputs ?? {})) {
    const abs = path.resolve(workingDir, input);
    let real = abs;
    try { real = fs.realpathSync.native(abs); } catch { /* virtual or removed input */ }
    for (const dir of packageDirs) {
      for (const candidate of new Set([abs, real])) {
        const rel = path.relative(dir, candidate);
        if (rel && !rel.startsWith('..') && !path.isAbsolute(rel)) offenders.push(input);
      }
    }
  }
  if (offenders.length) {
    throw new Error(`The packaged worker bundle contains importer code, which must run only as importer plug-ins:\n  ${[...new Set(offenders)].join('\n  ')}`);
  }
}

module.exports = {
  DEVELOPMENT_KEY_NAME,
  INFO_FILE,
  ReleaseSigningError,
  assertWorkerHasNoImporterCode,
  builtinImporterPackageDirs,
  buildImporterArchive,
  bundledPackageDirs,
  distributionPolicy,
  readDistribution,
  removeTree,
  resolveSigning,
  stageImporterPackages,
  validateStagedImporterPackages,
};

if (require.main === module) {
  const value = (name) => { const i = process.argv.indexOf(name); return i < 0 ? undefined : process.argv[i + 1]; };
  try {
    if (value('--out')) {
      const info = stageImporterPackages({ pluginsDir: path.resolve(value('--out')) });
      console.log(JSON.stringify({ pluginsDir: path.resolve(value('--out')), signingKey: info.signingKey, packages: info.packages.map(({ file, sha256: digest }) => ({ file, sha256: digest })) }, null, 2));
    } else if (value('--check')) {
      const result = validateStagedImporterPackages(path.resolve(value('--check')), { appCatalogCheck: true });
      console.log(JSON.stringify(result, null, 2));
    } else {
      console.error('Use --out <plugins dir> to build or --check <plugins dir> to validate (RIACORE_RELEASE_BUILD=1 for release rules).');
      process.exitCode = 2;
    }
  } catch (error) {
    console.error(`[RiaCore] ${error.message}`);
    process.exitCode = 1;
  }
}
