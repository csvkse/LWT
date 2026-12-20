'use strict';

/**
 * Zero-dependency atomic filesystem helpers shared by LWT plugin runtimes.
 *
 * - `atomicWriteFileSync`: same-directory temp file + chmod + rename so
 *   concurrent readers never observe truncated or half-written JSON/configs.
 * - `writePidFileExclusiveSync`: POSIX O_EXCL ('wx') PID file lock with stale
 *   PID recovery to eliminate TOCTOU race conditions.
 *
 * @module lwt-runtime/atomic-fs
 */

const fs = require('node:fs');
const path = require('node:path');

function atomicWriteFileSync(filePath, content, { mode = 0o600 } = {}) {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  const base = path.basename(filePath);
  const tmpFile = path.join(dir, `.${base}.${process.pid}.${Date.now()}.${Math.random().toString(16).slice(2, 8)}.tmp`);
  try {
    fs.writeFileSync(tmpFile, content, { mode });
    if (process.platform !== 'win32') {
      fs.chmodSync(tmpFile, mode);
    }
    fs.renameSync(tmpFile, filePath);
  } catch (error) {
    try { fs.unlinkSync(tmpFile); } catch { /* ignore */ }
    throw error;
  }
}

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error && error.code === 'EPERM';
  }
}

function writePidFileExclusiveSync(pidFilePath, pid = process.pid) {
  fs.mkdirSync(path.dirname(pidFilePath), { recursive: true });
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const fd = fs.openSync(pidFilePath, 'wx', 0o600);
      try { fs.writeSync(fd, `${pid}\n`); } finally { fs.closeSync(fd); }
      return { acquired: true, pid };
    } catch (error) {
      if (!error || error.code !== 'EEXIST') throw error;
      let existingPid = 0;
      try {
        existingPid = Number.parseInt(fs.readFileSync(pidFilePath, 'utf8').trim(), 10);
      } catch { /* treat unreadable as stale */ }
      if (isPidAlive(existingPid)) {
        return { acquired: false, pid: existingPid, reason: 'already-running' };
      }
      try { fs.unlinkSync(pidFilePath); } catch { /* ignore race */ }
    }
  }
  return { acquired: false, pid: 0, reason: 'lock-contention' };
}

module.exports = {
  atomicWriteFileSync,
  writePidFileExclusiveSync,
  isPidAlive
};
