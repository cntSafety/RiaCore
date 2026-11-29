#!/usr/bin/env node
/**
 * ria-importer — pack, sign and validate `.riaimporter` packages, and
 * generate Ed25519 key pairs (importer plug-in plan WP14, proposal §12).
 * The implementation is `src/package/tool.ts` (built to `dist/`).
 *
 * Usage:
 *   ria-importer pack <package dir> [--out <file>]
 *   ria-importer sign <archive> --key <private key PEM> [--out <file>]
 *   ria-importer validate <archive> [--trusted-key <public key PEM>]... [--allow-unsigned]
 *   ria-importer keygen --private <file> --public <file>
 */
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { runImporterTool } = require('../dist/package/tool.js');
process.exitCode = runImporterTool(process.argv.slice(2));
