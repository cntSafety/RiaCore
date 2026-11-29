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
 * state-resolver.ts — where RiaCore keeps per-user and per-installation
 * state, for the desktop app and the CLI alike (importer plug-in plan WP15,
 * proposal §10 "One shared state resolver", RIA-GAP-121).
 *
 * A pure function of its input: platform, environment, home directory, the
 * application identity, the installation it serves and explicit overrides.
 * It reads no file and calls no Electron API, so the desktop main process,
 * its worker and the CLI compute the same directories from the same input.
 *
 * Directories:
 *
 * - `userDataDir`: the per-user base, Electron's `userData` for the packaged
 *   app (`%APPDATA%\<product>`, `~/Library/Application Support/<product>`,
 *   `$XDG_CONFIG_HOME/<product>` or `~/.config/<product>`), or an explicit
 *   `--user-data-dir`. The existing per-user settings stores live here.
 * - `configDir`: where `config.json`, the recent-workspace list and the app
 *   log live: `<portable dir>/<app file name>Data` for a portable build (the
 *   rule of `app-config.ts`), otherwise `userDataDir`.
 * - `importerStateDir` and `importerCacheDir`: importer enablement, approvals
 *   (WP16) and the extraction cache (WP14), machine-local and per user, under
 *   `userDataDir`, partitioned by distribution and installation identity:
 *   `importers/<distribution>/<installation key>/{state,cache}`. A portable
 *   copy and an installed copy therefore keep separate trust state, the CLI
 *   and the desktop app of one installation share it, and copying a portable
 *   folder carries no approval to another machine or user.
 *
 * The installation identity is the canonical installation directory:
 * resolved, separators normalized, and on Windows lower-cased; its SHA-256
 * (first 16 hex digits) is the key. Neither case nor Unicode normalization is
 * folded elsewhere: a case-sensitive macOS volume can hold `RiaCore` and
 * `riacore`, and Linux (like NTFS) keeps composed and decomposed names apart,
 * so folding would merge distinct installations and their approvals. Aliases
 * of one installation (symbolic links, junctions, another spelling on a
 * case-insensitive volume) are collapsed by the caller's `realpath`, which
 * returns the stored spelling, because this function does no I/O. Windows
 * directories with per-directory case sensitivity are not distinguished (a
 * recorded limit). Without an installation (a development
 * checkout or a standalone CLI) the caller passes the repository or package
 * root; with neither, resolution fails with a diagnostic instead of guessing
 * another trust store.
 */

import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
/** Electron's `productName` (see apps/desktop-host/electron-builder.yml). */
export const RIACORE_PRODUCT_NAME = 'RiaCore';

/** The distribution identity of this build until a distribution policy names another (WP16). */
export const RIACORE_DISTRIBUTION_ID = 'riacore';

export interface StateResolverInput {
  platform: NodeJS.Platform;
  env: Readonly<Record<string, string | undefined>>;
  home: string;
  /** Electron `productName` (`RiaCore`). */
  productName: string;
  /** Distribution identity (`riacore` for the public build). */
  distributionId: string;
  /**
   * The installation this process serves: the packaged app's resources
   * directory, a portable build's executable directory, or for development
   * and a standalone CLI the repository root. Canonical (symbolic links
   * resolved) when the caller can.
   */
  installationDir?: string | null;
  /**
   * The installation's resources directory, which holds `plugins/` (the
   * installation plug-in folder and `policy.json`, plan WP16). Defaults to
   * `RIACORE_RESOURCES_DIR`, else the installation directory. A portable
   * build passes it because its resources are a temporary extraction.
   */
  resourcesDir?: string | null;
  /** `development` for a repository checkout (no packaged installation). */
  development?: boolean;
  /** The app's file name for portable builds when the environment does not name it. */
  appName?: string;
  overrides?: { userDataDir?: string; installationDir?: string };
}

export interface ResolvedState {
  mode: 'installed' | 'portable' | 'development';
  userDataDir: string;
  configDir: string;
  installationDir: string;
  installationKey: string;
  importerStateDir: string;
  importerCacheDir: string;
  /** `<resources>/plugins`: `importers/` (installation plug-in folder) and `policy.json` (plan WP16). */
  pluginsDir: string;
}

export class StateResolutionError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'StateResolutionError';
  }
}

function pathApi(platform: NodeJS.Platform): typeof path.win32 {
  return platform === 'win32' ? path.win32 : path.posix;
}

/** The canonical form of an installation directory, for its identity. */
export function canonicalInstallationDir(dir: string, platform: NodeJS.Platform): string {
  const p = pathApi(platform);
  let resolved = p.resolve(dir);
  if (platform === 'win32') resolved = resolved.replace(/\//g, '\\');
  // Strip a trailing separator except on a root (`C:\`, `/`).
  if (resolved.length > p.parse(resolved).root.length) resolved = resolved.replace(/[\\/]+$/, '');
  return platform === 'win32' ? resolved.toLowerCase() : resolved;
}

const DISTRIBUTION_ID = /^[a-z0-9][a-z0-9-]{0,62}$/;

/**
 * The per-user base directory: an explicit override, `RIACORE_USER_DATA_DIR`
 * (which the desktop main process sets for its worker from Electron's
 * `userData`), else Electron's `userData` rule for the product name.
 */
export function resolveUserDataDir(
  input: Pick<StateResolverInput, 'platform' | 'env' | 'home' | 'productName'> & { overrides?: { userDataDir?: string } },
): string {
  const p = pathApi(input.platform);
  const env = input.env;
  if (input.overrides?.userDataDir) return p.resolve(input.overrides.userDataDir);
  if (env.RIACORE_USER_DATA_DIR) return p.resolve(env.RIACORE_USER_DATA_DIR);
  if (input.platform === 'win32') return p.join(env.APPDATA || p.join(input.home, 'AppData', 'Roaming'), input.productName);
  if (input.platform === 'darwin') return p.join(input.home, 'Library', 'Application Support', input.productName);
  return p.join(env.XDG_CONFIG_HOME || p.join(input.home, '.config'), input.productName);
}

/** Resolve every state directory; throws `StateResolutionError` when the input is ambiguous. */
export function resolveRiacoreState(input: StateResolverInput): ResolvedState {
  const p = pathApi(input.platform);
  if (!DISTRIBUTION_ID.test(input.distributionId)) throw new StateResolutionError(`invalid distribution identity '${input.distributionId}'`);
  const env = input.env;

  const userDataDir = resolveUserDataDir(input);

  const portableDir = env.PORTABLE_EXECUTABLE_DIR;
  // A portable build runs from a temporary extraction directory that changes
  // on every launch; its stable identity is the executable's directory.
  const installationRaw = input.overrides?.installationDir ?? (portableDir || input.installationDir || null);
  if (!installationRaw) {
    throw new StateResolutionError(
      'cannot tell which RiaCore installation this is: pass the installation directory (`--installation <path>`) ' +
      'or run from an installation or a repository checkout',
    );
  }
  // An explicit installation names another installation than the one this
  // process runs from, so the portable environment it inherited does not apply.
  const explicit = Boolean(input.overrides?.installationDir);
  const mode: ResolvedState['mode'] = explicit ? 'installed' : portableDir ? 'portable' : input.development ? 'development' : 'installed';
  const installationDir = p.resolve(installationRaw);
  const installationKey = createHash('sha256').update(canonicalInstallationDir(installationDir, input.platform), 'utf8').digest('hex').slice(0, 16);
  const configDir = portableDir && !explicit
    ? p.join(portableDir, `${env.PORTABLE_EXECUTABLE_APP_FILENAME ?? input.appName ?? input.productName}Data`)
    : userDataDir;
  const base = p.join(userDataDir, 'importers', input.distributionId, installationKey);
  return {
    mode,
    userDataDir,
    configDir,
    installationDir,
    installationKey,
    importerStateDir: p.join(base, 'state'),
    importerCacheDir: p.join(base, 'cache'),
    // An explicit installation's own resources; otherwise the resources this
    // process runs from.
    pluginsDir: p.join(p.resolve(explicit ? installationDir : (input.resourcesDir || env.RIACORE_RESOURCES_DIR || installationDir)), 'plugins'),
  };
}

/** The repository root of a development checkout, from app-core's location (`src/settings` or `dist/settings`). */
function repositoryRoot(): string {
  return path.resolve(__dirname, '..', '..', '..', '..');
}

/**
 * The state of this process (I/O allowed here, unlike the pure resolver):
 * the installation the desktop main process named for its worker
 * (`RIACORE_INSTALLATION_DIR`, `RIACORE_INSTALLATION_MODE`), an explicit
 * installation (CLI `--installation`), or the repository checkout this code
 * runs from. Symbolic links in the installation path are resolved first.
 */
export function hostRiacoreState(
  opts: { userDataDir?: string; installationDir?: string } = {},
  env: NodeJS.ProcessEnv = process.env,
): ResolvedState {
  const real = (dir: string): string => {
    try { return fs.realpathSync.native(dir); } catch { return dir; }
  };
  const named = env.RIACORE_INSTALLATION_DIR;
  // The portable executable's directory is the installation's identity; it
  // is canonicalized like any other installation directory.
  const portable = env.PORTABLE_EXECUTABLE_DIR ? { ...env, PORTABLE_EXECUTABLE_DIR: real(env.PORTABLE_EXECUTABLE_DIR) } : env;
  const overrides = {
    ...(opts.userDataDir ? { userDataDir: opts.userDataDir } : {}),
    // An explicit installation (CLI `--installation`) wins over the
    // environment, the portable one included.
    ...(opts.installationDir ? { installationDir: real(path.resolve(opts.installationDir)) } : {}),
  };
  return resolveRiacoreState({
    platform: process.platform,
    env: portable,
    home: os.homedir(),
    productName: RIACORE_PRODUCT_NAME,
    distributionId: RIACORE_DISTRIBUTION_ID,
    installationDir: real(named ?? repositoryRoot()),
    development: named ? env.RIACORE_INSTALLATION_MODE === 'development' : true,
    ...(Object.keys(overrides).length > 0 ? { overrides } : {}),
  });
}
