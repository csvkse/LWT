const ERROR_CODE_MESSAGES = Object.freeze({
  SESSION_LOCKED: '会话已被其他标签页接管，请点击「接管会话」或新建对话', SESSION_BUSY: '会话正在处理上一条消息，请稍候再试',
  SESSION_CLOSED: '会话已关闭，请新建对话', SESSION_NOT_FOUND: '会话不存在或已过期，请新建对话', STRONG_CONFIRM_REQUIRED: '高危操作需要勾选强确认后重试',
  APPROVAL_MISMATCH: '审批参数不一致（可能已变更），请重新发起操作', APPROVAL_EXPIRED: '审批已超时失效，请重新操作', APPROVAL_CONSUMED: '该审批已处理，请勿重复提交',
  APPROVAL_DENIED: '审批已被拒绝', APPROVAL_DECIDED: '审批已有结果，请勿重复提交', CLIENT_ID_REQUIRED: '缺少会话标签标识，请刷新页面后重试',
  INVALID_REQUEST: '请求参数无效', UNAUTHORIZED: '登录已失效，请重新登录', ATTACHMENT_TOO_LARGE: '附件超过 8 MiB 限制', ATTACHMENT_LIMIT: '附件数量超出限制（单次最多 4 个）',
  ATTACHMENT_NOT_FOUND: '附件不存在或已过期', ATTACHMENT_UNSUPPORTED: '不支持的附件格式', MISSING_MODEL_KEY: '尚未配置模型 API Key',
});

export function describeApiError(data, status) {
  const err = data && typeof data === 'object' ? data.error : null;
  const code = err && typeof err === 'object' ? String(err.code || '') : '';
  const rawMessage = (err && typeof err === 'object' ? err.message : '') || (data && (data.message || data.Message)) || '';
  return (code && ERROR_CODE_MESSAGES[code]) ? `${ERROR_CODE_MESSAGES[code]}（${code}）` : (rawMessage ? String(rawMessage) : `请求失败（${status}）`);
}

export function localizeErrorPayload(data, status) {
  if (!data || typeof data !== 'object' || !data.error || typeof data.error !== 'object') return data;
  return { ...data, error: { ...data.error, message: describeApiError(data, status) } };
}

export function isNodeMissingResponse(status, data) {
  const raw = data && typeof data === 'object' ? (data.error?.message || data.message || data.Message || '') : '';
  return status === 404 && /远程节点不存在|node (?:not found|does not exist)/i.test(String(raw));
}

export function describeRemoteProxyFailure(node, status, data, fallbackMessage) {
  const name = (node && (node.name || node.id)) || '远程节点';
  if ([502, 503, 504].includes(status)) return `远程节点「${name}」暂不可达（可能正在热更新、重启或转发超时，HTTP ${status}），请稍后重试，或点击顶部提醒条「切回本机」`;
  if (isNodeMissingResponse(status, data)) return `远程节点「${name}」不存在或已被删除，请点击顶部提醒条「切回本机」恢复本机操作`;
  return fallbackMessage;
}
