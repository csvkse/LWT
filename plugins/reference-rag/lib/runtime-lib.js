'use strict';

/**
 * Resolve the shared LWT bridge runtime library.
 *
 * Resolution order:
 *   1. LWT_RUNTIME_LIB                    explicit override (tests, debugging)
 *   2. /opt/lwt/lib                       container layout
 *   3. <repo>/plugins/_runtime/lib        source checkout
 */

const fs = require('node:fs');
const path = require('node:path');

const CONTAINER_LIB = '/opt/lwt/lib';

function repoLib() {
  return path.resolve(__dirname, '..', '..', '_runtime', 'lib');
}

function hasModule(dir, name) {
  try {
    return fs.existsSync(path.join(dir, `${name}.js`));
  } catch {
    return false;
  }
}

function resolveLib(name) {
  const candidates = [];
  if (process.env.LWT_RUNTIME_LIB) candidates.push(process.env.LWT_RUNTIME_LIB);
  candidates.push(CONTAINER_LIB);
  candidates.push(repoLib());

  for (const dir of candidates) {
    if (hasModule(dir, name)) return require(path.join(dir, name));
  }

  throw new Error(
    `lwt-plugin-runtime: cannot locate '${name}'. Looked in: ${candidates.join(', ')}.`
  );
}

module.exports = { resolveLib, CONTAINER_LIB };
