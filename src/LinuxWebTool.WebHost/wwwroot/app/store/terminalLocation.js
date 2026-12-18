import { reactive } from 'vue';
import { normalizeTerminalPath, normalizeTerminalTarget } from '../utils/terminalLocation.js';

// 当前激活终端的目录/目标记忆（内存态，供文件/终端双向切换组件读取）
export const terminalLocation = reactive({
  path: '',
  target: '',
});

export function setTerminalLocation({ path, target } = {}) {
  const normalizedPath = normalizeTerminalPath(path);
  const normalizedTarget = normalizeTerminalTarget(target || 'container');
  if (normalizedPath) terminalLocation.path = normalizedPath;
  terminalLocation.target = normalizedTarget;
  return terminalLocation;
}

export function clearTerminalLocation() {
  terminalLocation.path = '';
  terminalLocation.target = '';
}
