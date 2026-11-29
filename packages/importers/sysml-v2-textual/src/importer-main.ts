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
 * The bundled entry of this importer package (`dist/importer.mjs`, built by
 * `ria-importer-bundle`). RiaCore runs it as an importer host process: it
 * serves one `ria-importer/1` operation over the protocol pipes and exits.
 */
import { serveImporterProcess } from '@riacore/importer-sdk';
import { sysmlTextualImporter } from './sysml-textual-runtime.js';

serveImporterProcess(sysmlTextualImporter);
