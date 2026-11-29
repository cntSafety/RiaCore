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
 * The per-user settings directory for hosts without Electron.
 *
 * The desktop app uses Electron's `app.getPath('userData')` and passes it to
 * the core worker as `RIACORE_USER_DATA_DIR`. The CLI and the browser
 * development server have no Electron; they compute the packaged app's
 * location with the shared state resolver's rule (`resolveUserDataDir`, plan
 * WP15), so all hosts read the same per-user settings files.
 */

import * as os from 'node:os';
import { RIACORE_PRODUCT_NAME, resolveUserDataDir } from './state-resolver.js';

export { RIACORE_PRODUCT_NAME };

/**
 * Electron's `app.getPath('userData')` for the packaged desktop build:
 * `%APPDATA%\RiaCore` on Windows, `~/Library/Application Support/RiaCore` on
 * macOS, `$XDG_CONFIG_HOME/RiaCore` (default `~/.config/RiaCore`) elsewhere.
 * `RIACORE_USER_DATA_DIR`, when set, wins; the desktop host sets it for its
 * worker. Platform, environment and home are parameters so the conventions of
 * every platform can be tested on one.
 */
export function defaultUserDataDir(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
  home: string = os.homedir(),
): string {
  return resolveUserDataDir({ platform, env, home, productName: RIACORE_PRODUCT_NAME });
}
