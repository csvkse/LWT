/** 远程终端 v2 帧协议编解码、尺寸夹取、关闭码文案与重连退避纯函数。 */

export const TERMINAL_SIZE = Object.freeze({ minCols: 20, maxCols: 500, minRows: 8, maxRows: 200 });
export const RECONNECT_DELAYS_MS = Object.freeze([2000, 4000, 8000, 15000, 30000]);

export function clampTerminalSize(cols, rows) {
  const c = Math.round(Number(cols) || 0);
  const r = Math.round(Number(rows) || 0);
  return {
    cols: Math.min(TERMINAL_SIZE.maxCols, Math.max(TERMINAL_SIZE.minCols, c || TERMINAL_SIZE.minCols)),
    rows: Math.min(TERMINAL_SIZE.maxRows, Math.max(TERMINAL_SIZE.minRows, r || TERMINAL_SIZE.minRows)),
  };
}

export function encodeInputFrame(data) {
  return JSON.stringify({ type: 'input', data: String(data ?? '') });
}

export function encodeResizeFrame(cols, rows) {
  const size = clampTerminalSize(cols, rows);
  return JSON.stringify({ type: 'resize', cols: size.cols, rows: size.rows });
}

export function encodePingFrame(ts) {
  return JSON.stringify({ type: 'ping', ts: Number.isFinite(Number(ts)) ? Number(ts) : Date.now() });
}

export function parseServerFrame(raw) {
  if (raw == null) return null;
  if (typeof raw === 'object') return raw;
  const text = String(raw);
  const trimmed = text.trim();
  if (!trimmed.startsWith('{')) return { type: 'output', data: text };
  try {
    const parsed = JSON.parse(trimmed);
    if (!parsed || typeof parsed !== 'object' || typeof parsed.type !== 'string') return null;
    if (parsed.type === 'output' && typeof parsed.data !== 'string') return null;
    return parsed;
  } catch {
    return { type: 'output', data: text };
  }
}

export function describeTerminalCloseCode(code, reason) {
  const numeric = Number(code);
  const suffix = reason ? `（${reason}）` : '';
  switch (numeric) {
    case 1000: return '会话已正常关闭';
    case 1001: return `终端页面离开，会话已关闭${suffix}`;
    case 4001: return `会话已失效，请重新连接${suffix}`;
    case 4002: return `主机不可达或连接超时${suffix}`;
    case 4003: return `远程认证失败，请检查凭据${suffix}`;
    case 4401: return `未认证或登录已过期${suffix}`;
    case 4404: return `远程会话不存在${suffix}`;
    case 4409: return `会话已被其他连接接管${suffix}`;
    case 4410: return `会话已结束${suffix}`;
    case 4411: return `会话已退出${suffix}`;
    default: return numeric ? `连接异常断开 (${numeric}${reason ? `: ${reason}` : ''})` : '连接异常断开';
  }
}

export function shouldAutoReconnect(code) {
  return Number(code) !== 1000;
}

export function reconnectDelayForAttempt(attempt) {
  const index = Math.min(Math.max(0, Number(attempt) || 0), RECONNECT_DELAYS_MS.length - 1);
  return RECONNECT_DELAYS_MS[index];
}
