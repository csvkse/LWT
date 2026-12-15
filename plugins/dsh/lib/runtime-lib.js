'use strict';

/**
 * Resolve the shared LWT bridge runtime library.
 *
 * In the container the library is baked into the image at /opt/lwt/lib.
 * Outside it (developer checkout, unit tests, CI) the same files live in the
 * repository at plugins/_runtime/lib, so a plugin can still be run and tested
 * without building an image.
 *
 * Resolution order:
 *   1. LWT_RUNTIME_LIB                    explicit override (tests, debugging)
 *   2. /opt/lwt/lib                       container layout
 *   3. <repo>/plugins/_runtime/lib        source checkout
 *
 * A missing library is a hard error: silently falling back to a plugin-local
 * copy would reintroduce the duplication this library exists to remove.
 *
 * @module lwt-runtime-resolver
 */

const fs = require('node:fs');
const path = require('node:path');

const CONTAINER_LIB = '/opt/lwt/lib';

/** Absolute path of the repository's source copy, derived from this file. */
function repoLib() {
  // plugins/<id>/lib/runtime-lib.js -> plugins/_runtime/lib
  return path.resolve(__dirname, '..', '..', '_runtime', 'lib');
}

function hasModule(dir, name) {
  try {
    return fs.existsSync(path.join(dir, `${name}.js`));
  } catch {
    return false;
  }
}

/**
 * @param {string} name  Module name inside the library, e.g. 'config'.
 * @returns {any} The required module.
 * @throws when no candidate directory provides it.
 */
function resolveLib(name) {
  const candidates = [];
  if (process.env.LWT_RUNTIME_LIB) candidates.push(process.env.LWT_RUNTIME_LIB);
  // The credential launcher can be hot-updated independently of the image.
  if (name === 'cmdc-auth') candidates.push('/app/data/plugins_data/_runtime/lib');
  candidates.push(CONTAINER_LIB);
  candidates.push(repoLib());

  for (const dir of candidates) {
    if (hasModule(dir, name)) return require(path.join(dir, name));
  }

  throw new Error(
    `lwt-plugin-runtime: cannot locate '${name}'. Looked in: ${candidates.join(', ')}. `
    + 'Build the image (which installs /opt/lwt/lib) or set LWT_RUNTIME_LIB to a checkout of plugins/_runtime/lib.'
  );
}

module.exports = { resolveLib, CONTAINER_LIB };
