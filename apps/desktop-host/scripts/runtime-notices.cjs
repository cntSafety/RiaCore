const fs = require('node:fs');
const path = require('node:path');

const sourceNotice = path.resolve(__dirname, '../../../THIRD-PARTY-NOTICES.txt');

/**
 * Whether native-libs/ carries a dynamically linked OpenSSL: the macOS
 * after-pack step copies Homebrew's libssl/libcrypto there when a packaged
 * native module links them (mac-native-libraries.cjs). RiaGraph links OpenSSL
 * statically and ships its own license (license-bundle.cjs).
 */
function bundlesOpenSsl(nativeDir) {
  return fs.existsSync(nativeDir) && fs.readdirSync(nativeDir).some(name => /^lib(ssl|crypto)\./.test(name));
}

function validateRuntimeNotices(resourcesDir, platform) {
  const packagedNotice = path.join(resourcesDir, 'THIRD-PARTY-NOTICES.txt');
  if (!fs.existsSync(packagedNotice)) throw new Error(`Third-party runtime notices are missing: ${packagedNotice}`);
  if (!fs.readFileSync(packagedNotice).equals(fs.readFileSync(sourceNotice))) {
    throw new Error(`Third-party runtime notices differ from the release source: ${packagedNotice}`);
  }
  const nativeDir = path.join(resourcesDir, 'native-libs');
  if (platform === 'mac' && bundlesOpenSsl(nativeDir)) {
    for (const name of ['OpenSSL-LICENSE.txt', 'OpenSSL-AUTHORS.md', 'OpenSSL-VERSION.txt']) {
      const file = path.join(nativeDir, name);
      if (!fs.existsSync(file) || fs.readFileSync(file, 'utf8').trim().length === 0) {
        throw new Error(`OpenSSL license, attribution or version is missing or empty: ${file}`);
      }
    }
    // A bare major ("3") does not identify the code a user received, and only
    // OpenSSL 3 carries the Apache-2.0 terms reviewed for a GPL release.
    const version = fs.readFileSync(path.join(nativeDir, 'OpenSSL-VERSION.txt'), 'utf8').trim();
    if (!/^3\.\d+\.\d+[a-z]?$/.test(version)) {
      throw new Error(`Bundled OpenSSL version must be a complete 3.x.y version, found: ${version}`);
    }
  }
}

module.exports = { validateRuntimeNotices, bundlesOpenSsl };
