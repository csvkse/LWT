// 前端助手二次风险校验、错误码与递归脱敏/截断（纯函数模块，零依赖）。

export const RISK = Object.freeze({
  R0: 'R0',
  R1: 'R1',
  R2: 'R2',
  R3: 'R3',
  R4: 'R4',
});

export const MODE = Object.freeze({
  READ_ONLY: 'read_only',
  READ_WRITE: 'read_write',
  AUTO_APPROVE: 'auto_approve',
});

export function isValidMode(mode) {
  return mode === MODE.READ_ONLY || mode === MODE.READ_WRITE || mode === MODE.AUTO_APPROVE;
}

export const ERROR_CODES = Object.freeze({
  POLICY_DENIED: 'POLICY_DENIED',
  FORBIDDEN_BY_POLICY: 'FORBIDDEN_BY_POLICY',
  APPROVAL_MISMATCH: 'APPROVAL_MISMATCH',
  INVALID_ARGUMENT: 'INVALID_ARGUMENT',
  INVALID_SCHEMA: 'INVALID_SCHEMA',
  UNKNOWN_TOOL: 'UNKNOWN_TOOL',
  STALE_REF: 'STALE_REF',
  TOOL_TIMEOUT: 'TOOL_TIMEOUT',
  SESSION_LOCKED: 'SESSION_LOCKED',
  CANCELLED: 'CANCELLED',
  INTERNAL_ERROR: 'INTERNAL_ERROR',
});

export const DEFAULT_LIMITS = Object.freeze({
  maxDepth: 6,
  maxArray: 200,
  maxString: 2000,
});

const SENSITIVE_KEYS = new Set([
  'password', 'passwd', 'pwd', 'passphrase', 'secret', 'clientsecret', 'secretkey', 'privatekey',
  'token', 'accesstoken', 'refreshtoken', 'idtoken', 'authtoken', 'sessiontoken', 'lwttoken', 'jwt',
  'apikey', 'apikeys', 'key', 'accesskey', 'signingkey', 'authorization', 'cookie', 'setcookie',
  'credential', 'credentials', 'bearer', 'auth',
]);

const REDACTIONS = [
  [/eyJ[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]*/g, '[REDACTED]'],
  [/\bBearer\s+[A-Za-z0-9._~+/=-]{4,}/gi, 'Bearer [REDACTED]'],
  [/\b(?:set-)?cookie\s*[:=]\s*[^\r\n]+/gi, 'Cookie: [REDACTED]'],
  [/\bauthorization\s*[:=]\s*[^\r\n,;}]+/gi, 'Authorization: [REDACTED]'],
  [/\b(password|passwd|pwd|secret|token|api[_-]?key|access[_-]?key|client[_-]?secret|lwt_token)\b\s*[:=]\s*"?([^\s"&,;}\r\n]+)"?/gi, '$1=[REDACTED]'],
  [/sk-[A-Za-z0-9_-]{8,}/g, '[REDACTED]'],
];

export function isSensitiveKey(key) {
  const normalized = String(key || '').toLowerCase().trim().replace(/[-_\s]/g, '');
  if (!normalized) return false;
  if (SENSITIVE_KEYS.has(normalized)) return true;
  return ['password', 'passwd', 'secret', 'token', 'cookie', 'credential', 'apikey']
    .some((suffix) => normalized.length > suffix.length && normalized.endsWith(suffix));
}

export function redactString(value) {
  if (typeof value !== 'string' || value === '') return value;
  let out = value;
  for (const [pattern, replacement] of REDACTIONS) out = out.replace(pattern, replacement);
  return out;
}

// 自更新（升级/回滚/激活）涉及运行态与安全边界，任何模式均禁止自动执行。
export function isSelfUpdatePath(path) {
  const normalized = String(path || '').trim().toLowerCase();
  if (!normalized) return false;
  const pathname = normalized.replace(/^[a-z][a-z0-9+.-]*:\/\/[^/]+/i, '').split(/[?#]/)[0];
  const segments = pathname.split('/').filter(Boolean);
  for (let i = 0; i + 1 < segments.length; i += 1) {
    if (segments[i] === 'api' && segments[i + 1] === 'selfupdate') return true;
  }
  return false;
}

export function classifyPathRisk(path) {
  return isSelfUpdatePath(path) ? RISK.R4 : RISK.R3;
}

export function classifyMcpName(name) {
  const normalized = String(name || '').toLowerCase();
  if (!normalized) return RISK.R3;
  if (isSelfUpdatePath(normalized) || normalized.includes('selfupdate') || normalized.includes('self_update') || normalized.includes('self-update')) {
    return RISK.R4;
  }
  for (const bad of ['credential', 'password', 'api_key', 'apikey', 'security_policy', 'securitypolicies', 'secrets', 'frp_config', 'easytier']) {
    if (normalized.includes(bad)) return RISK.R4;
  }
  for (const high of ['delete', 'remove', 'stop', 'execute', 'exec', 'edit', 'prune', 'debug', 'terminal_', 'command_run', 'systemd_action', 'docker_action', 'restart', 'batch_run', 'quickexecute', 'quick_execute', 'restore', 'unmount', 'purge', 'destroy', 'write']) {
    if (normalized.includes(high)) return RISK.R3;
  }
  for (const mid of ['create', 'update', 'start', 'run', 'invoke', 'apply', 'set_', 'rename', 'mkdir', 'upload', 'enable', 'disable']) {
    if (normalized.includes(mid)) return RISK.R2;
  }
  for (const low of ['list', 'get', 'status', 'read', 'validate', 'info', 'describe', 'search', 'health']) {
    if (normalized.includes(low)) return RISK.R0;
  }
  return RISK.R3;
}

function deny(code, reason, extra = {}) {
  return { allowed: false, ok: false, code, errorCode: code, reason, ...extra };
}

/**
 * 页面侧二次策略校验。与运行时 risk matrix 保持同构，且审批绑定更严格：
 * R2/R3 必须同时携带 approvalId 与 argsHash；提供 expected* 时执行恒定比较。
 */
export function evaluatePolicy(input = {}) {
  const {
    risk,
    mode,
    allowR3 = false,
    approvalId,
    argsHash,
    callId,
    expectedArgsHash,
    expectedCallId,
    autoApproved = false,
  } = input;

  if (risk === RISK.R4) return deny(ERROR_CODES.FORBIDDEN_BY_POLICY, 'R4 credentials/security boundary is forbidden in every mode');
  if (!isValidMode(mode)) {
    return deny(ERROR_CODES.POLICY_DENIED, 'invalid session mode');
  }
  if (risk === RISK.R0) return { allowed: true, ok: true };
  if (![RISK.R1, RISK.R2, RISK.R3].includes(risk)) {
    return deny(ERROR_CODES.FORBIDDEN_BY_POLICY, 'unknown risk tier');
  }
  if (mode === MODE.AUTO_APPROVE) {
    if (risk === RISK.R3 && !allowR3) {
      return deny(ERROR_CODES.POLICY_DENIED, 'R3 is disabled by configuration (allowR3=false)');
    }
    if (autoApproved !== true) {
      return deny(ERROR_CODES.POLICY_DENIED, `${risk} in auto_approve requires server autoApproved marker`);
    }
    return { allowed: true, ok: true, autoApproved: true };
  }
  if (mode !== MODE.READ_WRITE) {
    return deny(ERROR_CODES.POLICY_DENIED, `${risk} requires read_write mode`);
  }
  if (risk === RISK.R1) return { allowed: true, ok: true };
  if (risk === RISK.R3 && !allowR3) {
    return deny(ERROR_CODES.POLICY_DENIED, 'R3 is disabled by configuration (allowR3=false)');
  }
  if (typeof approvalId !== 'string' || !approvalId.trim() || typeof argsHash !== 'string' || !argsHash.trim()) {
    return deny(ERROR_CODES.APPROVAL_MISMATCH, `${risk} requires approvalId and argsHash`);
  }
  if (typeof expectedArgsHash === 'string' && expectedArgsHash && expectedArgsHash !== argsHash) {
    return deny(ERROR_CODES.APPROVAL_MISMATCH, 'argsHash does not match approved arguments');
  }
  if (typeof expectedCallId === 'string' && expectedCallId && callId && expectedCallId !== callId) {
    return deny(ERROR_CODES.APPROVAL_MISMATCH, 'callId does not match approval binding');
  }
  if (risk === RISK.R3) {
    return { allowed: true, ok: true, requiresApproval: true, strongConfirm: true };
  }
  return { allowed: true, ok: true, requiresApproval: true, strongConfirm: false };
}

function clampLimit(value, fallback) {
  const num = Number(value);
  if (!Number.isFinite(num)) return fallback;
  return Math.max(1, Math.min(100000, Math.trunc(num)));
}

export function truncateString(value, maxString = DEFAULT_LIMITS.maxString) {
  const limit = clampLimit(maxString, DEFAULT_LIMITS.maxString);
  const str = String(value);
  if (str.length <= limit) return str;
  return `${str.slice(0, Math.max(0, limit - 14))}...[truncated]`;
}

/**
 * 递归脱敏 + 截断（深度/数组长度/字符串长度），循环引用安全。
 */
export function sanitizeValue(value, options = {}) {
  const maxDepth = clampLimit(options.maxDepth ?? DEFAULT_LIMITS.maxDepth, DEFAULT_LIMITS.maxDepth);
  const maxArray = clampLimit(options.maxArray ?? DEFAULT_LIMITS.maxArray, DEFAULT_LIMITS.maxArray);
  const maxString = clampLimit(options.maxString ?? DEFAULT_LIMITS.maxString, DEFAULT_LIMITS.maxString);
  const seen = new WeakSet();

  function walk(current, depth) {
    if (current === null || current === undefined) return current;
    const kind = typeof current;
    if (kind === 'string') return truncateString(redactString(current), maxString);
    if (kind === 'number' || kind === 'boolean' || kind === 'bigint') return current;
    if (kind === 'function' || kind === 'symbol') return undefined;
    if (depth >= maxDepth) return '[TRUNCATED]';
    if (seen.has(current)) return '[CIRCULAR]';
    seen.add(current);
    if (Array.isArray(current)) {
      const out = current.slice(0, maxArray).map((item) => walk(item, depth + 1));
      if (current.length > maxArray) out.push(`...[truncated ${current.length - maxArray} items]`);
      return out;
    }
    if (current instanceof Date) return current.toISOString();
    if (current instanceof Error) return truncateString(redactString(current.message), maxString);
    const out = {};
    for (const [key, item] of Object.entries(current)) {
      if (isSensitiveKey(key)) {
        out[key] = '[REDACTED]';
        continue;
      }
      const walked = walk(item, depth + 1);
      if (walked !== undefined) out[key] = walked;
    }
    return out;
  }

  return walk(value, 0);
}

export function redactValue(value) {
  return sanitizeValue(value, { maxDepth: 100, maxArray: 100000, maxString: 100000 });
}
