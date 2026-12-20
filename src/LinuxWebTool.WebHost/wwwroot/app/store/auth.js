import { reactive } from 'vue';
import { http, onSessionExpired } from '../api/client.js';
import { API, LS_KEYS } from '../config.js';

// 零 localStorage JWT 架构：浏览器会话完全由服务端签发的 HttpOnly SameSite=Lax Cookie 承载，
// 前端仅保留内存登录态与非敏感用户名，彻底杜绝 XSS 窃取管理员令牌。
export const auth = reactive({
  authenticated: false,
  userName: localStorage.getItem(LS_KEYS.user) || '',
  expiresAt: 0,
});

function clearLocalState() {
  auth.authenticated = false;
  auth.userName = '';
  auth.expiresAt = 0;
  try {
    localStorage.removeItem(LS_KEYS.user);
  } catch { /* ignore */ }
}

onSessionExpired(() => {
  clearLocalState();
});

export function isLoggedIn() {
  return Boolean(auth.authenticated);
}

export function clearLocalAuth() {
  clearLocalState();
}

// 为外部播放器 / 跨上下文直链签发短寿命资源票据（tkt_*）
export async function issueResourceTicket(resourcePath, { scopeKey = null, mode = 'single', ttlSeconds = 60 } = {}) {
  return http(API.auth.ticket, {
    method: 'POST',
    body: { resourcePath, scopeKey, mode, ttlSeconds },
  });
}

export async function renewToken() {
  if (!auth.authenticated) return false;
  const result = await http(API.auth.renew, {
    method: 'POST',
    suppressErrorToast: true,
    skipUnauthorizedRedirect: true,
  });
  if (result.ok) {
    auth.authenticated = true;
    auth.userName = result.data?.userName || auth.userName;
    if (result.data?.expiresAt) {
      const parsed = Date.parse(result.data.expiresAt);
      if (!Number.isNaN(parsed)) auth.expiresAt = parsed;
    }
    try {
      localStorage.setItem(LS_KEYS.user, auth.userName);
    } catch { /* ignore */ }
    return true;
  }
  return false;
}

export async function login(userName, password) {
  const result = await http(API.auth.login, {
    method: 'POST',
    body: { userName, password },
    timeoutMs: 15_000,
    skipUnauthorizedRedirect: true,
  });
  if (result.ok) {
    auth.authenticated = true;
    auth.userName = result.data?.userName || userName;
    const parsed = result.data?.expiresAt ? Date.parse(result.data.expiresAt) : NaN;
    auth.expiresAt = Number.isNaN(parsed) ? Date.now() + 24 * 3600 * 1000 : parsed;
    try {
      localStorage.setItem(LS_KEYS.user, auth.userName);
    } catch { /* ignore */ }
  }
  return result;
}

export async function logout({ allSessions = false } = {}) {
  const wasAuthenticated = auth.authenticated;
  clearLocalState();
  if (wasAuthenticated) {
    try {
      await http(API.auth.logout, {
        method: 'POST',
        body: { allSessions: Boolean(allSessions) },
        suppressErrorToast: true,
        skipUnauthorizedRedirect: true,
        timeoutMs: 5_000,
      });
    } catch { /* 服务端吊销失败不阻塞前端清理 */ }
  }
}

export async function check() {
  const result = await http(API.auth.check, {
    suppressErrorToast: true,
    skipUnauthorizedRedirect: true,
  });
  if (!result.ok) {
    clearLocalState();
    return false;
  }
  auth.authenticated = true;
  auth.userName = result.data?.userName || auth.userName;
  try {
    if (auth.userName) localStorage.setItem(LS_KEYS.user, auth.userName);
  } catch { /* ignore */ }
  return true;
}

// 与服务端默认滑动续约阈值（12 小时）对齐
const RENEW_THRESHOLD_MS = 12 * 3600 * 1000;

function checkAndAutoRenew() {
  if (!auth.authenticated || !auth.expiresAt) return;
  const remaining = auth.expiresAt - Date.now();
  if (remaining > 0 && remaining <= RENEW_THRESHOLD_MS) {
    renewToken();
  }
}

if (typeof window !== 'undefined') {
  window.addEventListener('focus', () => {
    checkAndAutoRenew();
  });

  setInterval(() => {
    checkAndAutoRenew();
  }, 30 * 60 * 1000);
}
