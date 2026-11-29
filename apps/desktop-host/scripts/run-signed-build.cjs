// GitHub supplies the importer signing secret as PEM. Packaging accepts a
// file path so the PEM itself need not be inherited by build subprocesses.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

function runSignedBuild(command, args, environment = process.env) {
  const { RIACORE_IMPORTER_SIGNING_KEY_PEM: pem, ...env } = environment;
  if (!pem?.trim()) {
    const secret = env.RIACORE_PRIVATE_PRERELEASE === '1'
      ? 'RIACORE_IMPORTER_SIGNING_KEY'
      : 'RIACORE_IMPORTER_PRODUCTION_SIGNING_KEY';
    throw new Error(`The ${secret} Actions secret is required`);
  }
  const dir = fs.mkdtempSync(path.join(env.RUNNER_TEMP || os.tmpdir(), 'riacore-signing-'));
  try {
    const keyFile = path.join(dir, 'importer.pem');
    fs.writeFileSync(keyFile, pem, { mode: 0o600, flag: 'wx' });
    const child = spawnSync(command, args, {
      stdio: 'inherit', env: { ...env, RIACORE_IMPORTER_SIGNING_KEY: keyFile },
    });
    if (child.error) throw child.error;
    return child.status ?? 1;
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

if (require.main === module) process.exitCode = runSignedBuild(process.argv[2], process.argv.slice(3));
module.exports = { runSignedBuild };
