'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { constants } = require('node:os');
const { randomUUID } = require('node:crypto');

const AUTH_FILE = '/root/.commandcode/auth.json';
const AGY_CREDENTIAL_FILENAME = 'antigravity-oauth-token-unified';
const AGY_SESSION_FILENAME = 'antigravity-oauth-token-unified-session';
const MAX_AGY_CREDENTIAL_BYTES = 1024 * 1024;

// A real Google OAuth login from agy 1.6+ stores a nested `token` object
// (e.g. { token: { ... }, auth_method, unified: true, id_token_email }).
// Degenerate/placeholder JSON such as `{}` or `{"token":"..."}` must never
// block preferNewer self-healing from a real structured OAuth source.
function isStructuredAgyCredential(parsed) {
  return Boolean(
    parsed
    && typeof parsed === 'object'
    && !Array.isArray(parsed)
    && parsed.token
    && typeof parsed.token === 'object'
    && !Array.isArray(parsed.token)
  );
}
const names = ['cmdc', 'command-code', 'commandcode', 'cmd'];

function executable(file) {
  try {
    fs.accessSync(file, fs.constants.X_OK);
    return fs.statSync(file).isFile();
  } catch {
    return false;
  }
}

function shellQuote(value) {
  return "'" + value.replaceAll("'", "'\"'\"'") + "'";
}

// Build the environment for a native cmdc launch. cmdc resolves its state
// (mcp.json, settings.json incl. permissions.defaultMode, config.json,
// providers.json, auth.json) from $HOME/.commandcode; a plugin's private HOME
// would hide the operator's config. Point HOME at the operator home unless
// the caller explicitly opted out with CMDC_PRESERVE_HOME.
function buildCmdcLaunchEnv(baseEnv, authFile) {
  const env = { ...baseEnv };
  if (env.CMDC_PRESERVE_HOME) return env;
  const operatorHome = path.dirname(path.dirname(authFile));
  try {
    if (!fs.existsSync(path.join(operatorHome, '.commandcode'))) return env;
  } catch {
    return env;
  }
  env.HOME = operatorHome;
  env.USERPROFILE = operatorHome;
  return env;
}

// Only the plugin process receives these command aliases. The daemon gets no
// key, even when it was started by a login shell that exported an older one.
function attachCmdcAuth(env, stateDir, { usageHome } = {}) {
  if (process.platform !== 'linux') return env;
  const binDir = path.resolve(stateDir, 'agenthub-cmdc-bin');
  const search = (env.PATH || '').split(path.delimiter)
    .filter((dir) => path.isAbsolute(dir) && path.resolve(dir) !== binDir);
  const native = [...search, '/root/.local/bin']
    .flatMap((dir) => ['cmdc', 'command-code', 'commandcode'].map((name) => path.join(dir, name)))
    .find(executable);
  if (!native) return env;

  fs.mkdirSync(binDir, { recursive: true, mode: 0o700 });
  const command = [process.execPath, __filename, fs.realpathSync(native), AUTH_FILE].map(shellQuote).join(' ');
  const script = `#!/bin/sh\nexec ${command} "$@"\n`;
  for (const name of names) {
    const file = path.join(binDir, name);
    const temp = `${file}.${randomUUID()}.tmp`;
    fs.writeFileSync(temp, script, { mode: 0o700, flag: 'wx' });
    fs.renameSync(temp, file);
  }
  if (usageHome) linkUsageAuth(usageHome);
  const childEnv = { ...env, PATH: [binDir, ...search].join(path.delimiter) };
  delete childEnv.COMMAND_CODE_API_KEY;
  return childEnv;
}

// Paseo's Command Code usage source reads the auth file directly, without
// invoking the CLI. Share the same file in its private home, preserving any
// independent login the operator already configured there. Also link missing
// shared configuration entries (mcp.json, config.json, skills) without ever
// replacing existing regular files or symlinks.
const CMDC_SHARED_FILES = ['mcp.json', 'config.json'];
const CMDC_SHARED_DIRS = ['skills'];

function ensureSymlinkIfMissing(src, dst, kind) {
  try {
    try {
      fs.lstatSync(dst);
      return { linked: false, existing: true };
    } catch (error) {
      if (!error || error.code !== 'ENOENT') return { linked: false, reason: (error && error.code) || 'error' };
    }
    let srcStat;
    try {
      srcStat = fs.statSync(src);
    } catch {
      return { linked: false, reason: 'source-missing' };
    }
    if (kind === 'dir' ? !srcStat.isDirectory() : !srcStat.isFile()) {
      return { linked: false, reason: 'source-invalid' };
    }
    fs.symlinkSync(src, dst, kind === 'dir' ? 'dir' : 'file');
    return { linked: true, target: src };
  } catch (error) {
    return { linked: false, reason: (error && error.code) || 'error' };
  }
}

function linkUsageAuth(home, options = {}) {
  const authFile = options.authFile || AUTH_FILE;
  const operatorHome = options.operatorHome || path.dirname(path.dirname(authFile));
  const opCmdcDir = path.join(operatorHome, '.commandcode');
  const dir = path.join(home, '.commandcode');
  fs.mkdirSync(dir, { mode: 0o700, recursive: true });
  if (fs.realpathSync(dir) !== path.join(fs.realpathSync(home), '.commandcode')) {
    throw new Error('Paseo Command Code configuration directory resolves outside its private home');
  }
  const results = {};
  try {
    fs.symlinkSync(authFile, path.join(dir, 'auth.json'));
    results['auth.json'] = { linked: true, target: authFile };
  } catch (error) {
    if (error.code !== 'EEXIST') throw error;
    results['auth.json'] = { linked: false, existing: true };
  }
  if (path.resolve(home) !== path.resolve(operatorHome)) {
    for (const file of CMDC_SHARED_FILES) {
      results[file] = ensureSymlinkIfMissing(path.join(opCmdcDir, file), path.join(dir, file), 'file');
    }
    for (const subDir of CMDC_SHARED_DIRS) {
      results[subDir] = ensureSymlinkIfMissing(path.join(opCmdcDir, subDir), path.join(dir, subDir), 'dir');
    }
  }
  return results;
}

// When CLAUDE_CONFIG_DIR is set, Claude Code reads onboarding state and
// mcpServers from $CLAUDE_CONFIG_DIR/.claude.json instead of $HOME/.claude.json.
// Link the operator's state into the plugin config dir without ever replacing
// an existing regular file. Returns { linked, target? } and never throws.
function ensureClaudeStateLink(claudeConfigDir, operatorHome = '/root') {
  try {
    if (!claudeConfigDir) return { linked: false };
    const src = path.join(operatorHome, '.claude.json');
    const dst = path.join(claudeConfigDir, '.claude.json');
    if (path.resolve(src) === path.resolve(dst)) return { linked: false };
    let sawConfigDir = false;
    try {
      sawConfigDir = fs.statSync(claudeConfigDir).isDirectory();
    } catch {
      sawConfigDir = false;
    }
    if (!sawConfigDir) return { linked: false };
    try {
      fs.lstatSync(dst);
      return { linked: false };
    } catch (error) {
      if (error.code !== 'ENOENT') return { linked: false };
    }
    let sawSource = false;
    try {
      sawSource = fs.statSync(src).isFile();
    } catch {
      sawSource = false;
    }
    if (!sawSource) return { linked: false };
    try {
      fs.symlinkSync(src, dst);
      return { linked: true, target: src };
    } catch {
      return { linked: false };
    }
  } catch {
    return { linked: false };
  }
}

function isDirectory(dir) {
  try {
    return !!dir && fs.statSync(dir).isDirectory();
  } catch {
    return false;
  }
}

// Resolve the single-source-of-truth skills directory shared by all agents.
// Order: explicit option, platform-provided agents root, the container-wide
// shared root when mounted, then the operator home fallback.
function resolveAgentsSkillsRoot(options = {}) {
  const operatorHome = options.operatorHome || '/root';
  const candidates = [];
  if (options.agentsSkillsRoot) candidates.push(options.agentsSkillsRoot);
  if (process.env.LWT_AGENTS_ROOT) candidates.push(path.join(process.env.LWT_AGENTS_ROOT, 'skills'));
  candidates.push('/data/lwt/.agents/skills');
  candidates.push(path.join(operatorHome, '.agents', 'skills'));
  for (const candidate of candidates) {
    if (isDirectory(candidate)) return path.resolve(candidate);
  }
  return '';
}

// Link <home>/.gemini/skills to the shared agents skills directory. Only the
// shared path is linked: .gemini/antigravity-cli (and its builtin/skills) is
// never touched, and antigravity-cli/skills is never created. Returns
// { linked, target?, reason? } and never throws.
function ensureGeminiSkillsLink(home, options = {}) {
  try {
    if (!home) return { linked: false, reason: 'invalid-home' };
    const source = resolveAgentsSkillsRoot(options);
    if (!source) return { linked: false, reason: 'source-missing' };
    const root = path.resolve(home);
    const geminiDir = path.join(root, '.gemini');
    const dst = path.join(geminiDir, 'skills');

    try {
      const stat = fs.lstatSync(dst);
      if (!stat.isSymbolicLink()) return { linked: false, reason: 'target-exists' };
      let resolvedLink = '';
      try {
        resolvedLink = fs.realpathSync(dst);
      } catch {
        const raw = fs.readlinkSync(dst);
        resolvedLink = path.resolve(path.dirname(dst), raw);
      }
      const resolvedSource = (() => {
        try { return fs.realpathSync(source); } catch { return source; }
      })();
      if (resolvedLink === resolvedSource) return { linked: true, target: source, existing: true };
      return { linked: false, reason: 'target-exists' };
    } catch (error) {
      if (error.code !== 'ENOENT') return { linked: false, reason: error.code || 'error' };
    }

    try {
      fs.mkdirSync(geminiDir, { recursive: true });
      fs.symlinkSync(source, dst, 'dir');
      return { linked: true, target: source };
    } catch (error) {
      return { linked: false, reason: error.code || 'error' };
    }
  } catch (error) {
    return { linked: false, reason: (error && error.code) || 'error' };
  }
}

// Synchronize the operator's file-backed Antigravity CLI (agy) Google OAuth
// token into a plugin's isolated HOME as a regular 0600 file. Unlike skills,
// the credential file MUST NOT be a symlink because Agents-Hub rejects symlink
// traversal on credential targets. Never touches settings.json, env.sh, or
// builtin/, and leaves an existing plugin-only login alone when the operator
// home has no token. Returns { synced, target?, existing?, reason? } and never
// throws.
function syncAgyAuth(home, options = {}) {
  try {
    if (!home) return { synced: false, reason: 'invalid-home' };
    const operatorHome = options.operatorHome || '/root';
    const root = path.resolve(home);
    const opRoot = path.resolve(operatorHome);
    if (root === opRoot) return { synced: false, reason: 'same-home' };

    const src = path.join(opRoot, '.gemini', 'antigravity-cli', AGY_CREDENTIAL_FILENAME);
    let srcStat;
    try {
      srcStat = fs.lstatSync(src);
    } catch (error) {
      if (error && error.code === 'ENOENT') return { synced: false, reason: 'source-missing' };
      return { synced: false, reason: (error && error.code) || 'source-error' };
    }
    if (srcStat.isSymbolicLink() || !srcStat.isFile()) {
      return { synced: false, reason: 'source-invalid' };
    }
    if (srcStat.size === 0 || srcStat.size > MAX_AGY_CREDENTIAL_BYTES) {
      return { synced: false, reason: 'source-invalid' };
    }

    let srcBuf;
    let srcParsed;
    try {
      srcBuf = fs.readFileSync(src);
      srcParsed = JSON.parse(srcBuf.toString('utf8'));
      if (!srcParsed || typeof srcParsed !== 'object' || Array.isArray(srcParsed)) {
        return { synced: false, reason: 'source-invalid' };
      }
    } catch {
      return { synced: false, reason: 'source-invalid' };
    }

    const geminiDir = path.join(root, '.gemini');
    const agyDir = path.join(geminiDir, 'antigravity-cli');
    const dst = path.join(agyDir, AGY_CREDENTIAL_FILENAME);

    for (const checkPath of [geminiDir, agyDir, dst]) {
      try {
        const st = fs.lstatSync(checkPath);
        if (st.isSymbolicLink()) return { synced: false, reason: 'target-symlink' };
        if (checkPath === dst && !st.isFile()) return { synced: false, reason: 'target-invalid' };
        if (checkPath !== dst && !st.isDirectory()) return { synced: false, reason: 'target-invalid' };
      } catch (error) {
        if (!error || error.code !== 'ENOENT') {
          return { synced: false, reason: (error && error.code) || 'target-error' };
        }
      }
    }

    const ensureSessionMarker = () => {
      const marker = path.join(agyDir, AGY_SESSION_FILENAME);
      try {
        const st = fs.lstatSync(marker);
        if (st.isSymbolicLink() || !st.isFile()) return;
      } catch (error) {
        if (!error || error.code !== 'ENOENT') return;
        try {
          fs.writeFileSync(marker, '', { mode: 0o600, flag: 'wx' });
          try { fs.chmodSync(marker, 0o600); } catch { /* non-POSIX */ }
        } catch { /* best-effort */ }
      }
    };

    let dstExists = false;
    let dstStat = null;
    try {
      dstStat = fs.lstatSync(dst);
      dstExists = true;
      const dstBuf = fs.readFileSync(dst);
      if (Buffer.compare(srcBuf, dstBuf) === 0) {
        ensureSessionMarker();
        return { synced: true, existing: true, target: dst };
      }
      if (options.preferNewer && dstStat.mtimeMs > srcStat.mtimeMs) {
        const parsedDst = JSON.parse(dstBuf.toString('utf8'));
        if (parsedDst && typeof parsedDst === 'object' && !Array.isArray(parsedDst)) {
          const srcStructured = isStructuredAgyCredential(srcParsed);
          const dstStructured = isStructuredAgyCredential(parsedDst);
          if (dstStructured || !srcStructured) {
            ensureSessionMarker();
            return { synced: false, existing: true, reason: 'target-newer', target: dst };
          }
          // Fall through to heal degenerate/stub target from structured source.
        }
      }
    } catch (error) {
      if (dstExists) {
        // Target exists but is unreadable or corrupt JSON: fall through to repair.
      } else if (error && error.code !== 'ENOENT') {
        return { synced: false, reason: error.code || 'target-error' };
      }
    }

    fs.mkdirSync(agyDir, { recursive: true, mode: 0o700 });
    const tmpFile = `${dst}.${randomUUID()}.tmp`;
    try {
      fs.writeFileSync(tmpFile, srcBuf, { mode: 0o600, flag: 'wx' });
      try { fs.chmodSync(tmpFile, 0o600); } catch { /* Windows / non-POSIX */ }
      fs.renameSync(tmpFile, dst);
      ensureSessionMarker();
      return { synced: true, target: dst };
    } catch (error) {
      try { fs.unlinkSync(tmpFile); } catch { /* ignore */ }
      return { synced: false, reason: (error && error.code) || 'write-error' };
    }
  } catch (error) {
    return { synced: false, reason: (error && error.code) || 'error' };
  }
}

// Merge shared agent configuration (Claude/Codex/OpenCode homes and the
// operator's ~/.local/bin) into an environment copied from `env`.
function attachSharedAgentEnv(env, options = {}) {
  const operatorHome = options.operatorHome || '/root';
  const cloudcliVolume = options.cloudcliVolume || '';
  const explicitClaudeSource = options.explicitClaudeSource || '';
  const nextEnv = { ...env };

  const existsDir = (dir) => {
    try {
      return !!dir && fs.statSync(dir).isDirectory();
    } catch {
      return false;
    }
  };
  const existsFile = (file) => {
    try {
      return !!file && fs.statSync(file).isFile();
    } catch {
      return false;
    }
  };

  if (!nextEnv.CLAUDE_CONFIG_DIR) {
    let candidate = '';
    if (explicitClaudeSource) {
      candidate = /\.json$/i.test(explicitClaudeSource) && existsFile(explicitClaudeSource)
        ? path.dirname(explicitClaudeSource)
        : explicitClaudeSource;
      if (!existsDir(candidate)) candidate = '';
    }
    if (!candidate && cloudcliVolume) {
      const volDir = path.join(cloudcliVolume, 'home', '.claude');
      if (existsFile(path.join(volDir, 'settings.json'))) candidate = volDir;
    }
    if (!candidate) {
      const opDir = path.join(operatorHome, '.claude');
      if (existsDir(opDir)) candidate = opDir;
    }
    if (candidate) nextEnv.CLAUDE_CONFIG_DIR = candidate;
  }
  if (nextEnv.CLAUDE_CONFIG_DIR) {
    ensureClaudeStateLink(nextEnv.CLAUDE_CONFIG_DIR, operatorHome);
  }

  if (!nextEnv.CODEX_HOME) {
    let candidate = '';
    if (cloudcliVolume) {
      const volDir = path.join(cloudcliVolume, 'home', '.codex');
      if (existsFile(path.join(volDir, 'config.toml'))) candidate = volDir;
    }
    if (!candidate) {
      const opDir = path.join(operatorHome, '.codex');
      if (existsDir(opDir)) candidate = opDir;
    }
    if (candidate) nextEnv.CODEX_HOME = candidate;
  }

  if (!nextEnv.OPENCODE_CONFIG_DIR) {
    let candidate = '';
    if (cloudcliVolume) {
      const volDir = path.join(cloudcliVolume, 'home', '.config', 'opencode');
      if (existsFile(path.join(volDir, 'opencode.json'))) candidate = volDir;
    }
    if (!candidate) {
      const opDir = path.join(operatorHome, '.config', 'opencode');
      if (existsDir(opDir)) candidate = opDir;
    }
    if (candidate) nextEnv.OPENCODE_CONFIG_DIR = candidate;
  }

  const operatorBin = path.join(operatorHome, '.local', 'bin');
  if (existsDir(operatorBin)) {
    const currentPath = nextEnv.PATH || '';
    const segments = currentPath.split(path.delimiter).filter(Boolean);
    if (!segments.includes(operatorBin)) {
      nextEnv.PATH = currentPath
        ? [operatorBin, ...segments].join(path.delimiter)
        : operatorBin;
    }
  }

  const skillHomes = [];
  if (nextEnv.HOME) skillHomes.push(nextEnv.HOME);
  if (operatorHome && !skillHomes.some((h) => path.resolve(h) === path.resolve(operatorHome))) {
    skillHomes.push(operatorHome);
  }
  for (const home of skillHomes) ensureGeminiSkillsLink(home, { operatorHome });
  if (nextEnv.HOME) syncAgyAuth(nextEnv.HOME, { operatorHome, preferNewer: options.preferNewer !== false });

  return nextEnv;
}

function launch(native, authFile, args) {
  let key;
  try {
    key = JSON.parse(fs.readFileSync(authFile, 'utf8')).apiKey;
  } catch {
    // Report no file content or parsing details, even for invalid JSON.
  }
  const hasValidKey = typeof key === 'string' && !!key.trim() && !/[\s\0]/u.test(key);
  let hasProviders = false;
  try {
    hasProviders = fs.existsSync(path.join(path.dirname(authFile), 'providers.json'));
  } catch {
    hasProviders = false;
  }
  if (!hasValidKey && !hasProviders) {
    console.error('cmdc: AgentHub official credentials are unavailable. Apply an official cmdc profile first.');
    process.exitCode = 1;
    return;
  }
  if (hasValidKey && args.some((arg) => ['--local', '--staging', '--local-only'].includes(arg))) {
    console.error('cmdc: AgentHub official credentials require the production Command Code service.');
    process.exitCode = 2;
    return;
  }
  let env = buildCmdcLaunchEnv(process.env, authFile);
  if (hasValidKey) {
    env = { ...env, COMMAND_CODE_API_KEY: key };
    for (const variable of ['COMMANDCODE_API_URL', 'COMMANDCODE_API_ENV', 'COMMANDCODE_SANDBOX']) delete env[variable];
  }
  if (process.platform === 'linux' && typeof process.execve === 'function') {
    process.execve(native, [native, ...args], env);
    return;
  }
  const child = spawn(native, args, { env, stdio: 'inherit' });
  process.on('SIGINT', () => {});
  process.on('SIGTERM', () => child.kill('SIGTERM'));
  child.on('error', () => {
    console.error('cmdc: could not start the native Command Code CLI.');
    process.exitCode = 1;
  });
  child.on('exit', (code, signal) => {
    process.exitCode = code ?? 128 + (constants.signals[signal] || 0);
  });
}

if (require.main === module) {
  const [, , native, authFile, ...args] = process.argv;
  launch(native, authFile, args);
}

const CLAUDE_MANAGED_ENV_KEYS = [
  'ANTHROPIC_BASE_URL',
  'ANTHROPIC_AUTH_TOKEN',
  'ANTHROPIC_API_KEY',
  'ANTHROPIC_MODEL',
  'ANTHROPIC_DEFAULT_OPUS_MODEL',
  'ANTHROPIC_DEFAULT_SONNET_MODEL',
  'ANTHROPIC_DEFAULT_HAIKU_MODEL',
  'ANTHROPIC_DEFAULT_FABLE_MODEL',
  'CLAUDE_CODE_SUBAGENT_MODEL',
  'CLAUDE_CODE_CONTEXT_WINDOW'
];

// Link shared skills and CLAUDE.md into a secondary CLAUDE_CONFIG_DIR when
// missing. Existing files or symlinks are never replaced. Returns
// { skills, prompt } and never throws.
function ensureClaudeSharedLinks(claudeConfigDir, options = {}) {
  const operatorHome = options.operatorHome || '/root';
  const result = { skills: { linked: false }, prompt: { linked: false } };
  try {
    if (!claudeConfigDir || !isDirectory(claudeConfigDir)) return result;
    const primaryDir = path.resolve(operatorHome, '.claude');
    const targetDir = path.resolve(claudeConfigDir);
    if (targetDir === primaryDir) return result;

    const tryLink = (src, dst, type) => {
      if (!src) return { linked: false, reason: 'source-missing' };
      try {
        const stat = fs.lstatSync(dst);
        if (!stat.isSymbolicLink()) return { linked: false, reason: 'target-exists' };
        let resolvedDst = '';
        try { resolvedDst = fs.realpathSync(dst); } catch {
          resolvedDst = path.resolve(path.dirname(dst), fs.readlinkSync(dst));
        }
        const resolvedSrc = (() => {
          try { return fs.realpathSync(src); } catch { return path.resolve(src); }
        })();
        if (resolvedDst === resolvedSrc) return { linked: true, target: src, existing: true };
        return { linked: false, reason: 'target-exists' };
      } catch (error) {
        if (error && error.code !== 'ENOENT') return { linked: false, reason: error.code || 'error' };
      }
      try {
        fs.symlinkSync(src, dst, type);
        return { linked: true, target: src };
      } catch (error) {
        return { linked: false, reason: (error && error.code) || 'error' };
      }
    };

    const skillsRoot = resolveAgentsSkillsRoot(options);
    const opSkills = path.join(primaryDir, 'skills');
    const skillsSrc = skillsRoot || (fs.existsSync(opSkills) ? opSkills : '');
    const dstSkills = path.join(targetDir, 'skills');
    result.skills = tryLink(skillsSrc, dstSkills, 'dir');
    // When target already has a real skills directory (e.g. Orca pre-seeds
    // skills/orchestration), link missing skills individually without touching
    // pre-existing entries.
    if (!result.skills.linked && result.skills.reason === 'target-exists' && skillsSrc) {
      try {
        const st = fs.lstatSync(dstSkills);
        if (st.isDirectory() && !st.isSymbolicLink()) {
          let linkedCount = 0;
          for (const entry of fs.readdirSync(skillsSrc)) {
            if (entry.startsWith('.')) continue;
            const dstEntry = path.join(dstSkills, entry);
            try { fs.lstatSync(dstEntry); } catch (error) {
              if (error && error.code === 'ENOENT') {
                fs.symlinkSync(path.join(skillsSrc, entry), dstEntry);
                linkedCount++;
              }
            }
          }
          if (linkedCount > 0) result.skills = { linked: true, linkedCount };
        }
      } catch { /* non-fatal */ }
    }

    const opPrompt = path.join(primaryDir, 'CLAUDE.md');
    let hasOpPrompt = false;
    try { hasOpPrompt = fs.statSync(opPrompt).isFile(); } catch { hasOpPrompt = false; }
    result.prompt = tryLink(hasOpPrompt ? opPrompt : '', path.join(targetDir, 'CLAUDE.md'), 'file');
  } catch (error) {
    result.error = (error && error.code) || 'error';
  }
  return result;
}

// Non-destructively mirror managed Claude env keys from the operator's
// ~/.claude/settings.json into a secondary CLAUDE_CONFIG_DIR/settings.json.
// Preserves all unmanaged fields (hooks, statusLine, theme, permissions, and
// custom env vars). Never throws and writes zero bytes when already aligned or
// when the operator settings carry no active gateway env.
function syncClaudeManagedEnv(claudeConfigDir, options = {}) {
  try {
    if (!claudeConfigDir) return { synced: false, reason: 'invalid-target' };
    const operatorHome = options.operatorHome || '/root';
    const srcPath = path.resolve(operatorHome, '.claude', 'settings.json');
    const dstDir = path.resolve(claudeConfigDir);
    const dstPath = path.join(dstDir, 'settings.json');
    if (srcPath === dstPath) return { synced: false, reason: 'same-path' };

    let srcStat;
    try { srcStat = fs.lstatSync(srcPath); } catch (error) {
      if (error && error.code === 'ENOENT') return { synced: false, reason: 'source-missing' };
      return { synced: false, reason: (error && error.code) || 'source-error' };
    }
    if (!srcStat.isFile()) return { synced: false, reason: 'source-invalid' };

    let srcRoot;
    try {
      srcRoot = JSON.parse(fs.readFileSync(srcPath, 'utf8'));
      if (!srcRoot || typeof srcRoot !== 'object' || Array.isArray(srcRoot)) {
        return { synced: false, reason: 'source-invalid' };
      }
    } catch {
      return { synced: false, reason: 'source-invalid' };
    }
    const srcEnv = srcRoot.env && typeof srcRoot.env === 'object' && !Array.isArray(srcRoot.env)
      ? srcRoot.env
      : null;
    if (!srcEnv || (!srcEnv.ANTHROPIC_BASE_URL && !srcEnv.ANTHROPIC_AUTH_TOKEN)) {
      return { synced: false, reason: 'source-empty' };
    }

    if (!isDirectory(dstDir)) return { synced: false, reason: 'target-dir-missing' };
    let dstRoot = {};
    let dstExisted = false;
    try {
      const dstStat = fs.lstatSync(dstPath);
      if (dstStat.isSymbolicLink() || !dstStat.isFile()) {
        return { synced: false, reason: 'target-invalid' };
      }
      dstExisted = true;
      const parsed = JSON.parse(fs.readFileSync(dstPath, 'utf8'));
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        return { synced: false, reason: 'target-invalid' };
      }
      dstRoot = parsed;
    } catch (error) {
      if (!error || error.code !== 'ENOENT') {
        return { synced: false, reason: (error && error.code) || 'target-invalid' };
      }
    }

    const nextEnv = dstRoot.env && typeof dstRoot.env === 'object' && !Array.isArray(dstRoot.env)
      ? { ...dstRoot.env }
      : {};
    let changed = !dstExisted;
    for (const key of CLAUDE_MANAGED_ENV_KEYS) {
      const hasSrc = Object.prototype.hasOwnProperty.call(srcEnv, key);
      if (hasSrc) {
        if (String(nextEnv[key]) !== String(srcEnv[key]) || !Object.prototype.hasOwnProperty.call(nextEnv, key)) {
          nextEnv[key] = srcEnv[key];
          changed = true;
        }
      } else if (key === 'ANTHROPIC_API_KEY' && srcEnv.ANTHROPIC_AUTH_TOKEN && Object.prototype.hasOwnProperty.call(nextEnv, key)) {
        delete nextEnv[key];
        changed = true;
      }
    }
    if (!changed) return { synced: false, reason: 'aligned' };

    const nextRoot = { ...dstRoot, env: nextEnv };
    const tmpFile = path.join(dstDir, `.settings.json.${process.pid}.${Date.now()}.tmp`);
    try {
      fs.writeFileSync(tmpFile, `${JSON.stringify(nextRoot, null, 2)}\n`, { mode: 0o600 });
      fs.chmodSync(tmpFile, 0o600);
      fs.renameSync(tmpFile, dstPath);
      return { synced: true, target: dstPath };
    } catch (error) {
      try { fs.unlinkSync(tmpFile); } catch { /* ignore */ }
      return { synced: false, reason: (error && error.code) || 'write-error' };
    }
  } catch (error) {
    return { synced: false, reason: (error && error.code) || 'error' };
  }
}

// Link shared AGENTS.md and per-skill entries into a secondary CODEX_HOME.
// Preserves Codex's own .system directory and never replaces existing entries.
function ensureCodexSharedLinks(codexHome, options = {}) {
  const operatorHome = options.operatorHome || '/root';
  const result = { prompt: { linked: false }, skills: { linkedCount: 0 } };
  try {
    if (!codexHome || !isDirectory(codexHome)) return result;
    const primaryDir = path.resolve(operatorHome, '.codex');
    const targetDir = path.resolve(codexHome);
    if (targetDir === primaryDir) return result;

    const opPrompt = path.join(primaryDir, 'AGENTS.md');
    const dstPrompt = path.join(targetDir, 'AGENTS.md');
    try {
      fs.lstatSync(dstPrompt);
    } catch (error) {
      if (error && error.code === 'ENOENT' && fs.existsSync(opPrompt)) {
        fs.symlinkSync(opPrompt, dstPrompt, 'file');
        result.prompt = { linked: true, target: opPrompt };
      }
    }

    const skillsRoot = resolveAgentsSkillsRoot(options);
    const dstSkills = path.join(targetDir, 'skills');
    if (skillsRoot) {
      try {
        const st = fs.lstatSync(dstSkills);
        if (st.isDirectory() && !st.isSymbolicLink()) {
          for (const entry of fs.readdirSync(skillsRoot)) {
            if (entry.startsWith('.')) continue;
            const dstEntry = path.join(dstSkills, entry);
            try { fs.lstatSync(dstEntry); } catch (error) {
              if (error && error.code === 'ENOENT') {
                fs.symlinkSync(path.join(skillsRoot, entry), dstEntry);
                result.skills.linkedCount++;
              }
            }
          }
        }
      } catch (error) {
        if (error && error.code === 'ENOENT') {
          fs.symlinkSync(skillsRoot, dstSkills, 'dir');
          result.skills = { linked: true, target: skillsRoot };
        }
      }
    }
  } catch (error) {
    result.error = (error && error.code) || 'error';
  }
  return result;
}

// Link shared skills into a secondary OPENCODE_CONFIG_DIR when missing.
function ensureOpenCodeSharedLinks(opencodeConfigDir, options = {}) {
  const operatorHome = options.operatorHome || '/root';
  const result = { skills: { linked: false } };
  try {
    if (!opencodeConfigDir || !isDirectory(opencodeConfigDir)) return result;
    const primaryDir = path.resolve(operatorHome, '.config', 'opencode');
    const targetDir = path.resolve(opencodeConfigDir);
    if (targetDir === primaryDir) return result;
    const skillsRoot = resolveAgentsSkillsRoot(options);
    if (!skillsRoot) return result;
    const dstSkills = path.join(targetDir, 'skills');
    try {
      fs.lstatSync(dstSkills);
      return result;
    } catch (error) {
      if (error && error.code !== 'ENOENT') return result;
    }
    fs.symlinkSync(skillsRoot, dstSkills, 'dir');
    result.skills = { linked: true, target: skillsRoot };
  } catch (error) {
    result.error = (error && error.code) || 'error';
  }
  return result;
}

// Idempotent reconciliation helper for plugin runtimes (e.g. Paseo after a
// container restart). Keeps shared skills, fresher agy OAuth credentials,
// Command Code config links, Claude/Codex/OpenCode shared links, and optionally
// Claude managed env aligned without ever clobbering a newer refreshed token,
// replacing regular config files, or dropping external hooks.
function syncSharedAgentState(home, options = {}) {
  const operatorHome = options.operatorHome || '/root';
  const preferNewer = options.preferNewer !== false;
  const authFile = options.authFile || path.join(operatorHome, '.commandcode', 'auth.json');
  const summary = {
    skills: { linked: false },
    agyAuth: { synced: false },
    cmdcLinks: null,
    claudeState: null,
    claudeLinks: null,
    claudeEnv: null,
    codexLinks: null,
    opencodeLinks: null
  };
  try {
    if (home) {
      summary.skills = ensureGeminiSkillsLink(home, {
        operatorHome,
        agentsSkillsRoot: options.agentsSkillsRoot
      });
      summary.agyAuth = syncAgyAuth(home, { operatorHome, preferNewer });
      if (path.resolve(home) !== path.resolve(operatorHome)) {
        try {
          summary.cmdcLinks = linkUsageAuth(home, { operatorHome, authFile });
        } catch (error) {
          summary.cmdcLinks = { error: (error && error.message) || 'cmdc-link-failed' };
        }
      }
    }
    if (options.claudeConfigDir) {
      summary.claudeState = ensureClaudeStateLink(options.claudeConfigDir, operatorHome);
      summary.claudeLinks = ensureClaudeSharedLinks(options.claudeConfigDir, {
        operatorHome,
        agentsSkillsRoot: options.agentsSkillsRoot
      });
      if (options.syncClaudeEnv === true) {
        summary.claudeEnv = syncClaudeManagedEnv(options.claudeConfigDir, { operatorHome });
      }
    }
    if (options.codexHome) {
      summary.codexLinks = ensureCodexSharedLinks(options.codexHome, {
        operatorHome,
        agentsSkillsRoot: options.agentsSkillsRoot
      });
    }
    if (options.opencodeConfigDir) {
      summary.opencodeLinks = ensureOpenCodeSharedLinks(options.opencodeConfigDir, {
        operatorHome,
        agentsSkillsRoot: options.agentsSkillsRoot
      });
    }
  } catch (error) {
    summary.error = (error && error.message) || 'reconcile-failed';
  }
  return summary;
}

module.exports = {
  attachCmdcAuth,
  attachSharedAgentEnv,
  ensureClaudeSharedLinks,
  ensureClaudeStateLink,
  ensureCodexSharedLinks,
  ensureGeminiSkillsLink,
  ensureOpenCodeSharedLinks,
  linkUsageAuth,
  syncAgyAuth,
  syncClaudeManagedEnv,
  syncSharedAgentState,
  buildCmdcLaunchEnv
};