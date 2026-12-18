// 活跃会话 ID 持久化：仅经 api/client.js 的 readUiStorage / writeUiStorage 访问浏览器存储。
import { readUiStorage, writeUiStorage } from '../api/client.js';

export const ACTIVE_SESSION_KEY = 'lwt_ui_assistant_active_session';

export function readActiveSessionId() {
  const value = readUiStorage(ACTIVE_SESSION_KEY, '');
  return typeof value === 'string' ? value.trim() : '';
}

export function writeActiveSessionId(sessionId) {
  return writeUiStorage(ACTIVE_SESSION_KEY, String(sessionId || ''));
}

export function clearActiveSessionId() {
  return writeUiStorage(ACTIVE_SESSION_KEY, '');
}
