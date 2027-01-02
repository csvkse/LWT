#!/usr/bin/env node
'use strict';

/**
 * Static gate for LWT plugin runtime versioning (PLG-VER-GATE-01..04).
 * Ensures plugins declaring `versioning.enabled = true` in plugin.json:
 *   1. Do not hardcode stale semver defaults in lib/config.js (must default to 'latest' or 'auto').
 *   2. Declare valid ingress.controlPlane (platform_session + stripControlPrefix + routes.length > 0).
 *   3. Expose GET /versions and POST /versions/activate in lib/bridge.js (or via createVersionRoutes).
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const PLUGINS_DIR = path.join(ROOT, 'plugins');

const errors = [];
const checked = [];

for (const entry of fs.readdirSync(PLUGINS_DIR, { withFileTypes: true })) {
  if (!entry.isDirectory() || entry.name.startsWith('_')) continue;
  const pluginDir = path.join(PLUGINS_DIR, entry.name);
  const manifestPath = path.join(pluginDir, 'plugin.json');
  if (!fs.existsSync(manifestPath)) continue;

  let manifest;
  try {
    manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  } catch (err) {
    errors.push(`[${entry.name}] invalid plugin.json: ${err.message}`);
    continue;
  }

  const ver = manifest.versioning;
  if (!ver || ver.enabled !== true) continue;
  checked.push(entry.name);

  // PLG-VER-GATE-01: defaultSpec must be 'latest' or 'auto', and lib/config.js must not pin a semver default
  if (!['latest', 'auto'].includes(ver.defaultSpec || 'latest')) {
    errors.push(`[${entry.name}] PLG-VER-GATE-01: plugin.json versioning.defaultSpec must be 'latest' or 'auto' (got '${ver.defaultSpec}')`);
  }
  const configPath = path.join(pluginDir, 'lib', 'config.js');
  if (fs.existsSync(configPath)) {
    const cfgText = fs.readFileSync(configPath, 'utf8');
    const pinnedMatch = cfgText.match(/\b(dsh|cloudcli|paseo|coderaft|orca)Version\s*:\s*['"](\d+\.\d+\.\d+[^'"]*)['"]/);
    if (pinnedMatch) {
      errors.push(`[${entry.name}] PLG-VER-GATE-01: lib/config.js hardcodes ${pinnedMatch[1]}Version='${pinnedMatch[2]}' instead of 'latest'`);
    }
  }

  // PLG-VER-GATE-02: controlPlane contract
  const cp = manifest.ingress && manifest.ingress.controlPlane;
  const routes = manifest.ingress && manifest.ingress.routes;
  if (!cp || !cp.enabled || cp.stripControlPrefix !== true || cp.auth !== 'platform_session') {
    errors.push(`[${entry.name}] PLG-VER-GATE-02: ingress.controlPlane must have enabled=true, stripControlPrefix=true, auth='platform_session'`);
  }
  if (!Array.isArray(routes) || routes.length === 0) {
    errors.push(`[${entry.name}] PLG-VER-GATE-02: ingress.routes must be non-empty so ReactiveIngressRoutingTable registers the plugin`);
  }

  // PLG-VER-GATE-03: bridge.js exposes version endpoints or uses createVersionRoutes
  const bridgePath = path.join(pluginDir, 'lib', 'bridge.js');
  if (fs.existsSync(bridgePath)) {
    const bridgeText = fs.readFileSync(bridgePath, 'utf8');
    const hasFactory = bridgeText.includes('createVersionRoutes');
    const hasGet = bridgeText.includes("'GET /versions'") || bridgeText.includes('"GET /versions"');
    const hasAct = bridgeText.includes("'POST /versions/activate'") || bridgeText.includes('"POST /versions/activate"');
    if (!hasFactory && !(hasGet && hasAct)) {
      errors.push(`[${entry.name}] PLG-VER-GATE-03: lib/bridge.js must expose GET /versions & POST /versions/activate or use createVersionRoutes`);
    }
  }
}

if (errors.length > 0) {
  console.error('Plugin versioning gate FAILED:');
  for (const e of errors) console.error('  -', e);
  process.exit(1);
}

console.log(`Plugin versioning gate PASSED (${checked.length} plugins verified: ${checked.join(', ')})`);
