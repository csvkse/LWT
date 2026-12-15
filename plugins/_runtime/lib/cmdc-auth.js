'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { constants } = require('node:os');
const { randomUUID } = require('node:crypto');

const AUTH_FILE = '/root/.commandcode/auth.json';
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
// independent login the operator already configured there.
function linkUsageAuth(home) {
  const dir = path.join(home, '.commandcode');
  fs.mkdirSync(dir, { mode: 0o700, recursive: true });
  if (fs.realpathSync(dir) !== path.join(fs.realpathSync(home), '.commandcode')) {
    throw new Error('Paseo Command Code configuration directory resolves outside its private home');
  }
  try {
    fs.symlinkSync(AUTH_FILE, path.join(dir, 'auth.json'));
  } catch (error) {
    if (error.code !== 'EEXIST') throw error;
  }
}

function launch(native, authFile, args) {
  let key;
  try {
    key = JSON.parse(fs.readFileSync(authFile, 'utf8')).apiKey;
  } catch {
    // Report no file content or parsing details, even for invalid JSON.
  }
  if (typeof key !== 'string' || !key.trim() || /[\s\0]/u.test(key)) {
    console.error('cmdc: AgentHub official credentials are unavailable. Apply an official cmdc profile first.');
    process.exitCode = 1;
    return;
  }
  if (args.some((arg) => ['--local', '--staging', '--local-only'].includes(arg))) {
    console.error('cmdc: AgentHub official credentials require the production Command Code service.');
    process.exitCode = 2;
    return;
  }
  const env = { ...process.env, COMMAND_CODE_API_KEY: key };
  for (const variable of ['COMMANDCODE_API_URL', 'COMMANDCODE_API_ENV', 'COMMANDCODE_SANDBOX']) delete env[variable];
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

module.exports = { attachCmdcAuth };
