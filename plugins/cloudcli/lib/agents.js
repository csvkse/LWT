'use strict';

/**
 * Built-in coding agents bundled with CloudCLI.
 *
 * CloudCLI ships Claude Code and Codex as npm platform packages. A full
 * `npm install` has been observed to leave some of their executables truncated
 * to a single byte (identical nanosecond mtimes on every affected file), which
 * still passes npm's own bookkeeping: the package is present, only the binary
 * is unusable. Installing the same package in isolation writes it correctly, so
 * the repair is a targeted reinstall of just the platform packages.
 *
 * This module owns three things:
 *   - locating each agent executable inside the active CloudCLI tree
 *   - verifying and repairing them after install
 *   - publishing them into CloudCLI's own private bin directory (inside the
 *     plugin volume), which is prepended only to processes CloudCLI spawns
 *
 * Shared/global PATH directories are owned by agents-hub. This module never
 * creates, overwrites or deletes entries there, except to remove legacy shims
 * it published itself (regular files carrying its ownership marker).
 */

const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const runtime = require('./runtime');
const { resolveLib } = require('./runtime-lib');
const { isMusl: sharedIsMusl } = resolveLib('runtime');

/**
 * Directory where this module's own shims live. It sits inside the plugin's
 * volume (not on the global PATH) and is prepended to PATH only for processes
 * CloudCLI spawns; see cloudcli.js buildEnv().
 */
function privateShimDir() {
  return path.join(runtime.RUNTIME_DIR, 'agent-bin');
}

/**
 * Legacy global directories this module used to publish into before
 * agents-hub became the single owner of ~/.local/bin. Migration scans them to
 * remove only marker-bearing files this module created.
 */
const LEGACY_SHIM_DIRS = ['/usr/local/sbin', '/usr/local/bin'];

function homeDir() {
  return process.env.HOME || '/root';
}

/** Per-user npm global bin directory; only scanned during legacy cleanup. */
function legacyUserBinDir() {
  return path.join(homeDir(), '.local', 'bin');
}

/**
 * Executables worth exposing. `runner` is how the shim invokes it: a real ELF
 * runs directly, a JS entry point needs the managed Node runtime.
 */
/** True on musl (Alpine) hosts; glibc hosts (Debian) use the unsuffixed platform package. */
function isMusl() {
  return sharedIsMusl();
}

const CLAUDE_CANDIDATES_MUSL = [
  'node_modules/@anthropic-ai/claude-agent-sdk-linux-x64-musl/claude',
  'node_modules/@anthropic-ai/claude-agent-sdk-linux-arm64-musl/claude',
  'node_modules/@anthropic-ai/claude-agent-sdk-linux-x64/claude',
  'node_modules/@anthropic-ai/claude-agent-sdk-linux-arm64/claude'
];
const CLAUDE_CANDIDATES_GLIBC = [
  'node_modules/@anthropic-ai/claude-agent-sdk-linux-x64/claude',
  'node_modules/@anthropic-ai/claude-agent-sdk-linux-arm64/claude',
  'node_modules/@anthropic-ai/claude-agent-sdk-linux-x64-musl/claude',
  'node_modules/@anthropic-ai/claude-agent-sdk-linux-arm64-musl/claude'
];

const AGENT_SPECS = [
  {
    id: 'claude',
    label: 'Claude Code',
    packages: ['@anthropic-ai/claude-agent-sdk', `@anthropic-ai/claude-agent-sdk-linux-${process.arch === 'arm64' ? 'arm64' : 'x64'}${isMusl() ? '-musl' : ''}`],
    candidates: isMusl() ? CLAUDE_CANDIDATES_MUSL : CLAUDE_CANDIDATES_GLIBC,
    runner: 'direct',
    // Where the agent keeps its settings. CloudCLI runs with a HOME inside the
    // plugin volume, while a terminal spawned outside it uses /root; the shim
    // points the agent at the persisted copy when the caller's own HOME has
    // none — Claude Code otherwise reaches for api.anthropic.com without
    // credentials and fails with HTTP 403.
    configEnv: { name: 'CLAUDE_CONFIG_DIR', dir: '.claude', probe: '.claude/settings.json' },
    minBytes: 1024 * 1024
  },
  {
    id: 'codex',
    label: 'OpenAI Codex',
    packages: ['@openai/codex'],
    candidates: ['node_modules/@openai/codex/bin/codex.js'],
    runner: 'node',
    configEnv: { name: 'CODEX_HOME', dir: '.codex', probe: '.codex/config.toml' },
    minBytes: 1024
  }
];

function treeRoot(root) {
  return root || runtime.currentVersionRoot();
}

/** Resolve the on-disk executable for a spec, or null when not installed. */
function locate(spec, root) {
  const base = treeRoot(root);
  for (const rel of spec.candidates) {
    const full = path.join(base, rel);
    if (fs.existsSync(full)) return full;
  }
  return null;
}

/** True when the file is present but too small to be a working executable. */
function isTruncated(spec, file) {
  try {
    return fs.statSync(file).size < spec.minBytes;
  } catch {
    return true;
  }
}

/**
 * Verify every known agent. `broken` lists ones that exist but are unusable;
 * a missing agent is `absent`, not broken — CloudCLI can run without Codex.
 */
function verify(root, log) {
  const results = [];
  for (const spec of AGENT_SPECS) {
    const file = locate(spec, root);
    if (!file) {
      results.push({ id: spec.id, label: spec.label, state: 'absent', path: null });
      continue;
    }
    const size = (() => { try { return fs.statSync(file).size; } catch { return 0; } })();
    if (isTruncated(spec, file)) {
      log?.(`[agents] ${spec.id} binary looks truncated (${size} bytes): ${file}`);
      results.push({ id: spec.id, label: spec.label, state: 'broken', path: file, sizeBytes: size });
    } else {
      results.push({ id: spec.id, label: spec.label, state: 'ok', path: file, sizeBytes: size });
    }
  }
  return results;
}

/**
 * Reinstall only the packages behind the broken agents.
 *
 * npm treats an existing package as satisfied ("up to date"), so the package
 * directories must be removed first; otherwise the reinstall is a no-op and the
 * truncated binary survives.
 */
function repair(root, invokeNpm, log) {
  const base = treeRoot(root);
  const before = verify(base, log);
  const broken = before.filter((a) => a.state === 'broken');
  if (broken.length === 0) return { repaired: [], stillBroken: [] };

  const packages = new Set();
  for (const agent of broken) {
    const spec = AGENT_SPECS.find((s) => s.id === agent.id);
    for (const pkg of spec.packages) {
      // The platform package is what carries the binary; remove every matching
      // directory rather than guessing which one npm resolved.
      const dir = path.join(base, 'node_modules', pkg);
      try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* best effort */ }
      packages.add(pkg);
    }
  }

  log?.(`[agents] reinstalling ${[...packages].join(', ')}`);
  const result = invokeNpm([...packages, '--no-save', '--omit=dev', '--no-audit', '--no-fund', '--loglevel=warn']);
  if (result !== 0) log?.(`[agents] repair install exited with ${result}`);

  const after = verify(base, log);
  return {
    repaired: after.filter((a) => a.state === 'ok' && broken.some((b) => b.id === a.id)).map((a) => a.id),
    stillBroken: after.filter((a) => a.state === 'broken').map((a) => a.id)
  };
}

/**
 * Async equivalent of `repair`. `invokeNpm` may return an exit code or a
 * promise resolving to one (or to `{ code }`); awaiting it keeps the bridge
 * event loop responsive while npm reinstalls the platform packages.
 */
async function repairAsync(root, invokeNpm, log) {
  const base = treeRoot(root);
  const before = verify(base, log);
  const broken = before.filter((a) => a.state === 'broken');
  if (broken.length === 0) return { repaired: [], stillBroken: [] };

  const packages = new Set();
  for (const agent of broken) {
    const spec = AGENT_SPECS.find((s) => s.id === agent.id);
    for (const pkg of spec.packages) {
      const dir = path.join(base, 'node_modules', pkg);
      try { await fs.promises.rm(dir, { recursive: true, force: true }); } catch { /* best effort */ }
      packages.add(pkg);
    }
  }

  log?.(`[agents] reinstalling ${[...packages].join(', ')}`);
  const raw = await invokeNpm([...packages, '--no-save', '--omit=dev', '--no-audit', '--no-fund', '--loglevel=warn']);
  const result = typeof raw === 'number' ? raw : (raw && typeof raw.code === 'number' ? raw.code : -1);
  if (result !== 0) log?.(`[agents] repair install exited with ${result}`);

  const after = verify(base, log);
  return {
    repaired: after.filter((a) => a.state === 'ok' && broken.some((b) => b.id === a.id)).map((a) => a.id),
    stillBroken: after.filter((a) => a.state === 'broken').map((a) => a.id)
  };
}

/**
 * Quote a value for a POSIX shell single-quoted string.
 *
 * JSON.stringify double-quotes are unsafe here: `$`, backticks and backslashes
 * would still be interpreted by sh. Single quotes disable every expansion; the
 * only escape needed is the closing quote itself.
 */
function shellQuote(value) {
  return `'${String(value).replace(/'/g, `'\\''`)}'`;
}

/** Header marking the wrapper scripts this module generates. */
const SHIM_MARKER = '# managed by lwt-cloudcli-agents';

/**
 * Environment fallback for an agent's configuration directory.
 *
 * Emitted only when a persisted home was supplied. The exported value is the
 * volume copy; an explicit variable from the caller and a real configuration in
 * the caller's own HOME both win, so nothing the operator configured breaks.
 */
function configFallback(spec, configHome) {
  if (!configHome || !spec.configEnv) return '';
  const { name, dir, probe } = spec.configEnv;
  const home = `${configHome}/${dir}`;
  return [
    `if [ -z "$${name}" ] && [ ! -f "\${HOME:-/root}/${probe}" ] && [ -d ${shellQuote(home)} ]; then`,
    `  export ${name}=${shellQuote(home)}`,
    'fi',
    ''
  ].join('\n');
}

/** Shell shim body; a JS entry point runs through the managed Node. */
function shimScript(spec, target, nodeBin, configHome) {
  const fallback = configFallback(spec, configHome);
  if (fallback) {
    const command = spec.runner === 'node'
      ? `${shellQuote(nodeBin)} ${shellQuote(target)}`
      : shellQuote(target);
    return `#!/bin/sh\n${SHIM_MARKER}\n${fallback}exec ${command} "$@"\n`;
  }
  if (spec.runner === 'node') {
    return `#!/bin/sh\n${SHIM_MARKER}\nexec ${shellQuote(nodeBin)} ${shellQuote(target)} "$@"\n`;
  }
  return `#!/bin/sh\n${SHIM_MARKER}\nexec ${shellQuote(target)} "$@"\n`;
}

/**
 * Publish working agents into CloudCLI's private bin directory.
 *
 * The directory lives in the plugin volume, so it survives restarts and is
 * exclusively owned by this plugin. Nothing is written to shared PATH
 * directories (that is agents-hub's responsibility as the single global
 * owner); legacy shims this module published earlier are cleaned up first.
 */
function publishToPath(options) {
  const { root, nodeBin, log, configHome, privateDir, legacyDirs } = options || {};
  const cleaned = cleanupLegacyShims({ dirs: legacyDirs, log });
  const dir = privateDir || privateShimDir();
  try {
    fs.mkdirSync(dir, { recursive: true, mode: 0o755 });
    fs.accessSync(dir, fs.constants.W_OK);
  } catch {
    log?.(`[agents] private shim directory is not writable: ${dir}`);
    return { shimDir: null, linked: [], skipped: [], cleaned };
  }

  const agents = verify(root, log);
  const linked = [];
  const skipped = [];
  for (const agent of agents) {
    if (agent.state !== 'ok') {
      skipped.push({ id: agent.id, reason: agent.state });
      continue;
    }
    const spec = AGENT_SPECS.find((s) => s.id === agent.id);
    const link = path.join(dir, agent.id);
    const needsWrapper = spec.runner === 'node' || Boolean(configHome && spec.configEnv);
    const temp = `${link}.${process.pid}.tmp`;
    try {
      try { fs.unlinkSync(temp); } catch { /* not there */ }
      if (needsWrapper) {
        // Written with explicit LF: CRLF breaks `/bin/sh` inside the container.
        fs.writeFileSync(temp, shimScript(spec, agent.path, nodeBin, configHome), { mode: 0o755, encoding: 'utf8' });
      } else {
        // A direct binary is symlinked so upgrades follow the volume.
        fs.symlinkSync(agent.path, temp);
      }
      fs.renameSync(temp, link);
      linked.push({ id: agent.id, link, target: agent.path });
    } catch (err) {
      try { fs.unlinkSync(temp); } catch { /* not there */ }
      skipped.push({ id: agent.id, reason: String(err && err.message) });
    }
  }
  if (linked.length) log?.(`[agents] published to ${dir}: ${linked.map((l) => l.id).join(', ')}`);
  return { shimDir: dir, linked, skipped, cleaned };
}

/**
 * Remove legacy shims this module published to shared PATH directories.
 *
 * Only regular files whose content carries CloudCLI's ownership marker are
 * removed. Symlinks (including npm's global links) and foreign regular files
 * are never touched. Returns the removed paths.
 */
function cleanupLegacyShims(options) {
  const { dirs, log } = options || {};
  const scan = dirs || [...LEGACY_SHIM_DIRS, legacyUserBinDir()];
  const seen = new Set();
  const removed = [];
  for (const dir of scan) {
    if (!dir || seen.has(dir)) continue;
    seen.add(dir);
    for (const spec of AGENT_SPECS) {
      const link = path.join(dir, spec.id);
      try {
        const stat = fs.lstatSync(link);
        if (stat.isSymbolicLink() || !stat.isFile()) continue;
        const body = fs.readFileSync(link, 'utf8');
        if (!body.includes(SHIM_MARKER)) continue;
        fs.unlinkSync(link);
        removed.push(link);
      } catch { /* absent or unreadable */ }
    }
  }
  if (removed.length) log?.(`[agents] removed legacy shims: ${removed.join(', ')}`);
  return removed;
}

/** Probe a binary by running its `--version`, with a short timeout. */
function probeVersion(file, nodeBin) {
  try {
    const useNode = file.endsWith('.js');
    const cmd = useNode ? nodeBin : file;
    const args = useNode ? [file, '--version'] : ['--version'];
    const out = spawnSync(cmd, args, {
      encoding: 'utf8',
      timeout: 8000,
      env: { ...process.env, HOME: process.env.HOME || '/root' }
    });
    const text = `${out.stdout || ''}${out.stderr || ''}`.trim().split('\n')[0];
    return text || null;
  } catch {
    return null;
  }
}

module.exports = {
  AGENT_SPECS,
  SHIM_MARKER,
  privateShimDir,
  cleanupLegacyShims,
  locate,
  verify,
  repair,
  repairAsync,
  publishToPath,
  probeVersion
};
