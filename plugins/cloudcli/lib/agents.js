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
 *   - publishing them on the container PATH so the PTY terminal can use them
 */

const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const runtime = require('./runtime');

/**
 * Candidate directories for the agent shims, in preference order.
 *
 * Image directories come first (they are already on PATH and survive without
 * any shell configuration), but both are frequently read-only in a
 * non-privileged container. The per-user bin directory is the fallback: it is
 * writable whenever HOME is, and `ensureUserBinOnPath` adds it to PATH.
 */
const SHIM_DIR_CANDIDATES = ['/usr/local/sbin', '/usr/local/bin'];

/** Marker delimiting the PATH block this module owns inside ~/.bashrc. */
const BASHRC_MARKER = '# >>> agents-hub: coding agents >>>';
const BASHRC_END = '# <<< agents-hub: coding agents <<<';

function homeDir() {
  return process.env.HOME || '/root';
}

/** Per-user bin directory, created on demand. */
function userBinDir() {
  return path.join(homeDir(), '.local', 'bin');
}

/**
 * Executables worth exposing. `runner` is how the shim invokes it: a real ELF
 * runs directly, a JS entry point needs the managed Node runtime.
 */
const AGENT_SPECS = [
  {
    id: 'claude',
    label: 'Claude Code',
    packages: ['@anthropic-ai/claude-agent-sdk', '@anthropic-ai/claude-agent-sdk-linux-x64-musl'],
    candidates: [
      'node_modules/@anthropic-ai/claude-agent-sdk-linux-x64-musl/claude',
      'node_modules/@anthropic-ai/claude-agent-sdk-linux-arm64-musl/claude',
      'node_modules/@anthropic-ai/claude-agent-sdk-linux-x64/claude',
      'node_modules/@anthropic-ai/claude-agent-sdk-linux-arm64/claude'
    ],
    runner: 'direct',
    // Where the agent keeps its settings. The PTY logs in with a different HOME
    // than CloudCLI, so the shim points the agent at the persisted copy when the
    // caller's own HOME has none — Claude Code otherwise reaches for
    // api.anthropic.com without credentials and fails with HTTP 403.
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
 * First writable directory for the shims.
 *
 * Existing image directories are preferred and never created: on a read-only
 * image layer a freshly created directory vanishes on restart. When both are
 * read-only (a non-privileged container), the per-user bin directory is used
 * and added to PATH by `ensureUserBinOnPath`.
 */
function pickShimDir(preferred) {
  const candidates = preferred ? [preferred, ...SHIM_DIR_CANDIDATES] : SHIM_DIR_CANDIDATES;
  for (const dir of candidates) {
    if (!dir) continue;
    try {
      const stat = fs.statSync(dir);
      if (!stat.isDirectory()) continue;
      fs.accessSync(dir, fs.constants.W_OK);
      return dir;
    } catch { /* absent or read-only */ }
  }

  // Fall back to the per-user bin directory, which we can always own.
  const fallback = userBinDir();
  try {
    fs.mkdirSync(fallback, { recursive: true, mode: 0o755 });
    fs.accessSync(fallback, fs.constants.W_OK);
    return fallback;
  } catch {
    return null;
  }
}

/**
 * Ensure a directory is on PATH for interactive and login shells.
 *
 * Two files are touched, each only inside a marker block: ~/.bashrc (sourced by
 * the platform terminal through --rcfile) and ~/.profile (read by `bash -l` and
 * most login shells). Repeat calls are idempotent, and the operator's own
 * configuration outside the block is never rewritten.
 */
function ensureUserBinOnPath(dir) {
  if (!dir || dir === '/usr/local/bin' || dir === '/usr/local/sbin') return false;
  let changed = false;
  for (const name of ['.bashrc', '.profile']) {
    changed = appendPathBlock(path.join(homeDir(), name), dir) || changed;
  }
  return changed;
}

/** Append or replace the marked PATH block in one rc file. */
function appendPathBlock(rc, dir) {
  let current = '';
  try {
    current = fs.readFileSync(rc, 'utf8');
  } catch { /* created below */ }

  const block = `${BASHRC_MARKER}\ncase ":$PATH:" in\n  *":${dir}:"*) ;;\n  *) export PATH="${dir}:$PATH" ;;\nesac\n${BASHRC_END}\n`;
  let updated;
  if (current.includes(BASHRC_MARKER)) {
    const start = current.indexOf(BASHRC_MARKER);
    const end = current.indexOf(BASHRC_END);
    if (end <= start) {
      updated = `${current}\n${block}`;
    } else {
      updated = current.slice(0, start) + block + current.slice(end + BASHRC_END.length + 1);
    }
  } else {
    const prefix = current === '' || current.endsWith('\n') ? current : `${current}\n`;
    updated = `${prefix}${block}`;
  }
  if (updated === current) return false;
  try {
    fs.writeFileSync(rc, updated, { mode: 0o644 });
    return true;
  } catch {
    return false;
  }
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
  return `#!/bin/sh\nexec ${shellQuote(target)} "$@"\n`;
}

/**
 * Publish working agents onto the container PATH.
 *
 * Symlinks are preferred (the target stays authoritative). Image directories
 * need no shell configuration because they are already on PATH; the per-user
 * fallback additionally appends a marked block to ~/.bashrc so an interactive
 * terminal picks it up. When the volume is recreated the plugin re-runs this and
 * the links come back, which keeps the state self-healing.
 */
function publishToPath(options) {
  const { root, shimDir, nodeBin, log, configHome } = options || {};
  const dir = pickShimDir(shimDir);
  if (!dir) {
    log?.('[agents] no writable PATH directory for shims');
    return { shimDir: null, linked: [], skipped: [], pathInjected: false };
  }

  // Only the per-user fallback is outside PATH; add it once, idempotently.
  const pathInjected = ensureUserBinOnPath(dir);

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
    // A wrapper is needed when the executable is JS (it must go through the
    // managed Node) or when the agent needs a configuration fallback.
    const needsWrapper = spec.runner === 'node' || Boolean(configHome && spec.configEnv);
    try {
      try { fs.unlinkSync(link); } catch { /* not there */ }
      if (needsWrapper) {
        // Written with explicit LF: CRLF breaks `/bin/sh` inside the container.
        fs.writeFileSync(link, shimScript(spec, agent.path, nodeBin, configHome), { mode: 0o755, encoding: 'utf8' });
      } else {
        // A direct binary is symlinked so upgrades follow the volume.
        fs.symlinkSync(agent.path, link);
        fs.chmodSync(link, 0o755);
      }
      linked.push({ id: agent.id, link, target: agent.path });
    } catch (err) {
      skipped.push({ id: agent.id, reason: String(err && err.message) });
    }
  }
  if (linked.length) log?.(`[agents] published to ${dir}: ${linked.map((l) => l.id).join(', ')}`);
  if (pathInjected) log?.(`[agents] added ${dir} to PATH in ~/.bashrc`);
  return { shimDir: dir, linked, skipped, pathInjected };
}

/** True when a PATH entry is one this module generated earlier. */
function isOurs(link, stat) {
  if (stat.isSymbolicLink()) {
    try {
      return fs.readlinkSync(link).includes('/cloudcli/');
    } catch {
      return false;
    }
  }
  try {
    const body = fs.readFileSync(link, 'utf8');
    // Current wrappers carry the marker; earlier releases emitted a bare
    // `#!/bin/sh` + `exec` script, which must still be recognised.
    return body.includes(SHIM_MARKER) || body.startsWith('#!/bin/sh\nexec ');
  } catch {
    return false;
  }
}

/** Remove shims this module created, for plugin stop / uninstall. */
function unpublish(shimDir) {
  const dirs = shimDir ? [shimDir, userBinDir()] : [...SHIM_DIR_CANDIDATES, userBinDir()];
  const removed = [];
  for (const dir of dirs) {
    for (const spec of AGENT_SPECS) {
      const link = path.join(dir, spec.id);
      try {
        const stat = fs.lstatSync(link);
        // Only touch entries that are ours, never a binary the operator put here.
        if (!isOurs(link, stat)) continue;
        fs.unlinkSync(link);
        removed.push(link);
      } catch { /* absent */ }
    }
  }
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
  SHIM_DIR_CANDIDATES,
  locate,
  verify,
  repair,
  publishToPath,
  unpublish,
  probeVersion
};
