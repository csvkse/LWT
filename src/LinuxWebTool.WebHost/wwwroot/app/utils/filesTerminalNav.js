/**
 * 文件 / 终端跨视图导航与目录联动纯函数（供 FilesTerminalSwitcher 与全局托盘复用）。
 */
import { normalizeTerminalPath, normalizeTerminalTarget } from './terminalLocation.js';

let switchSeq = 0;

export function buildTerminalSwitchQuery({ path = '', target = '' } = {}) {
  const query = {};
  if (typeof path === 'string' && path) query.cwd = normalizeTerminalPath(path);
  if (typeof target === 'string' && target) query.target = normalizeTerminalTarget(target);
  // 单调递增 nonce：同目录重复点击也能触发终端聚焦
  query.open = Date.now().toString(36) + '-' + (++switchSeq);
  return query;
}

export function buildFilesSwitchQuery({ storedPath = '', storedTarget = '', queryCwd = '', queryTarget = '' } = {}) {
  const query = {};
  const dir = storedPath || queryCwd;
  if (dir) query.path = normalizeTerminalPath(dir);
  const target = storedTarget || queryTarget;
  if (target) query.target = normalizeTerminalTarget(target);
  return query;
}
