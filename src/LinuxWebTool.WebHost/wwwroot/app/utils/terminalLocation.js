// 终端目标/目录规范化与「文件 → 终端」复用规划（纯函数，便于前端回归测试）
export function normalizeTerminalTarget(target) {
  const trimmed = String(target ?? '').trim();
  if (!trimmed) return 'container';
  if (/^docker:/i.test(trimmed)) {
    let rest = trimmed.slice(7).trim();
    const colon = rest.indexOf(':');
    if (colon > 0) rest = rest.slice(0, colon).trim();
    return rest ? `docker:${rest}` : 'docker:';
  }
  const lower = trimmed.toLowerCase();
  if (lower === 'host') return 'host';
  if (lower === 'container') return 'container';
  return trimmed;
}

export function isSameTerminalTarget(left, right) {
  const a = normalizeTerminalTarget(left);
  const b = normalizeTerminalTarget(right);
  if (a.toLowerCase() === b.toLowerCase()) return true;
  if (a.startsWith('docker:') && b.startsWith('docker:')) {
    const idA = a.slice(7).toLowerCase();
    const idB = b.slice(7).toLowerCase();
    if (idA.length >= 12 && idB.length >= 12 && (idA.startsWith(idB) || idB.startsWith(idA))) {
      return true;
    }
  }
  return false;
}

export function normalizeTerminalPath(path) {
  const raw = String(path ?? '').trim();
  if (!raw) return '';
  let value = raw.replace(/\\+/g, '/').replace(/\/+/g, '/');
  if (value.length > 1) value = value.replace(/\/+$/, '');
  return value || '/';
}

export function isRuntimeSlotPath(path) {
  const normalized = normalizeTerminalPath(path).toLowerCase();
  if (!normalized) return false;
  return normalized.includes('/runtime/releases/') || normalized.endsWith('/runtime/releases');
}

export function sanitizeRestoredTerminalDirectory(path, target = 'container') {
  const normalized = normalizeTerminalPath(path);
  if (!normalized) return '';
  if (normalizeTerminalTarget(target) === 'container' && isRuntimeSlotPath(normalized)) {
    return '';
  }
  return normalized;
}

export function tabTerminalDirectory(tab) {
  return normalizeTerminalPath(tab?.currentWorkingDirectory || tab?.workingDirectory || '');
}

export function sessionTerminalDirectory(session) {
  return normalizeTerminalPath(session?.workingDirectory || session?.initialWorkingDirectory || '');
}

export function isExitedTerminalSession(session) {
  return String(session?.state || '').toLowerCase() === 'exited';
}

/**
 * 计算打开终端的复用计划：
 * 1. 同规范化 target 且同目录的已有标签 / 后台会话直接复用；
 * 2. 否则选同 target 的空闲/非退出会话调用 ChangeDirectory 切目录；
 * 3. 未命中或强制新开则新建标签。
 */
export function planTerminalOpen({ dir, target, tabs = [], backgroundSessions = [], forceNew = false } = {}) {
  const normalizedTarget = normalizeTerminalTarget(target);
  const normalizedDir = normalizeTerminalPath(dir);
  if (forceNew) return { type: 'new', target: normalizedTarget, dir: normalizedDir };

  if (!normalizedDir) {
    const existing = (tabs || []).find(
      (tab) => tab && isSameTerminalTarget(tab.target, normalizedTarget) && !tab.isExited,
    );
    return existing
      ? { type: 'reuse-tab', tabId: existing.id, target: normalizedTarget, dir: '' }
      : { type: 'new', target: normalizedTarget, dir: '' };
  }

  const exactTab = (tabs || []).find(
    (tab) => tab && !tab.isExited
      && isSameTerminalTarget(tab.target, normalizedTarget)
      && tabTerminalDirectory(tab) === normalizedDir,
  );
  if (exactTab) return { type: 'reuse-tab', tabId: exactTab.id, target: normalizedTarget, dir: normalizedDir };

  const exactSession = (backgroundSessions || []).find(
    (session) => session?.sessionId && !isExitedTerminalSession(session)
      && isSameTerminalTarget(session.target, normalizedTarget)
      && sessionTerminalDirectory(session) === normalizedDir,
  );
  if (exactSession) {
    const openTab = (tabs || []).find((tab) => tab?.sessionId === exactSession.sessionId);
    return openTab
      ? { type: 'reuse-tab', tabId: openTab.id, target: normalizedTarget, dir: normalizedDir }
      : { type: 'attach-session', session: exactSession, target: normalizedTarget, dir: normalizedDir };
  }

  const sessionById = new Map();
  for (const session of backgroundSessions || []) {
    if (session?.sessionId) sessionById.set(session.sessionId, session);
  }
  const candidates = [];
  for (const session of backgroundSessions || []) {
    if (!session?.sessionId || isExitedTerminalSession(session)) continue;
    if (!isSameTerminalTarget(session.target, normalizedTarget)) continue;
    if ((tabs || []).some((tab) => tab?.sessionId === session.sessionId)) continue;
    candidates.push({
      priority: String(session.state || '') === 'RunningDetached' ? 0 : 1,
      sessionId: session.sessionId,
      session,
    });
  }
  for (const tab of tabs || []) {
    if (!tab?.sessionId || tab.isExited) continue;
    if (!isSameTerminalTarget(tab.target, normalizedTarget)) continue;
    const session = sessionById.get(tab.sessionId);
    if (session && isExitedTerminalSession(session)) continue;
    candidates.push({ priority: 2, sessionId: tab.sessionId, tabId: tab.id, tab });
  }
  candidates.sort((a, b) => a.priority - b.priority);
  if (candidates.length) {
    const best = candidates[0];
    return {
      type: 'change-directory',
      sessionId: best.sessionId,
      tabId: best.tabId || '',
      session: best.session || null,
      target: normalizedTarget,
      dir: normalizedDir,
    };
  }
  return { type: 'new', target: normalizedTarget, dir: normalizedDir };
}
